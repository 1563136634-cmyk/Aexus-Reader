//! Capture version objects one at a time without retaining the complete history.

use super::archive::{options, write_verified_file};
use super::manifest::{array, hash, string};
use anyhow::{ensure, Context, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::{Seek, Write};
use std::path::{Path, PathBuf};
use zip::ZipWriter;

struct StagedObject {
    path: PathBuf,
    digest: String,
}

/// Version indices and immutable files captured while the database snapshot is
/// open. The directory owns all staged objects until archive publication ends.
#[derive(Default)]
pub(super) struct HistorySnapshot {
    directory: Option<tempfile::TempDir>,
    objects: BTreeMap<String, StagedObject>,
    indices: BTreeMap<String, Vec<u8>>,
    document_ids: BTreeSet<String>,
}

impl HistorySnapshot {
    fn stage_object(&mut self, name: &str, expected: &str, bytes: &[u8]) -> Result<()> {
        if self.objects.contains_key(name) {
            return Ok(());
        }
        ensure!(hash(bytes) == expected, "版本对象内容校验失败");
        if self.directory.is_none() {
            self.directory = Some(tempfile::tempdir()?);
        }
        let directory = self.directory.as_ref().context("版本对象暂存目录不可用")?;
        // A matching SHA-256 above also proves that this filename is lowercase hex.
        let path = directory.path().join(expected);
        let mut file = fs::OpenOptions::new().write(true).create_new(true).open(&path)?;
        file.write_all(bytes)?;
        self.objects.insert(
            name.to_owned(),
            StagedObject { path, digest: expected.to_owned() },
        );
        Ok(())
    }

    pub(super) fn referenced_document_ids(&self) -> &BTreeSet<String> {
        &self.document_ids
    }

    pub(super) fn take_indices(&mut self) -> BTreeMap<String, Vec<u8>> {
        std::mem::take(&mut self.indices)
    }

    /// Transfer paths while keeping this snapshot alive as their storage owner.
    pub(super) fn take_object_files(&mut self) -> BTreeMap<String, PathBuf> {
        std::mem::take(&mut self.objects)
            .into_iter()
            .map(|(name, object)| (name, object.path))
            .collect()
    }

    pub(super) fn contains_index(&self, name: &str) -> bool {
        self.indices.contains_key(name)
    }

    pub(super) fn digests(&self) -> BTreeMap<String, String> {
        self.objects
            .iter()
            .map(|(name, object)| (name.clone(), object.digest.clone()))
            .chain(self.indices.iter().map(|(name, bytes)| (name.clone(), hash(bytes))))
            .collect()
    }

    pub(super) fn write_to<W: Write + Seek>(&self, zip: &mut ZipWriter<W>) -> Result<()> {
        for (name, object) in &self.objects {
            write_verified_file(zip, name, &object.path, &object.digest)?;
        }
        // Objects precede the two indices in the original BTreeMap member order.
        for (name, bytes) in &self.indices {
            zip.start_file(name, options())?;
            zip.write_all(bytes)?;
        }
        Ok(())
    }
}

pub(super) fn capture_history(
    conn: &Connection,
    owner: &str,
    owner_kind: &str,
) -> Result<HistorySnapshot> {
    let mut output = HistorySnapshot::default();
    let mut native = Vec::new();
    let mut cross = Vec::new();
    let mut stmt = conn.prepare(
        "SELECT id,created_at_us,info_json FROM notebook_versions WHERE owner_kind=?2 AND owner_id=?1 ORDER BY created_at_us,id",
    )?;
    let mut rows = stmt.query(params![owner, owner_kind])?;
    while let Some(row) = rows.next()? {
        let id: String = row.get(0)?;
        let stamp: i64 = row.get(1)?;
        let raw: String = row.get(2)?;
        let info: Value = serde_json::from_str(&raw)?;
        let is_native = info.get("owner").is_some();
        let mut refs = Vec::new();
        let mut records = BTreeMap::new();
        let mut assets = BTreeMap::new();
        let mut objects = conn.prepare(
            "SELECT r.role,r.name,r.hash,r.extension,o.bytes FROM notebook_version_refs r LEFT JOIN notebook_version_objects o ON o.hash=r.hash WHERE r.version_id=? ORDER BY r.role,r.name",
        )?;
        let mut list = objects.query([&id])?;
        while let Some(object) = list.next()? {
            let role: String = object.get(0)?;
            let name: String = object.get(1)?;
            let digest: String = object.get(2)?;
            let extension: String = object.get(3)?;
            let key = format!("History/Objects/{digest}");
            // Borrow SQLite's current row instead of copying its BLOB into a Vec.
            // The borrow ends before the next row is fetched.
            let bytes = object.get_ref(4)?.as_blob()?;
            output.stage_object(&key, &digest, bytes)?;
            if is_native && role == "record" && name.starts_with("document-ref/") {
                let reference: Value = serde_json::from_slice(bytes)?;
                output.document_ids.insert(string(&reference, "id")?.to_owned());
            }
            refs.push(json!({"role":role,"name":name,"hash":digest,"extension":extension}));
            if role == "record" {
                records.insert(name, digest);
            } else if role == "asset" {
                assets.insert(name, json!({"hash":digest,"fileExtension":extension}));
            }
        }
        if is_native {
            native.push(json!({"info":info,"records":records,"assets":assets}));
        } else {
            cross.push(json!({"info":info,"refs":refs,"createdAtUs":stamp}));
        }
    }
    for (path, versions) in [
        ("History/index.json", native),
        ("History/cross-index.json", cross),
    ] {
        if !versions.is_empty() {
            output.indices.insert(
                path.into(),
                serde_json::to_vec(&json!({
                    "formatVersion":1,
                    "owner":{"id":owner,"kind":owner_kind},
                    "versions":versions,
                }))?,
            );
        }
    }
    Ok(output)
}

pub(super) struct HistoryEntry {
    pub(super) id: String,
    stamp: i64,
    info: Value,
    refs: Vec<(String, String, String, String)>,
}

pub(super) fn read_history(stage: &Path, manifest: &Value, owner: &str) -> Result<Vec<HistoryEntry>> {
    read_indices(
        stage,
        manifest,
        owner,
        "study",
        &[
            ("History/index.json", true),
            ("History/cross-index.json", false),
        ],
    )
}
pub(super) fn read_indices(
    stage: &Path,
    manifest: &Value,
    owner: &str,
    kind: &str,
    indices: &[(&str, bool)],
) -> Result<Vec<HistoryEntry>> {
    if let Some(path) = manifest["versionHistoryPath"].as_str() {
        ensure!(
            path == "History/index.json" && crate::portable_path::join_portable(stage, path).is_file(),
            "学习包原生版本清单无效"
        );
    }
    let mut entries = Vec::new();
    let mut ids = BTreeSet::new();
    for &(path, native) in indices {
        let file = crate::portable_path::join_portable(stage, path);
        if !file.exists() {
            continue;
        }
        let index: Value = serde_json::from_slice(&fs::read(file)?)?;
        ensure!(
            index["formatVersion"] == 1
                && index["owner"]["kind"] == kind
                && index["owner"]["id"] == owner,
            "版本清单归属不一致"
        );
        for v in array(&index, "versions")? {
            let info = &v["info"];
            let id = string(info, "id")?.to_string();
            ensure!(ids.insert(id.clone()), "版本标识重复");
            let mut refs = Vec::new();
            let stamp = if native {
                ensure!(info["owner"] == index["owner"], "版本归属错误");
                for (name, h) in v["records"].as_object().context("缺少版本记录")? {
                    refs.push((
                        "record".into(),
                        name.clone(),
                        h.as_str().context("版本哈希错误")?.into(),
                        String::new(),
                    ));
                }
                for (name, a) in v["assets"].as_object().context("缺少版本资产清单")? {
                    refs.push((
                        "asset".into(),
                        name.clone(),
                        string(a, "hash")?.into(),
                        a["fileExtension"].as_str().unwrap_or("").into(),
                    ));
                }
                (info["createdAt"].as_f64().context("版本时间无效")? * 1000.).round() as i64
            } else {
                ensure!(
                    info["ownerKind"] == kind
                        && (info["ownerID"] == owner || info["ownerId"] == owner),
                    "跨端版本归属错误"
                );
                for r in array(v, "refs")? {
                    let role = string(r, "role")?;
                    ensure!(matches!(role, "snapshot" | "media"), "未知跨端版本角色");
                    refs.push((
                        role.into(),
                        string(r, "name")?.into(),
                        string(r, "hash")?.into(),
                        r["extension"].as_str().unwrap_or("").into(),
                    ));
                }
                v["createdAtUs"].as_i64().context("缺少版本时间戳")?
            };
            entries.push(HistoryEntry {
                id,
                stamp,
                info: info.clone(),
                refs,
            });
        }
    }
    Ok(entries)
}

pub(super) fn install_history(
    conn: &Connection,
    stage: &Path,
    history: &[HistoryEntry],
    owner: &str,
) -> Result<()> {
    for entry in history {
        let kind = entry
            .info
            .pointer("/owner/kind")
            .or_else(|| entry.info.get("ownerKind"))
            .and_then(Value::as_str)
            .context("历史归属无效")?;
        let old: Option<String> = conn
            .query_row(
                "SELECT info_json FROM notebook_versions WHERE id=?",
                [&entry.id],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(old) = old {
            ensure!(
                serde_json::from_str::<Value>(&old)? == entry.info,
                "历史版本 ID 冲突"
            );
            crate::versions::verify_stored_version(conn, &entry.id)?;
            continue;
        }
        conn.execute("INSERT INTO notebook_versions(id,owner_kind,owner_id,created_at_us,info_json) VALUES(?,?,?,?,?)",
            params![entry.id,kind,owner,entry.stamp,serde_json::to_string(&entry.info)?])?;
        for (role, name, h, ext) in &entry.refs {
            ensure!(
                h.len() == 64
                    && h.bytes()
                        .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)),
                "非法历史对象标识"
            );
            let file = stage.join("History").join("Objects").join(h);
            let bytes = fs::read(file)?;
            ensure!(hash(&bytes) == *h, "历史对象 SHA 不符");
            conn.execute(
                "INSERT OR IGNORE INTO notebook_version_objects(hash,bytes) VALUES(?,?)",
                params![h, bytes],
            )?;
            conn.execute("INSERT INTO notebook_version_refs(version_id,role,name,hash,extension) VALUES(?,?,?,?,?)",params![entry.id,role,name,h,ext])?;
        }
        crate::versions::verify_stored_version(conn, &entry.id)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests;
