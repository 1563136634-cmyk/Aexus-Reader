use crate::db::AexusDatabase;
use anyhow::{anyhow, Result};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LibraryBackupMode {
    Full,
    StudyDocuments,
    NotesOnly,
    NotesAndHistory,
}

impl LibraryBackupMode {
    pub fn from_str_opt(s: &str) -> Option<Self> {
        match s
            .trim()
            .to_ascii_lowercase()
            .replace(['-', '_'], "")
            .as_str()
        {
            "full" => Some(Self::Full),
            "studydocuments" | "studydocs" => Some(Self::StudyDocuments),
            "notesonly" => Some(Self::NotesOnly),
            "notesandhistory" => Some(Self::NotesAndHistory),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupEntry {
    pub path: String,
    pub kind: String,
    pub size: u64,
    pub sha256: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupManifest {
    pub schema: String,
    pub format_version: u32,
    pub snapshot_id: String,
    pub mode: LibraryBackupMode,
    pub created_at: String,
    pub created_at_microseconds: i64,
    pub counts: HashMap<String, usize>,
    pub entries: Vec<BackupEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupScheduleConfig {
    pub folder: String,
    pub frequency: String, // "manual" | "hourly" | "6h" | "12h" | "daily" | "weekly"
    pub mode: LibraryBackupMode,
    pub last_backup_at: Option<String>,
    pub last_backup_path: Option<String>,
}

mod active;
mod package;
mod portable;
mod snapshot;
pub use snapshot::clone_library_for_snapshot;
pub use active::{apply_active_restore, preview_active_restore, ActiveRestoreMode, ActiveRestorePreview, ActiveRestoreReport};

fn normalized_backup_path(path: &Path) -> PathBuf {
    if path
        .extension()
        .and_then(|s| s.to_str())
        .is_some_and(|s| s.eq_ignore_ascii_case("aexusbackup"))
    {
        path.to_owned()
    } else {
        let mut os = path.as_os_str().to_owned();
        os.push(".aexusbackup");
        PathBuf::from(os)
    }
}

pub fn export_library_backup(
    db: &AexusDatabase,
    mode: LibraryBackupMode,
    out_bundle_path: &Path,
) -> Result<BackupManifest> {
    let path = normalized_backup_path(out_bundle_path);
    let final_path = package::destination(&path)?;
    let root = db.storage_root();
    let root = crate::portable_path::canonicalize_portable(if root.as_os_str().is_empty() {
        Path::new(".")
    } else {
        &root
    })?;
    anyhow::ensure!(!root.starts_with(&final_path), "备份位置会覆盖当前资料库");
    for name in ["Media", "ManagedDocuments"] {
        let source = root.join(name);
        anyhow::ensure!(
            !final_path.starts_with(&source) && !source.starts_with(&final_path),
            "备份位置和资产目录重叠"
        );
    }
    let parent = final_path
        .parent()
        .ok_or_else(|| anyhow!("缺少目标父目录"))?;
    std::fs::create_dir_all(parent)?;
    let publication=package::Publication::prepare(&final_path,true)?;
    let stage = tempfile::Builder::new()
        .prefix(".aexus-backup-")
        .tempdir_in(parent)?;
    let library = stage.path().join("Library");
    std::fs::create_dir(&library)?;
    let mut dst = Connection::open(library.join("library.sqlite"))?;
    if db.db_path != Path::new(":memory:") {
        let src = Connection::open_with_flags(
            &db.db_path,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        src.busy_timeout(std::time::Duration::from_millis(5_000))?;
        let backup = rusqlite::backup::Backup::new(&src, &mut dst)?;
        backup.run_to_completion(256, std::time::Duration::from_millis(2), None)?;
    } else {
        db.with_conn(|src| {
            let backup = rusqlite::backup::Backup::new(src, &mut dst)?;
            backup.run_to_completion(256, std::time::Duration::from_millis(2), None)?;
            Ok(())
        })?;
    }
    let inventory = portable::prepare(&mut dst, &root, &db.db_path, &library, mode)?;
    drop(dst);
    package::write_index(stage.path(), inventory)?;
    let manifest = package::inspect(stage.path(), None)?.0;
    publication.publish(stage)?;
    Ok(manifest)
}

pub fn inspect_library_backup(bundle_path: &Path) -> Result<BackupManifest> {
    package::recover(bundle_path)?;
    Ok(package::inspect(bundle_path, None)?.0)
}

pub fn inspect_library_backup_with_digest(bundle_path: &Path) -> Result<(BackupManifest, String)> {
    let (manifest, _, digest) = active::inspect(bundle_path, None)?;
    Ok((manifest, digest))
}

/// The command prints these overrides for a separate product instance. It does
/// not open, initialize, or migrate the database merely to identify the session.
pub fn library_session_environment(database: &Path) -> Result<std::collections::BTreeMap<String, String>> {
    use sha2::{Digest, Sha256};
    let path = crate::portable_path::canonicalize_portable(database)?;
    anyhow::ensure!(path.is_file(), "会话数据库不是普通文件");
    let path = path.to_str().ok_or_else(|| anyhow!("会话数据库路径不能表示为 UTF-8"))?;
    let suffix = hex::encode(&Sha256::digest(path.as_bytes())[..8]);
    let temp = std::env::temp_dir();
    let endpoint = |prefix: &str| -> Result<String> {
        temp.join(format!("{prefix}-{suffix}.sock")).into_os_string().into_string()
            .map_err(|_| anyhow!("临时端点路径不能表示为 UTF-8"))
    };
    Ok(std::collections::BTreeMap::from([
        ("AEXUS_READER_DB".into(), path.to_owned()),
        ("AEXUS_READER_SOCK".into(), endpoint("axm")?),
        ("AEXUS_MIND_SOCKET".into(), endpoint("axx")?),
    ]))
}

pub fn restore_backup_to_directory(bundle_path: &Path, target_dir: &Path) -> Result<PathBuf> {
    restore_backup_to_directory_if_package(bundle_path, target_dir, None)
}

pub fn restore_backup_to_directory_if_package(bundle_path: &Path, target_dir: &Path, expected: Option<&str>) -> Result<PathBuf> {
    package::recover(bundle_path)?;
    let src = crate::portable_path::canonicalize_portable(bundle_path)?;
    let dest = package::destination(target_dir)?;
    anyhow::ensure!(
        !dest.starts_with(&src) && !src.starts_with(&dest),
        "备份包与恢复目录重叠"
    );
    let parent = dest.parent().ok_or_else(|| anyhow!("缺少恢复目录父路径"))?;
    std::fs::create_dir_all(parent)?;
    let publication=package::Publication::prepare(&dest,false)?;
    let stage = tempfile::Builder::new()
        .prefix(".aexus-restore-")
        .tempdir_in(parent)?;
    let (_, inventory, digest) = active::inspect(&src, Some(stage.path()))?;
    anyhow::ensure!(expected.is_none_or(|token| token.eq_ignore_ascii_case(&digest)),
        "备份包摘要已改变；目标目录没有发布");
    let mut conn = Connection::open(stage.path().join("reader.sqlite"))?;
    conn.execute_batch("PRAGMA journal_mode=DELETE")?;
    portable::relocate(&mut conn, &dest, stage.path(), inventory.as_ref())?;
    drop(conn);
    publication.publish(stage)?;
    Ok(dest.join("reader.sqlite"))
}
/// Keep unreadable packages visible to the desktop. The CLI lists verified backups only.
pub fn inspect_backup_history(folder: &Path) -> Result<Vec<(PathBuf, Result<BackupManifest>)>> {
    if !folder.is_dir() {
        return Ok(Vec::new());
    }
    package::recover_folder(folder)?;
    let mut items = Vec::new();
    for entry in std::fs::read_dir(folder)? {
        let entry = entry?;
        let p = entry.path();
        if p.is_dir()
            && p.extension()
                .and_then(|s| s.to_str())
                .is_some_and(|e| e.eq_ignore_ascii_case("aexusbackup"))
        {
            let manifest = package::recover(&p).and_then(|()| package::inspect_summary(&p));
            items.push((p, manifest));
        }
    }
    items.sort_by_key(|(_, item)| std::cmp::Reverse(item.as_ref().ok().map(|m| m.created_at_microseconds)));
    Ok(items)
}

pub fn list_backup_history(folder: &Path) -> Result<Vec<(PathBuf, BackupManifest)>> {
    Ok(inspect_backup_history(folder)?.into_iter()
        .filter_map(|(path, item)| item.ok().map(|manifest| (path, manifest))).collect())
}

#[test]
fn unreadable_backup_is_visible_without_changing_the_verified_list() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let broken = dir.path().join("broken.aexusbackup");
    std::fs::create_dir(&broken)?;
    std::fs::create_dir(dir.path().join("unrelated"))?;
    let entries = inspect_backup_history(dir.path())?;
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].0, broken);
    assert!(entries[0].1.is_err());
    assert!(list_backup_history(dir.path())?.is_empty());
    Ok(())
}

mod schedule;
pub use schedule::{
    backup_schedule_status, export_manual_backup, load_backup_schedule, record_backup_success, run_due_backup,
    save_backup_schedule, BackupRun,
};
