use super::{BackupEntry, BackupManifest, LibraryBackupMode};
use anyhow::{anyhow, bail, ensure, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
mod publication;
pub(super) use publication::{file_identity, recover, recover_folder, Publication};
use walkdir::WalkDir;

pub(super) const SCHEMA: &str = "com.aexus.reader.library-backup";

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct InventoryFile {
    pub relative_path: String,
    pub is_directory: bool,
    pub kind: String,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Inventory {
    #[serde(rename = "snapshotID")]
    pub snapshot_id: String,
    pub mode: LibraryBackupMode,
    pub counts: BTreeMap<String, usize>,
    #[serde(rename = "sourceDocumentIDs")]
    pub source_ids: Vec<String>,
    #[serde(rename = "omittedSourceDocumentIDs")]
    pub omitted_ids: Vec<String>,
    pub files: Vec<InventoryFile>,
    #[serde(skip)]
    pub(super) restore_paths: BTreeMap<String, String>,
}

impl Inventory {
    pub fn seal(&self) -> Result<String> {
        // The native encoder sorts every object key recursively.
        let mut value = serde_json::to_value(self)?;
        value.sort_all_objects();
        Ok(hex::encode(Sha256::digest(serde_json::to_vec(&value)?)))
    }
}

#[derive(Serialize, Deserialize)]
struct Entry {
    path: String,
    kind: String,
    size: u64,
    hash: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Index {
    schema: String,
    format_version: u32,
    created_at: String,
    created_at_microseconds: Option<i64>,
    portable_names_version: Option<u32>,
    inventory: Inventory,
    entries: Vec<Entry>,
}

pub(super) fn destination(path: &Path) -> Result<PathBuf> {
    let name = path
        .file_name()
        .ok_or_else(|| anyhow!("请选择目标子目录"))?;
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let parent = std::path::absolute(parent)?;
    let mut cursor = parent.as_path();
    let mut missing = Vec::new();
    while !cursor.try_exists()? {
        missing.push(
            cursor
                .file_name()
                .ok_or_else(|| anyhow!("目标路径含无效父目录"))?,
        );
        cursor = cursor
            .parent()
            .ok_or_else(|| anyhow!("目标路径没有父目录"))?;
    }
    let mut absolute = crate::portable_path::canonicalize_portable(cursor)?;
    for part in missing.into_iter().rev() {
        absolute.push(part);
    }
    absolute.push(name);
    if let Ok(meta) = fs::symlink_metadata(&absolute) {
        ensure!(
            meta.is_dir() && !meta.file_type().is_symlink(),
            "目标不是普通目录 {}",
            absolute.display()
        );
    }
    Ok(absolute)
}

fn component(s: &str) -> bool {
    let base = s.split('.').next().unwrap_or("").to_ascii_uppercase();
    !s.is_empty()
        && s != "."
        && s != ".."
        && !s.ends_with(['.', ' '])
        && !s
            .chars()
            .any(|c| c.is_control() || "<>:\"\\|?*".contains(c))
        && !matches!(
            base.as_str(),
            "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
        )
        && !(base.len() == 4
            && (base.starts_with("COM") || base.starts_with("LPT"))
            && base.as_bytes()[3].is_ascii_digit())
}

pub(super) fn checked_path(s: &str) -> Result<()> {
    ensure!(
        s.split('/').all(component)
            && (s == "library.sqlite"
                || s == "Media"
                || s == "ManagedDocuments"
                || s.starts_with("Media/")
                || s.starts_with("ManagedDocuments/")),
        "备份成员路径无效 {s}"
    );
    Ok(())
}

pub(super) fn transfer(from: &Path, to: Option<&Path>) -> Result<(u64, String)> {
    let initial = fs::symlink_metadata(from)?;
    ensure!(
        initial.is_file() && !initial.file_type().is_symlink(),
        "备份成员类型错误 {}",
        from.display()
    );
    let mut src = File::open(from)?;
    let mut dst = if let Some(path) = to {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        Some(OpenOptions::new().write(true).create_new(true).open(path)?)
    } else {
        None
    };
    let mut buffer = vec![0u8; 128 * 1024];
    let mut sha = Sha256::new();
    let mut total = 0u64;
    loop {
        let n = src.read(&mut buffer)?;
        if n == 0 {
            break;
        }
        sha.update(&buffer[..n]);
        if let Some(f) = dst.as_mut() {
            f.write_all(&buffer[..n])?;
        }
        total += n as u64;
    }
    ensure!(
        total == initial.len() && initial.modified()? == fs::symlink_metadata(from)?.modified()?,
        "复制期间文件发生变化 {}",
        from.display()
    );
    if let Some(f) = dst {
        f.sync_all()?;
    }
    Ok((total, hex::encode(sha.finalize())))
}

#[derive(Clone)]
struct Member {
    disk_path: PathBuf,
    directory: bool,
}

fn tree(library: &Path) -> Result<BTreeMap<String, Member>> {
    let mut result = BTreeMap::new();
    ensure!(fs::symlink_metadata(library)?.is_dir(), "缺少 Library 目录");
    for item in WalkDir::new(library).min_depth(1).follow_links(false) {
        let item = item?;
        let disk_path = item.into_path();
        let name = disk_path.strip_prefix(library)?.to_str()
            .ok_or_else(|| anyhow!("文件名不能表示为 UTF-8"))?
            .replace(std::path::MAIN_SEPARATOR, "/");
        let meta = fs::symlink_metadata(&disk_path)?;
        ensure!(meta.is_file() || meta.is_dir(), "备份含不支持的文件 {name}");
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            ensure!(meta.file_attributes() & 0x400 == 0, "备份含重解析点 {name}");
        }
        // Retain the enumerated path. A logical Mac component can denote a Windows device.
        result.insert(name, Member { disk_path, directory: meta.is_dir() });
    }
    Ok(result)
}

fn materialized_name(path: &str, portable: bool) -> Result<String> {
    let mapped = super::portable::portable_member_path(path)?;
    if portable {
        ensure!(mapped == path, "跨平台清单含非便携名称 {path}");
        return Ok(mapped);
    }
    // A source that really uses our reserved escape prefix must remain distinct
    // from a source whose forbidden name encodes to that same spelling.
    let mapped = path.split('/').map(super::portable::portable_component)
        .collect::<Vec<_>>().join("/");
    checked_path(&mapped)?;
    Ok(mapped)
}

fn is_ignorable_os_metadata(name: &str) -> bool {
    name == ".DS_Store"
        || name.starts_with("._")
        || name.eq_ignore_ascii_case("Thumbs.db")
        || name.eq_ignore_ascii_case("desktop.ini")
}

pub(super) fn write_index(root: &Path, inventory: Inventory) -> Result<()> {
    let library = root.join("Library");
    let mut entries = Vec::new();
    for (path, member) in tree(&library)? {
        if !member.directory && path.rsplit('/').next().is_some_and(is_ignorable_os_metadata) {
            continue;
        }
        checked_path(&path)?;
        let dir = member.directory;
        let (size, hash) = if dir {
            (0, None)
        } else {
            let (s, h) = transfer(&member.disk_path, None)?;
            (s, Some(h))
        };
        entries.push(Entry {
            path,
            kind: if dir { "directory" } else { "file" }.into(),
            size,
            hash,
        });
    }
    let now = chrono::Utc::now();
    let index = Index {
        schema: SCHEMA.into(),
        format_version: 1,
        created_at: now.to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
        created_at_microseconds: Some(now.timestamp_micros()),
        portable_names_version: Some(1),
        inventory,
        entries,
    };
    let bytes = serde_json::to_vec_pretty(&index)?;
    for (name, data) in [
        ("manifest.json", bytes.clone()),
        (
            "manifest.sha256",
            format!("{}\n", hex::encode(Sha256::digest(bytes))).into_bytes(),
        ),
    ] {
        let mut f = File::create(root.join(name))?;
        f.write_all(&data)?;
        f.sync_all()?;
    }
    Ok(())
}

fn read_manifest_header(root: &Path) -> Result<(BackupManifest, Option<Inventory>, bool)> {
    ensure!(fs::symlink_metadata(root)?.is_dir(), "备份包不是普通目录");
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        let ty = entry.file_type()?;
        match entry.file_name().to_str() {
            Some("Library") if ty.is_dir() => (),
            Some("manifest.json" | "manifest.sha256") if ty.is_file() => (),
            Some(name) if ty.is_file() && is_ignorable_os_metadata(name) => (),
            _ => bail!("备份根目录有未声明项目 {}", entry.path().display()),
        }
    }
    let bytes = fs::read(root.join("manifest.json"))?;
    let seal = fs::read_to_string(root.join("manifest.sha256"))?;
    ensure!(
        seal.trim_end() == hex::encode(Sha256::digest(&bytes)),
        "备份清单校验失败"
    );
    let raw: serde_json::Value = serde_json::from_slice(&bytes)?;
    let (manifest, inventory, portable_names) = if raw.get("inventory").is_some() {
        let index: Index = serde_json::from_value(raw)?;
        ensure!(matches!(index.portable_names_version, None | Some(1)), "未知文件名编码版本");
        let portable_names = index.portable_names_version == Some(1);
        let i = index.inventory;
        let created_at_microseconds = index
            .created_at_microseconds
            .unwrap_or(chrono::DateTime::parse_from_rfc3339(&index.created_at)?.timestamp_micros());
        let entries = index
            .entries
            .into_iter()
            .map(|e| BackupEntry {
                path: format!("Library/{}", e.path),
                kind: e.kind,
                size: e.size,
                sha256: e.hash.unwrap_or_default(),
            })
            .collect();
        (
            BackupManifest {
                schema: index.schema,
                format_version: index.format_version,
                snapshot_id: i.snapshot_id.clone(),
                mode: i.mode,
                created_at: index.created_at,
                created_at_microseconds,
                counts: HashMap::from_iter(i.counts.clone()),
                entries,
            },
            Some(i),
            portable_names,
        )
    } else {
        (serde_json::from_value::<BackupManifest>(raw)?, None, true)
    };
    ensure!(
        manifest.schema == SCHEMA && manifest.format_version == 1,
        "不支持的备份格式"
    );
    let db_meta = fs::symlink_metadata(root.join("Library").join("library.sqlite"))
        .map_err(|_| anyhow!("备份缺少数据库"))?;
    ensure!(
        db_meta.is_file() && !db_meta.file_type().is_symlink(),
        "备份缺少数据库"
    );
    Ok((manifest, inventory, portable_names))
}

/// Fast summary check for listing backup folders: verifies manifest integrity and
/// presence of `Library/library.sqlite` without hashing every media file or running
/// `PRAGMA quick_check`. Full verification runs on explicit Check / Restore.
pub(super) fn inspect_summary(root: &Path) -> Result<BackupManifest> {
    Ok(read_manifest_header(root)?.0)
}

pub(super) fn inspect(
    root: &Path,
    stage: Option<&Path>,
) -> Result<(BackupManifest, Option<Inventory>)> {
    let (manifest, mut inventory, portable_names) = read_manifest_header(root)?;
    let library = root.join("Library");
    let mut files = tree(&library)?;
    ensure!(
        files.get("library.sqlite").is_some_and(|m| !m.directory),
        "备份缺少数据库"
    );
    let raw_disk_names = manifest.entries.iter().all(|e| e.path.strip_prefix("Library/")
        .is_some_and(|path| files.contains_key(path)));
    let mut destinations = BTreeSet::new();
    let mut restore_paths = BTreeMap::new();
    for e in &manifest.entries {
        let path = e
            .path
            .strip_prefix("Library/")
            .ok_or_else(|| anyhow!("无效的条目路径"))?;
        let mapped = materialized_name(path, portable_names)?;
        ensure!(destinations.insert(mapped.to_lowercase()), "目标成员重复或大小写冲突 {path}");
        restore_paths.insert(path.to_owned(), mapped.clone());
        // A transported native package may already occupy encoded disk names.
        let disk_key = if raw_disk_names { path } else { mapped.as_str() };
        let member = files.remove(disk_key)
            .ok_or_else(|| anyhow!("缺失或重复的备份成员 {path}"))?;
        let dir = member.directory;
        ensure!(
            (dir && e.kind == "directory" && e.size == 0) || (!dir && e.kind == "file"),
            "成员类型错误 {path}"
        );
        let dst = stage.map(|p| {
            if path == "library.sqlite" {
                p.join("reader.sqlite")
            } else {
                crate::portable_path::join_portable(p, mapped.as_str())
            }
        });
        if dir {
            if let Some(p) = dst {
                fs::create_dir_all(p)?;
            }
        } else {
            let (n, h) = transfer(&member.disk_path, dst.as_deref())?;
            ensure!(n == e.size && h == e.sha256, "成员校验失败 {path}");
        }
    }
    // Finder/Explorer/macOS exFAT can add OS metadata files after the manifest was signed.
    // Declared files have already passed the same size and hash checks as every other member.
    files.retain(|name, member| {
        member.directory || !name.rsplit('/').next().is_some_and(is_ignorable_os_metadata)
    });
    ensure!(
        files.is_empty() || (inventory.is_none() && files.iter().all(|(p, m)| m.directory && checked_path(p).is_ok())),
        "备份含未声明的成员"
    );
    let db_path = stage
        .map(|p| p.join("reader.sqlite"))
        .unwrap_or_else(|| library.join("library.sqlite"));
    let conn = rusqlite::Connection::open_with_flags(
        &db_path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    )?;
    let checked: String = conn.query_row("PRAGMA quick_check", [], |r| r.get(0))?;
    ensure!(checked == "ok", "备份数据库完整性校验失败 {checked}");
    if let Some(i) = &mut inventory {
        i.restore_paths = restore_paths;
        let marker: String = conn.query_row(
            "SELECT value FROM app_kv WHERE key='library.backup.portable-v1'",
            [],
            |r| r.get(0),
        )?;
        ensure!(i.seal()? == marker, "备份数据库与清单不匹配");
    }
    Ok((manifest, inventory))
}
