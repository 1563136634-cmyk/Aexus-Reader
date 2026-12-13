use super::workbook_json;
use aexus_mind::{write_xmind_bytes, Workbook};
use anyhow::{ensure, Context, Result};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{ErrorKind, Write},
    path::Path,
};

fn publish(path: &Path, bytes: &[u8]) -> Result<String> {
    let name = path.file_name().context("missing document file name")?;
    let parent = crate::portable_path::canonicalize_portable(
        path.parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(Path::new(".")),
    )?;
    let destination = parent.join(name);
    match fs::symlink_metadata(&destination) {
        Ok(_) => anyhow::bail!("destination already exists: {}", path.display()),
        Err(err) if err.kind() == ErrorKind::NotFound => (),
        Err(err) => return Err(err.into()),
    }
    let mut staged = tempfile::NamedTempFile::new_in(&parent)?;
    staged.write_all(bytes)?;
    staged.as_file().sync_all()?;
    // Unlike rename/ordinary persist, this fails even if a file or dangling symlink
    // appeared since the preflight. Only complete bytes can become visible.
    crate::portable_path::persist_noclobber_portable(staged, &destination)?;
    Ok(hex::encode(Sha256::digest(bytes)))
}

pub fn create_workbook_file(path: &Path, workbook: &Workbook) -> Result<String> {
    ensure!(!workbook.sheets.is_empty(), "workbook contains no sheets");
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or_default();
    if ext.eq_ignore_ascii_case("xmind") {
        create_workbook_archive(path, workbook)
    } else if ext.eq_ignore_ascii_case("json") {
        publish(path, &workbook_json::encode(workbook)?)
    } else {
        anyhow::bail!("new document requires an .xmind or .json file name")
    }
}

/// Native save-workbook replay always emits an XMind archive regardless of the suffix.
pub fn create_workbook_archive(path: &Path, workbook: &Workbook) -> Result<String> {
    ensure!(!workbook.sheets.is_empty(), "workbook contains no sheets");
    publish(path, &write_xmind_bytes(workbook)?)
}

/// This replay seed is a complete native Workbook, including its active sheet and resources.
pub fn create_outline_json(path: &Path, data: &Value) -> Result<String> {
    ensure!(
        path.extension()
            .is_some_and(|s| s.eq_ignore_ascii_case("json")),
        "outline replay requires a .json path"
    );
    let workbook = workbook_json::read(&serde_json::to_vec(data)?)?;
    publish(path, &workbook_json::encode(&workbook)?)
}
