mod sources;
use super::package::{checked_path, transfer, Inventory, InventoryFile};
use super::LibraryBackupMode;
use crate::media_paths::walk_paths;
use anyhow::{anyhow, ensure, Context, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;
use sha2::{Digest, Sha256};
use sources::{DatabaseFiles, VirtualSources};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use uuid::Uuid;
use walkdir::WalkDir;

const PREFIX: &str = "aexus-library:/";
pub(super) const REPLACEMENT_ROOT: &str = "library.backup.replacement-root-v1";

fn count(conn: &Connection) -> Result<BTreeMap<String, usize>> {
    let mut out = BTreeMap::new();
    for (key, table) in [
        ("folders", "folders"),
        ("documents", "documents"),
        ("studySets", "study_sets"),
        ("excerpts", "excerpts"),
        ("annotations", "page_annotations"),
        (
            "extendedNotes",
            "pdf_extended_notes WHERE payload_json IS NOT NULL",
        ),
        ("mindMaps", "study_mind_maps"),
        ("nodes", "mindmap_nodes"),
        ("frames", "mindmap_frames"),
        ("links", "cross_links"),
        ("flashcards", "flashcards"),
        ("reviewLogs", "review_logs"),
        ("versions", "notebook_versions"),
        ("virtualPageBindings", "virtual_excerpt_pages"),
        ("virtualExcerptMembers", "virtual_excerpt_members"),
        ("trashedDocuments", "documents WHERE is_trashed!=0"),
        ("trashedStudySets", "study_sets WHERE is_trashed!=0"),
    ] {
        let n: i64 = conn.query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0))?;
        out.insert(key.to_string(), n as usize);
    }
    Ok(out)
}

fn dependencies(value: &Value, keys: &[&str], out: &mut BTreeSet<String>) {
    match value {
        Value::Array(items) => {
            for v in items {
                dependencies(v, keys, out)
            }
        }
        Value::Object(map) => {
            for (k, v) in map {
                if keys.contains(&k.as_str()) {
                    if let Some(id) = v.as_str() {
                        out.insert(id.into());
                    }
                    if let Some(ids) = v.as_array() {
                        out.extend(ids.iter().filter_map(Value::as_str).map(str::to_owned));
                    }
                }
                if v.is_array() || v.is_object() {
                    dependencies(v, keys, out);
                }
            }
        }
        _ => (),
    }
}

fn selected(
    conn: &Connection,
    mode: LibraryBackupMode,
) -> Result<(BTreeSet<String>, BTreeSet<String>)> {
    let mut docs = BTreeMap::new();
    let mut stmt = conn.prepare("SELECT id,payload_json FROM documents")?;
    for row in stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))? {
        let (id, raw) = row?;
        docs.insert(id, serde_json::from_str::<Value>(&raw)?);
    }
    let all: BTreeSet<_> = docs.keys().cloned().collect();
    let mut kept = BTreeSet::new();
    if mode == LibraryBackupMode::Full {
        kept = all.clone();
    }
    if mode == LibraryBackupMode::StudyDocuments {
        let mut sets = conn.prepare("SELECT payload_json FROM study_sets")?;
        for row in sets.query_map([], |r| r.get::<_, String>(0))? {
            dependencies(
                &serde_json::from_str(&row?)?,
                &["documentIDs", "sourceDocumentID", "notebookDocumentID"],
                &mut kept,
            );
        }
        let mut pending: Vec<_> = kept.iter().cloned().collect();
        while let Some(id) = pending.pop() {
            let doc = docs
                .get(&id)
                .ok_or_else(|| anyhow!("学习集引用了缺失的文档 {id}"))?;
            let mut linked = BTreeSet::new();
            if let Some(layout) = doc.get("virtualPDF").or_else(|| doc.get("virtualPdf")) {
                dependencies(
                    layout,
                    &[
                        "documentID",
                        "sourceDocumentID",
                        "document",
                        "logicalDocuments",
                    ],
                    &mut linked,
                );
            }
            for dep in linked {
                if kept.insert(dep.clone()) {
                    pending.push(dep);
                }
            }
        }
    }
    let omitted = all.difference(&kept).cloned().collect();
    Ok((kept, omitted))
}

fn rewrite(
    conn: &Connection,
    mut map: impl FnMut(&str, &str, &str) -> Result<String>,
) -> Result<()> {
    for (table, key, column) in [
        ("documents", "id", "payload_json"),
        ("excerpts", "id", "payload_json"),
        ("mindmap_nodes", "id", "payload_json"),
        ("flashcards", "id", "payload_json"),
        ("pdf_extended_notes", "id", "payload_json"),
        ("study_mind_maps", "study_set_id", "payload_json"),
        ("page_annotations", "id", "payload_json"),
        ("app_kv", "key", "value"),
    ] {
        let filter = if table == "app_kv" {
            " AND (key GLOB 'cli.undo*' OR key GLOB 'cli.redo*')"
        } else {
            ""
        };
        let mut stmt = conn.prepare(&format!(
            "SELECT {key} FROM {table} WHERE {column} IS NOT NULL{filter}"
        ))?;
        let ids = stmt
            .query_map([], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        drop(stmt);
        let mut read = conn.prepare(&format!("SELECT {column} FROM {table} WHERE {key}=?"))?;
        let mut write = conn.prepare(&format!("UPDATE {table} SET {column}=? WHERE {key}=?"))?;
        for id in ids {
            let raw: String = read.query_row([&id], |r| r.get(0))?;
            if !raw.contains("Path") {
                continue;
            }
            let mut value: Value =
                serde_json::from_str(&raw).with_context(|| format!("{table}/{id} 的 JSON 无效"))?;
            if walk_paths(&mut value, &mut |field, raw| {
                map(if table == "documents" { &id } else { "" }, field, raw)
            })? {
                write.execute(params![serde_json::to_string(&value)?, id])?;
            }
        }
    }
    conn.execute("UPDATE documents SET file_path=json_extract(payload_json,'$.filePath') WHERE json_type(payload_json,'$.filePath')='text'",[])?;
    Ok(())
}

const ESCAPED: &str = "__aexus_name_";

fn windows_safe(s: &str) -> bool {
    let base = s
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end_matches(' ')
        .to_uppercase();
    let numbered = base
        .strip_prefix("COM")
        .or_else(|| base.strip_prefix("LPT"))
        .is_some_and(|n| {
            matches!(
                n,
                "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            )
        });
    !s.is_empty()
        && s.len() <= 180
        && s != "."
        && s != ".."
        && !s.ends_with(['.', ' '])
        && !s
            .chars()
            .any(|c| c.is_control() || "<>:\"/\\|?*".contains(c))
        && !matches!(
            base.as_str(),
            "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
        )
        && !numbered
}
fn escaped(s: &str) -> String {
    let digest = hex::encode(Sha256::digest(s.as_bytes()));
    let mut out = format!("{ESCAPED}{}", &digest[..32]);
    if let Some(ext) = s
        .rsplit_once('.')
        .map(|(_, e)| e)
        .filter(|e| !e.is_empty() && e.len() <= 12 && e.bytes().all(|c| c.is_ascii_alphanumeric()))
    {
        out.push('.');
        out.push_str(&ext.to_ascii_lowercase());
    }
    out
}
pub(super) fn portable_component(raw: &str) -> String {
    if windows_safe(raw) && !raw.to_ascii_lowercase().starts_with(ESCAPED) {
        raw.into()
    } else {
        escaped(raw)
    }
}
pub(super) fn portable_member_path(raw: &str) -> Result<String> {
    if raw == "library.sqlite" {
        return Ok(raw.into());
    }
    let mut parts = raw.split('/');
    let first = parts.next().unwrap_or_default();
    ensure!(
        matches!(first, "Media" | "ManagedDocuments"),
        "invalid asset root {first}"
    );
    let mut path = first.to_owned();
    for part in parts {
        ensure!(
            !part.is_empty()
                && part != "."
                && part != ".."
                && !part.contains(['\\', ':'])
                && !part.chars().any(char::is_control),
            "unsafe archive path"
        );
        path.push('/');
        if windows_safe(part) {
            path.push_str(part);
        } else {
            path.push_str(&escaped(part));
        }
    }
    checked_path(&path)?;
    Ok(path)
}

fn portable_tail(rel: &Path) -> Result<String> {
    rel.components()
        .map(|c| match c {
            std::path::Component::Normal(s) => Ok(portable_component(
                s.to_str().context("asset name is not Unicode")?,
            )),
            _ => Err(anyhow!("invalid relative asset path")),
        })
        .collect::<Result<Vec<_>>>()
        .map(|v| v.join("/"))
}

/// A missing reading PDF has no inode. Resolve its deepest existing ancestor and
/// retain the name below it so a managed /var path compares equal to /private/var.
fn canonical_locator(path: &Path) -> Result<PathBuf> {
    use std::path::Component;
    let absolute = std::path::absolute(path)?;
    for ancestor in absolute.ancestors() {
        match crate::portable_path::canonicalize_portable(ancestor) {
            Ok(base) => {
                let tail = absolute.strip_prefix(ancestor)?;
                ensure!(
                    tail.components()
                        .all(|part| matches!(part, Component::Normal(_))),
                    "无效的缺失来源路径 {}",
                    path.display()
                );
                return if tail.as_os_str().is_empty() {
                    Ok(base)
                } else {
                    Ok(base.join(tail))
                };
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                ensure!(
                    !fs::symlink_metadata(ancestor).is_ok_and(|m| m.file_type().is_symlink()),
                    "来源路径包含失效的符号链接 {}",
                    ancestor.display()
                );
            }
            Err(err) => return Err(err.into()),
        }
    }
    // Omitted sources on a disconnected volume still need a stable identity.
    ensure!(
        !absolute.components().any(|p| p == Component::ParentDir),
        "无效的脱机来源路径"
    );
    Ok(absolute)
}

struct Copier<'a> {
    source: &'a Path,
    replacement_root: Option<PathBuf>,
    output: &'a Path,
    protected: DatabaseFiles,
    assets: BTreeMap<String, InventoryFile>,
    seen: BTreeMap<String, PathBuf>,
}

impl Copier<'_> {
    fn retained_original(&self, conn: &Connection, id: &str, name: &std::ffi::OsStr) -> Result<PathBuf> {
        // Documents imported after a replacement still live in the regular root.
        // Follow their current managed path instead of guessing which library owns it.
        if self.replacement_root.is_some() {
            let file: Option<String> = conn.query_row(
                "SELECT file_path FROM documents WHERE id=?", [id], |r| r.get(0)
            ).optional()?;
            if let Some(file) = file {
                let path = canonical_locator(Path::new(&file))?;
                if path.starts_with(self.source.join("ManagedDocuments")) && path.file_name() == Some(name) {
                    return Ok(path);
                }
            }
        }
        Ok(self.replacement_root.as_deref().unwrap_or(self.source)
            .join("ManagedDocuments").join(id).join(name))
    }

    fn relative(&self, path: &Path, kind: &str) -> Result<String> {
        // Re-export a replacement at its original depth, without accumulating
        // ManagedDocuments/RestoredLibraries/Library-… on every round trip.
        let base = self.replacement_root.as_deref().filter(|root| path.starts_with(root));
        if let Ok(rel) = path.strip_prefix(base.unwrap_or(self.source)) {
            if rel.starts_with("ManagedDocuments") || rel.starts_with("Media") {
                let name = portable_tail(rel)?;
                checked_path(&name)?;
                return Ok(name);
            }
        }
        let hash = hex::encode(Sha256::digest(path.to_string_lossy().as_bytes()));
        let filename = path
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or_else(|| anyhow!("资产文件名无效"))?;
        let name = format!(
            "{}/External/{}/{}",
            if kind == "document" {
                "ManagedDocuments"
            } else {
                "Media"
            },
            &hash[..32],
            portable_component(filename)
        );
        checked_path(&name)?;
        Ok(name)
    }

    fn add(&mut self, path: &Path, kind: &str, copy: bool) -> Result<String> {
        self.add_as(path, path, kind, copy)
    }

    fn add_as(&mut self, path: &Path, logical: &Path, kind: &str, copy: bool) -> Result<String> {
        let normalized = canonical_locator(path)?;
        let logical = if logical == path {
            normalized.clone()
        } else {
            canonical_locator(logical)?
        };
        let rel = self.relative(&logical, kind)?;
        if copy {
            self.protected.check(path)?;
        }
        if copy {
            ensure!(
                !fs::symlink_metadata(path)?.file_type().is_symlink(),
                "symlink is not a valid backup source"
            );
            if let Some(old) = self.seen.get(&rel) {
                ensure!(old == &normalized, "conflicting archive paths: {rel}");
            }
        }
        if copy && !self.seen.contains_key(&rel) {
            let meta = fs::symlink_metadata(path)
                .with_context(|| format!("无法读取备份来源 {}", path.display()))?;
            ensure!(
                !meta.file_type().is_symlink(),
                "不支持符号链接来源 {}",
                path.display()
            );
            let canonical = crate::portable_path::canonicalize_portable(path)?;
            let destination = crate::portable_path::join_portable(self.output, &rel);
            ensure!(!self.output.starts_with(&canonical), "备份输出与源目录重叠");
            if let Some(parent) = destination.parent() {
                fs::create_dir_all(parent)?;
            }
            if meta.is_dir() {
                fs::create_dir_all(&destination)?;
                for item in WalkDir::new(path).min_depth(1) {
                    let item = item?;
                    let child = item.path().strip_prefix(path)?;
                    let child_key = format!("{rel}/{}", portable_tail(child)?);
                    checked_path(&child_key)?;
                    let target = crate::portable_path::join_portable(self.output, &child_key);
                    if let Some(old) = self.seen.get(&child_key) {
                        ensure!(
                            old == &crate::portable_path::canonicalize_portable(item.path())?,
                            "conflicting archive paths: {child_key}"
                        );
                    }
                    if item.file_type().is_dir() {
                        fs::create_dir_all(&target)?;
                    } else if item.file_type().is_file() {
                        if !self.seen.contains_key(&child_key) {
                            self.protected.check(item.path())?;
                            transfer(item.path(), Some(&target))?;
                            self.protected.check(item.path())?;
                        }
                    } else {
                        return Err(anyhow!("不支持的资产类型 {}", item.path().display()));
                    }
                    self.seen.insert(
                        child_key,
                        crate::portable_path::canonicalize_portable(item.path())?,
                    );
                }
            } else {
                transfer(path, Some(&destination))?;
                self.protected.check(path)?;
            }
            self.seen.insert(rel.clone(), canonical);
            self.assets.insert(
                rel.clone(),
                InventoryFile {
                    relative_path: rel.clone(),
                    is_directory: meta.is_dir(),
                    kind: kind.into(),
                },
            );
        }
        Ok(format!("{PREFIX}{rel}"))
    }
}

fn historical_path(conn: &Connection, root: &Path, token: &str) -> Result<PathBuf> {
    let key = alias_key(token);
    let alias: Option<String> = conn
        .query_row("SELECT value FROM app_kv WHERE key=?", [&key], |r| r.get(0))
        .optional()?;
    if let Some(rel) = alias {
        let checked = portable_member_path(&rel)?;
        ensure!(
            checked.starts_with("Media/") || checked.starts_with("ManagedDocuments/"),
            "invalid history locator"
        );
        // A native Mac library may still contain the original POSIX filename.
        #[cfg(not(windows))]
        if crate::portable_path::join_portable(root, &rel).try_exists()? {
            return Ok(crate::portable_path::join_portable(root, &rel));
        }
        return Ok(crate::portable_path::join_portable(root, &checked));
    }
    if let Some(path) = token.strip_prefix("file:") {
        let path = Path::new(path);
        ensure!(path.is_absolute(), "invalid absolute file locator");
        return Ok(path.to_owned());
    }
    let relative = managed_reference(token).context("unsupported historical document locator")?;
    let mapped = portable_member_path(&relative)?;
    let raw = crate::portable_path::join_portable(root, &relative);
    #[cfg(not(windows))]
    if raw.try_exists()? {
        return Ok(raw);
    }
    #[cfg(windows)]
    let _ = raw;
    Ok(crate::portable_path::join_portable(root, &mapped))
}

pub(super) fn managed_reference(token: &str) -> Option<String> {
    token.strip_prefix("managed:").map(|s| format!("ManagedDocuments/{s}"))
        .or_else(|| token.strip_prefix("media:").map(|s| format!("Media/{s}")))
}

pub(super) fn alias_key(token: &str) -> String {
    format!(
        "library.backup.locator/{}",
        hex::encode(Sha256::digest(token.as_bytes()))
    )
}
// Rust snapshots store locators in the documents row ([id, payload_json]).
// Only managed references can contribute files independently of a live document.
pub(super) fn snapshot_sources(conn: &Connection) -> Result<Vec<(String, String)>> {
    let mut q = conn.prepare(
        "SELECT DISTINCT d.key, p.value FROM notebook_version_refs r
         JOIN notebook_versions v ON v.id=r.version_id
         JOIN notebook_version_objects o ON o.hash=r.hash,
         json_each(json_extract(CAST(o.bytes AS TEXT),'$.tables.documents.rows[0][1].Text'),'$.documentRefs') d,
         json_each(d.value) p
         WHERE r.role='snapshot' AND v.owner_kind='document'
           AND p.key IN ('file','original','base') AND (p.value GLOB 'managed:*' OR p.value GLOB 'media:*')"
    )?;
    let rows = q.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

fn collect_history(
    conn: &Connection,
    copier: &mut Copier<'_>,
    virtuals: &mut VirtualSources,
    include: bool,
) -> Result<BTreeSet<String>> {
    let mut q=conn.prepare("SELECT DISTINCT r.version_id,r.hash,o.bytes FROM notebook_version_refs r LEFT JOIN notebook_version_objects o ON r.hash=o.hash
        WHERE r.role='record' AND r.name LIKE 'document-ref/%' ORDER BY r.hash")?;
    let mut cursor = q.query([])?;
    let mut ids = BTreeSet::new();
    let mut mappings = BTreeMap::new();
    while let Some(row) = cursor.next()? {
        let version: String = row.get(0)?;
        let expected: String = row.get(1)?;
        let bytes: Vec<u8> = row.get(2)?;
        ensure!(
            hex::encode(Sha256::digest(&bytes)) == expected,
            "historical document-ref checksum mismatch"
        );
        let document: Value = serde_json::from_slice(&bytes)?;
        let id = document["id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .context("historical document-ref lacks ID")?;
        ids.insert(id.to_owned());
        for field in ["file", "original", "base"] {
            let Some(token) = document[field].as_str().filter(|s| !s.is_empty()) else {
                continue;
            };
            let mut path = historical_path(conn, copier.source, token)?;
            if field == "original"
                && include
                && !path.try_exists()?
                && std::path::Path::new(id).components().count() == 1
                && !id.contains(['/', '\\', ':'])
                && id != ".."
                && id != "."
            {
                if let Some(name) = path.file_name() {
                    let retained = copier.retained_original(conn, id, name)?;
                    if retained.try_exists()? {
                        path = retained;
                    }
                }
            }
            let copied = if include
                && field == "file"
                && !path.try_exists()?
                && document["occurrences"].is_array()
            {
                let built = virtuals.build(conn, copier, &path, &document, Some(&version))?;
                copier.add_as(&built, &path, "document", true)
            } else {
                copier.add(&path, "document", include)
            };
            let mapped = copied.with_context(|| {
                format!(
                    "historical document source is unavailable: {}",
                    path.display()
                )
            })?;
            let relative = mapped
                .strip_prefix(PREFIX)
                .context("invalid historical source")?
                .to_owned();
            let key = alias_key(token);
            if let Some(previous) = mappings.insert(key, relative.clone()) {
                ensure!(previous == relative, "conflicting historical source {id}");
            }
        }
    }
    drop(cursor);
    drop(q);
    for (id, token) in snapshot_sources(conn)? {
        let key = alias_key(&token);
        if mappings.contains_key(&key) {
            continue;
        }
        let path = historical_path(conn, copier.source, &token)?;
        if path.try_exists()? {
            let mapped = copier.add(&path, "document", include)?;
            mappings.insert(key, mapped[PREFIX.len()..].to_string());
            ids.insert(id);
        }
    }
    conn.execute(
        "DELETE FROM app_kv WHERE key GLOB 'library.backup.locator/*'",
        [],
    )?;
    for (key, value) in mappings {
        conn.execute(
            "INSERT INTO app_kv(key,value)VALUES(?,?)",
            params![key, value],
        )?;
    }
    Ok(ids)
}

pub(super) fn prepare(
    conn: &mut Connection,
    root: &Path,
    database_path: &Path,
    output: &Path,
    mode: LibraryBackupMode,
) -> Result<Inventory> {
    conn.execute_batch(
        "PRAGMA journal_mode=DELETE; PRAGMA secure_delete=ON; PRAGMA foreign_keys=ON;",
    )?;
    let tx = conn.transaction()?;
    let (mut kept, mut omitted) = selected(&tx, mode)?;
    let mut virtuals = VirtualSources::new(
        &tx,
        matches!(
            mode,
            LibraryBackupMode::Full | LibraryBackupMode::StudyDocuments
        ),
    )?;
    let mut copier = Copier {
        source: root,
        replacement_root: tx.query_row("SELECT value FROM app_kv WHERE key=?", [REPLACEMENT_ROOT],
            |r| r.get::<_, String>(0)).optional()?.map(|path| crate::portable_path::join_portable(root, &path)),
        protected: DatabaseFiles::new(database_path)?,
        output,
        assets: BTreeMap::new(),
        seen: BTreeMap::new(),
    };
    // After replacement, the root also contains the previous database's files.
    // Only collect referenced assets there. Preserve the original policy for other libraries.
    for (folder, kind, enabled) in [
        ("Media", "media", true),
        (
            "ManagedDocuments",
            "document",
            mode == LibraryBackupMode::Full,
        ),
    ] {
        let dir = root.join(folder);
        if copier.replacement_root.is_none() && enabled && dir.is_dir() {
            for item in fs::read_dir(&dir)? {
                let item = item?;
                if item.file_name() != ".DS_Store" {
                    copier.add(&item.path(), kind, true)?;
                }
            }
        }
    }
    if matches!(
        mode,
        LibraryBackupMode::Full | LibraryBackupMode::NotesAndHistory
    ) {
        let ids = collect_history(
            &tx,
            &mut copier,
            &mut virtuals,
            mode == LibraryBackupMode::Full,
        )?;
        if mode == LibraryBackupMode::Full {
            kept.extend(ids);
        } else {
            omitted.extend(ids.difference(&kept).cloned());
        }
    }
    rewrite(&tx, |id, field, raw| {
        let is_doc = !id.is_empty()
            && matches!(
                field,
                "filePath" | "originalFilePath" | "basePDFPath" | "basePdfPath"
            );
        let path = Path::new(raw);
        if raw.starts_with("data:") || raw.starts_with("https://") || raw.starts_with("http://") {
            return Ok(raw.to_string());
        }
        let mut path = if path.is_absolute() {
            path.to_path_buf()
        } else {
            root.join(path)
        };
        if field == "originalFilePath"
            && !path.exists()
            && id.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '-')
        {
            if let Some(name) = path.file_name() {
                let retained = copier.retained_original(&tx, id, name)?;
                if retained.exists() {
                    path = retained;
                }
            }
        }
        let copy = if is_doc {
            kept.contains(id)
        } else {
            field != "coverImagePath" || path.exists()
        };
        if is_doc && copy && field == "filePath" && !path.try_exists()? {
            if let Some(doc) = virtuals.current_virtual(id) {
                let built = virtuals.build(&tx, &copier, &path, &doc, None)?;
                return copier.add_as(&built, &path, "document", true);
            }
        }
        copier.add(&path, if is_doc { "document" } else { "media" }, copy)
    })?;
    for table in [
        "cli_history_rows",
        "cli_history_entries",
        "presentation_hosts",
    ] {
        if tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?)",
            [table],
            |r| r.get::<_, bool>(0),
        )? {
            tx.execute(&format!("DELETE FROM {table}"), [])?;
        }
    }
    tx.execute("DELETE FROM app_kv WHERE key=?", [REPLACEMENT_ROOT])?;
    tx.execute_batch("DELETE FROM notebook_version_file_cache; DELETE FROM app_kv WHERE key IN ('library.backup.prepared-root-v1','library.backup.rebased-file-v1','backup.schedule.v1');")?;
    if matches!(
        mode,
        LibraryBackupMode::StudyDocuments | LibraryBackupMode::NotesOnly
    ) {
        tx.execute_batch("DELETE FROM notebook_version_refs; DELETE FROM notebook_versions; DELETE FROM notebook_version_objects;
            DELETE FROM app_kv WHERE key GLOB 'library.backup.locator/*';")?;
    }
    let mut files: Vec<InventoryFile> = Vec::new();
    for (_, item) in copier.assets {
        if !files.iter().any(|f| {
            f.is_directory
                && item
                    .relative_path
                    .starts_with(&format!("{}/", f.relative_path))
        }) {
            files.push(item);
        }
    }
    let inventory = Inventory {
        snapshot_id: Uuid::new_v4().to_string().to_uppercase(),
        mode,
        counts: count(&tx)?,
        source_ids: kept.into_iter().collect(),
        omitted_ids: omitted.into_iter().collect(),
        files,
        restore_paths: Default::default(),
    };
    tx.execute(
        "INSERT OR REPLACE INTO app_kv(key,value) VALUES('library.backup.portable-v1',?)",
        [inventory.seal()?],
    )?;
    tx.commit()?;
    conn.execute_batch("VACUUM")?;
    Ok(inventory)
}

pub(super) fn relocate(
    conn: &mut Connection,
    destination: &Path,
    stage: &Path,
    inventory: Option<&Inventory>,
) -> Result<()> {
    let tx = conn.transaction()?;
    let physical = |relative: &str| -> Result<String> {
        if let Some(mapped) = inventory.and_then(|i| i.restore_paths.get(relative)) {
            return Ok(mapped.clone());
        }
        portable_member_path(relative)
    };
    rewrite(&tx, |id, field, raw| {
        let Some(relative) = raw.strip_prefix(PREFIX) else {
            // Old v4 archives can retain external absolute paths; leave them intact for same-device recovery.
            return Ok(raw.to_string());
        };
        let mapped = physical(relative)?;
        let relative = mapped.as_str();
        ensure!(
            relative.starts_with("ManagedDocuments/") || relative.starts_with("Media/"),
            "无效资产路径"
        );
        if let Some(i) = inventory {
            let allowed_absent =
                field == "coverImagePath" || i.omitted_ids.iter().any(|omitted| omitted == id);
            ensure!(
                allowed_absent || crate::portable_path::join_portable(stage, relative).exists(),
                "备份缺少资产 {relative}"
            );
        }
        let clean_dest = crate::portable_path::strip_windows_verbatim(destination);
        Ok(crate::portable_path::join_portable(&clean_dest, relative)
            .to_string_lossy()
            .into_owned())
    })?;
    let mut lookup =
        tx.prepare("SELECT key,value FROM app_kv WHERE key GLOB 'library.backup.locator/*'")?;
    let aliases = lookup
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(lookup);
    for (key, value) in aliases {
        let mapped = physical(&value)?;
        ensure!(
            mapped.starts_with("ManagedDocuments/") || mapped.starts_with("Media/"),
            "invalid historical alias"
        );
        if let Some(i) = inventory {
            ensure!(
                i.mode != LibraryBackupMode::Full
                    || crate::portable_path::join_portable(stage, &mapped).exists(),
                "missing historical source {mapped}"
            );
        }
        if mapped != value {
            tx.execute(
                "UPDATE app_kv SET value=? WHERE key=?",
                params![mapped, key],
            )?;
        }
    }
    tx.execute_batch("DELETE FROM notebook_version_file_cache; DELETE FROM app_kv WHERE key='library.backup.portable-v1';")?;
    let prepared_root = crate::portable_path::strip_windows_verbatim(destination);
    tx.execute(
        "INSERT OR REPLACE INTO app_kv(key,value) VALUES('library.backup.prepared-root-v1',?)",
        [prepared_root.to_string_lossy().as_ref()],
    )?;
    tx.commit()?;
    Ok(())
}
