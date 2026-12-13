use super::{package, portable, LibraryBackupMode};
use crate::db::AexusDatabase;
use anyhow::{ensure, Context, Result};
use rusqlite::{backup::Backup, Connection, OpenFlags};
use sha2::{Digest, Sha256};
use std::{
    fs, io,
    path::{Path, PathBuf},
    time::Duration,
};

fn member(main: &Path, suffix: &str) -> PathBuf {
    let mut name = main.as_os_str().to_owned();
    name.push(suffix);
    PathBuf::from(name)
}

fn digest(path: &Path) -> Result<Option<[u8; 32]>> {
    let mut file = match fs::File::open(path) {
        Ok(file) => file,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(err.into()),
    };
    ensure!(
        file.metadata()?.is_file(),
        "invalid SQLite file {}",
        path.display()
    );
    let mut hash = Sha256::new();
    io::copy(&mut file, &mut hash)?;
    Ok(Some(hash.finalize().into()))
}

// A read-only SQLite connection can still create a WAL-index or update its read marks.
// Keep those operations and any necessary rollback-journal recovery entirely private.
fn consistent_copy(source: &Path, target: &Path) -> Result<()> {
    let _readonly_source = Connection::open_with_flags(source, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let temporary = tempfile::tempdir()?;
    let raw = temporary.path().join("capture.sqlite");
    let suffixes = ["", "-wal", "-journal"];
    for _ in 0..4 {
        let before = suffixes
            .iter()
            .map(|s| digest(&member(source, s)))
            .collect::<Result<Vec<_>>>()?;
        ensure!(before[0].is_some(), "source database disappeared");
        let mut changed = false;
        for (suffix, expected) in suffixes.iter().zip(&before) {
            let part = member(&raw, suffix);
            if part.try_exists()? {
                fs::remove_file(&part)?;
            }
            if expected.is_some() {
                let mut input = match fs::File::open(member(source, suffix)) {
                    Ok(file) => file,
                    Err(err) if err.kind() == io::ErrorKind::NotFound => {
                        changed = true;
                        break;
                    }
                    Err(err) => return Err(err.into()),
                };
                io::copy(&mut input, &mut fs::File::create(&part)?)?;
                if &digest(&part)? != expected {
                    changed = true;
                    break;
                }
            }
        }
        if changed {
            continue;
        }
        let after = suffixes
            .iter()
            .map(|s| digest(&member(source, s)))
            .collect::<Result<Vec<_>>>()?;
        if before != after {
            continue;
        }
        let source_image = Connection::open_with_flags(&raw, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
        let recognized: bool = source_image.query_row(
            "SELECT count(*)=2 FROM sqlite_schema WHERE type='table' AND name IN ('documents','study_sets')", [], |r|r.get(0))?;
        ensure!(recognized, "source is not an Aexus library database");
        let mut destination = Connection::open(target)?;
        Backup::new(&source_image, &mut destination)?.run_to_completion(
            256,
            Duration::from_millis(2),
            None,
        )?;
        let check: String = destination.query_row("PRAGMA quick_check", [], |r| r.get(0))?;
        ensure!(check == "ok", "SQLite snapshot integrity failure: {check}");
        return Ok(());
    }
    anyhow::bail!("the library changed during the snapshot; retry when the active writer is idle")
}

pub fn clone_library_for_snapshot(source: &Path, target_dir: &Path) -> Result<PathBuf> {
    let source = crate::portable_path::canonicalize_portable(source)?;
    ensure!(source.is_file(), "source is not a regular database file");
    let root = source.parent().context("missing library root")?;
    let destination = package::destination(target_dir)?;
    ensure!(
        !root.starts_with(&destination)
            && !destination.starts_with(root.join("Media"))
            && !destination.starts_with(root.join("ManagedDocuments")),
        "snapshot destination overlaps the source library"
    );
    let parent = destination.parent().context("missing snapshot parent")?;
    fs::create_dir_all(parent)?;
    let publication=package::Publication::prepare(&destination,false)?;
    let stage = tempfile::Builder::new()
        .prefix(".aexus-snapshot-")
        .tempdir_in(parent)?;
    let database = stage.path().join("reader.sqlite");
    consistent_copy(&source, &database)?;
    // Native migrations, geometry conversion and schema initialization may write only to the clone.
    drop(AexusDatabase::open(&database)?);
    let mut writable = Connection::open(&database)?;
    let inventory = portable::prepare(&mut writable, root, &source, stage.path(), LibraryBackupMode::Full)?;
    portable::relocate(&mut writable, &destination, stage.path(), Some(&inventory))?;
    drop(writable);
    publication.publish(stage)?;
    Ok(destination.join("reader.sqlite"))
}
