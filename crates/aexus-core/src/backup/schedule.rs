use super::{export_library_backup, BackupManifest, BackupScheduleConfig, LibraryBackupMode};
use crate::AexusDatabase;
use anyhow::{anyhow, bail, ensure, Context, Result};
use chrono::{DateTime, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use std::fs::{self, File, OpenOptions, TryLockError};
use std::io::{BufReader, Write};
use std::path::{Path, PathBuf};
use uuid::Uuid;

mod manual;
pub use manual::export_manual_backup;

const REFERENCE_EPOCH: f64 = 978_307_200.0;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct LocalSchedule {
    folder: Option<String>,
    frequency: String,
    mode: LibraryBackupMode,
    // Foundation Date uses seconds since 2001-01-01 in JSONEncoder's default strategy.
    last_attempt: Option<f64>,
    last_success: Option<f64>,
    last_package: Option<String>,
    last_error: Option<String>,
    pending_package: Option<String>,
}
impl Default for LocalSchedule {
    fn default() -> Self {
        Self {
            folder: None,
            frequency: "manual".into(),
            mode: LibraryBackupMode::Full,
            last_attempt: None,
            last_success: None,
            last_package: None,
            last_error: None,
            pending_package: None,
        }
    }
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupRun {
    pub outcome: String,
    pub status: BackupScheduleConfig,
    pub last_attempt: Option<String>,
    pub last_error: Option<String>,
    pub report: Option<BackupManifest>,
}
fn now() -> f64 {
    Utc::now().timestamp_millis() as f64 / 1000.0 - REFERENCE_EPOCH
}
fn timestamp(seconds: f64) -> Option<String> {
    if !seconds.is_finite() {
        return None;
    }
    DateTime::<Utc>::from_timestamp_millis(((seconds + REFERENCE_EPOCH) * 1000.).round() as i64)
        .map(|t| t.to_rfc3339_opts(SecondsFormat::Millis, true))
}
fn date(raw: &str) -> Result<f64> {
    let value = DateTime::parse_from_rfc3339(raw).context("invalid backup date")?;
    Ok(value.timestamp_millis() as f64 / 1000. - REFERENCE_EPOCH)
}
fn frequency(value: &str) -> Result<(&'static str, &'static str, Option<f64>)> {
    Ok(match value.trim().to_ascii_lowercase().as_str() {
        "manual" => ("manual", "manual", None),
        "hourly" => ("hourly", "hourly", Some(3600.)),
        "6h" | "sixhours" => ("6h", "sixHours", Some(21600.)),
        "12h" | "twelvehours" => ("12h", "twelveHours", Some(43200.)),
        "daily" => ("daily", "daily", Some(86400.)),
        "weekly" => ("weekly", "weekly", Some(604800.)),
        _ => bail!("unsupported backup frequency {value}"),
    })
}
fn sidecar(db: &AexusDatabase) -> Result<PathBuf> {
    ensure!(
        db.db_path != Path::new(":memory:"),
        "in-memory libraries cannot configure background backup"
    );
    let db_path = crate::portable_path::canonicalize_portable(&db.db_path)?;
    let mut name = std::ffi::OsString::from(".");
    name.push(db_path.file_name().context("database has no filename")?);
    name.push(".backup-schedule.json");
    Ok(db_path.with_file_name(name))
}
fn acquire(path: &Path) -> Result<Option<File>> {
    let mut name = path.as_os_str().to_owned();
    name.push(".lock");
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(name)?;
    match lock.try_lock() {
        Ok(()) => Ok(Some(lock)),
        Err(TryLockError::WouldBlock) => Ok(None),
        Err(TryLockError::Error(e)) => Err(e.into()),
    }
}
fn write(path: &Path, status: &LocalSchedule) -> Result<()> {
    let mut temp =
        tempfile::NamedTempFile::new_in(path.parent().context("schedule directory missing")?)?;
    serde_json::to_writer(&mut temp, status)?;
    temp.flush()?;
    temp.as_file().sync_all()?;
    temp.persist(path)?;
    Ok(())
}
fn read(db: &AexusDatabase) -> Result<LocalSchedule> {
    if db.db_path == Path::new(":memory:") {
        return Ok(LocalSchedule::default());
    }
    let path = sidecar(db)?;
    match File::open(&path) {
        Ok(file) => {
            return serde_json::from_reader(BufReader::new(file))
                .with_context(|| format!("invalid backup schedule {}", path.display()))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.into()),
    }
    // Original v4 stored the settings inside the database. Never activate an
    // exporting machine's path when this database is tagged as a relocated backup.
    let Some(raw) = db.get_kv("backup.schedule.v1")? else {
        return Ok(LocalSchedule::default());
    };
    if db.get_kv("library.backup.prepared-root-v1")?.is_some()
        || db.get_kv("library.backup.rebased-file-v1")?.is_some()
    {
        return Ok(LocalSchedule::default());
    }
    let cfg: BackupScheduleConfig =
        serde_json::from_str(&raw).context("invalid saved backup schedule")?;
    Ok(LocalSchedule {
        folder: Some(cfg.folder),
        frequency: frequency(&cfg.frequency)?.1.into(),
        mode: cfg.mode,
        last_success: cfg.last_backup_at.as_deref().map(date).transpose()?,
        last_package: cfg.last_backup_path,
        ..Default::default()
    })
}
fn config(db: &AexusDatabase, s: &LocalSchedule) -> Result<BackupScheduleConfig> {
    Ok(BackupScheduleConfig {
        folder: s.folder.clone().unwrap_or_else(|| {
            db.storage_root()
                .join("Backups")
                .to_string_lossy()
                .into_owned()
        }),
        frequency: frequency(&s.frequency)?.0.into(),
        mode: s.mode,
        last_backup_at: s.last_success.and_then(timestamp),
        last_backup_path: s.last_package.clone(),
    })
}
pub fn load_backup_schedule(db: &AexusDatabase) -> Result<BackupScheduleConfig> {
    config(db, &read(db)?)
}
fn target(path: &Path) -> Result<PathBuf> {
    ensure!(
        path.is_absolute(),
        "select an absolute local backup directory"
    );
    if path.exists() {
        return Ok(crate::portable_path::canonicalize_portable(path)?);
    }
    let name = path.file_name().context("invalid backup directory")?;
    Ok(target(path.parent().context("invalid backup directory")?)?.join(name))
}
fn validate_folder(db: &AexusDatabase, path: &Path) -> Result<PathBuf> {
    let directory = target(path)?;
    for managed in [db.managed_documents_dir(), db.media_dir()] {
        let managed = if managed.exists() {
            crate::portable_path::canonicalize_portable(&managed)?
        } else {
            managed
        };
        ensure!(
            !directory.starts_with(managed),
            "backup destination is inside the managed library assets"
        );
    }
    Ok(directory)
}
pub fn save_backup_schedule(db: &AexusDatabase, cfg: &BackupScheduleConfig) -> Result<()> {
    let loc = sidecar(db)?;
    let _lock = acquire(&loc)?.context("a backup or schedule edit is already in progress")?;
    let (_, native, interval) = frequency(&cfg.frequency)?;
    let mut s = read(db)?;
    let folder = if cfg.folder.trim().is_empty() {
        ensure!(
            interval.is_none(),
            "select a backup folder before scheduling"
        );
        None
    } else {
        let dir = validate_folder(db, Path::new(&cfg.folder))?;
        if interval.is_some() {
            fs::create_dir_all(&dir)?;
            ensure!(dir.is_dir(), "backup destination is not a directory");
        }
        Some(dir.to_string_lossy().into_owned())
    };
    if s.folder != folder {
        s.last_success = None;
        s.last_attempt = None;
        s.last_package = None;
        s.last_error = None;
        s.pending_package = None;
    }
    s.folder = folder;
    s.frequency = native.to_string();
    s.mode = cfg.mode;
    write(&loc, &s)
}
pub fn record_backup_success(db: &AexusDatabase, path: &Path, created_at: &str) -> Result<()> {
    let loc = sidecar(db)?;
    let _lock = acquire(&loc)?.context("backup schedule is busy")?;
    let mut s = read(db)?;
    record_success_locked(&loc, &mut s, path, created_at)
}

// Callers reserve the schedule file before reading this state and retain that
// reservation until this acknowledgement has been persisted.
fn record_success_locked(
    loc: &Path,
    s: &mut LocalSchedule,
    path: &Path,
    created_at: &str,
) -> Result<()> {
    let stamp = date(created_at)?;
    // A manual backup finished before a newer scheduled one must not rewind the clock.
    if s.last_success.is_none_or(|last| stamp >= last) {
        s.last_success = Some(stamp);
        s.last_attempt = Some(stamp);
        s.last_package = Some(path.to_string_lossy().into_owned());
        s.last_error = None;
        // A prior interrupted run must not later replace this newer success.
        s.pending_package = None;
        write(loc, s)?;
    }
    Ok(())
}
fn outcome(
    db: &AexusDatabase,
    s: &LocalSchedule,
    label: &str,
    report: Option<BackupManifest>,
) -> Result<BackupRun> {
    Ok(BackupRun {
        outcome: label.into(),
        status: config(db, s)?,
        last_attempt: s.last_attempt.and_then(timestamp),
        last_error: s.last_error.clone(),
        report,
    })
}
pub fn backup_schedule_status(db: &AexusDatabase) -> Result<BackupRun> {
    outcome(db, &read(db)?, "status", None)
}
pub fn run_due_backup(db: &AexusDatabase, force: bool) -> Result<BackupRun> {
    let mut s = read(db)?;
    if !force && frequency(&s.frequency)?.2.is_none() {
        return outcome(db, &s, "manual", None);
    }
    let loc = sidecar(db)?;
    let Some(_lock) = acquire(&loc)? else {
        return outcome(db, &s, "busy", None);
    };
    s = read(db)?;
    let current = now();
    // Recover a package which was atomically published immediately before a prior process exited.
    if let Some(p) = s.pending_package.take() {
        if let Ok(report) = super::inspect_library_backup(Path::new(&p)) {
            s.last_success = Some(date(&report.created_at)?);
            s.last_package = Some(p);
            s.last_error = None;
            write(&loc, &s)?;
            if !force {
                return outcome(db, &s, "saved", Some(report));
            }
        }
    }
    if !force {
        let Some(interval) = frequency(&s.frequency)?.2 else {
            return outcome(db, &s, "manual", None);
        };
        if s.last_success
            .is_some_and(|v| current - v < interval && current >= v)
        {
            return outcome(db, &s, "notDue", None);
        }
        if s.last_error.is_some()
            && s.last_attempt
                .is_some_and(|v| current - v < 600.0 && current >= v)
        {
            return outcome(db, &s, "retryLater", None);
        }
    }
    s.last_attempt = Some(current);
    let result = (|| -> Result<(BackupManifest, PathBuf)> {
        let directory = validate_folder(
            db,
            Path::new(
                s.folder
                    .as_deref()
                    .context("select a backup folder first")?,
            ),
        )?;
        ensure!(
            directory.is_dir(),
            "backup destination is unavailable: {}",
            directory.display()
        );
        let name = format!(
            "Aexus-{}-{}.aexusbackup",
            chrono::Local::now().format("%Y-%m-%d_%H%M%S"),
            Uuid::new_v4().simple()
        );
        let dest = directory.join(name);
        s.pending_package = Some(dest.to_string_lossy().into_owned());
        write(&loc, &s)?;
        Ok((export_library_backup(db, s.mode, &dest)?, dest))
    })();
    match result {
        Ok((report, path)) => {
            s.last_success = Some(now());
            s.last_package = Some(path.to_string_lossy().into_owned());
            s.pending_package = None;
            s.last_error = None;
            write(&loc, &s)?;
            outcome(db, &s, "saved", Some(report))
        }
        Err(e) => {
            s.last_error = Some(format!("{e:#}"));
            s.pending_package = None;
            write(&loc, &s)?;
            Err(anyhow!(e))
        }
    }
}
