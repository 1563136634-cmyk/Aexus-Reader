use super::{Cell, DatabaseImage};
use anyhow::{anyhow, Result};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

#[derive(Debug, Serialize, Deserialize, PartialEq, Clone)]
pub(super) struct MediaObject {
    pub(super) hash: String,
    pub(super) extension: String,
}

const MEDIA_FIELDS: &[&str] = &["imagePath", "audioPath", "mediaPath"];

fn map_image_media(
    image: &mut DatabaseImage,
    mut transform: impl FnMut(&str) -> Result<String>,
) -> Result<()> {
    for table in image.tables.values_mut() {
        let Some(i) = table.columns.iter().position(|k| k == "payload_json") else {
            continue;
        };
        for row in &mut table.rows {
            let Some(Cell::Text(raw)) = row.get_mut(i) else {
                continue;
            };
            if !MEDIA_FIELDS
                .iter()
                .any(|key| raw.contains(key))
            {
                continue;
            }
            let mut value: serde_json::Value = serde_json::from_str(raw)?;
            let changed = crate::media_paths::map_paths(
                &mut value, MEDIA_FIELDS, &mut |_, path| transform(path),
            )?;
            if changed {
                *raw = serde_json::to_string(&value)?;
            }
        }
    }
    Ok(())
}

fn media_key(raw: &str) -> String {
    hex::encode(Sha256::digest(raw.as_bytes()))
}

pub(super) fn capture_media(
    conn: &Connection,
    image: &mut DatabaseImage,
    save: bool,
    root: &std::path::Path,
) -> Result<()> {
    let mut assets = BTreeMap::new();
    map_image_media(image, |raw| {
        let key = media_key(raw);
        if assets.contains_key(&key) || raw.contains("://") || raw.starts_with("data:") {
            return Ok(raw.into());
        }
        let path = std::path::Path::new(raw);
        let path = if path.is_absolute() {
            path.to_path_buf()
        } else {
            root.join(path)
        };
        let bytes = std::fs::read(&path)
            .map_err(|err| anyhow!("无法读取版本媒体 {}: {err}", path.display()))?;
        let hash = hex::encode(Sha256::digest(&bytes));
        let extension = path
            .extension()
            .and_then(|e| e.to_str())
            .filter(|e| e.len() <= 12 && e.chars().all(|c| c.is_ascii_alphanumeric()))
            .unwrap_or("")
            .to_ascii_lowercase();
        if save {
            conn.execute(
                "INSERT OR IGNORE INTO notebook_version_objects(hash,bytes) VALUES(?,?)",
                params![hash, bytes],
            )?;
        }
        assets.insert(key, MediaObject { hash, extension });
        Ok(raw.into())
    })?;
    image.media = assets;
    Ok(())
}

pub(super) fn restore_media(
    conn: &Connection,
    image: &mut DatabaseImage,
    version_id: &str,
    root: &std::path::Path,
) -> Result<()> {
    use std::io::Write;
    let assets = image.media.clone();
    let mut resolved: BTreeMap<String, String> = BTreeMap::new();
    map_image_media(image, |raw| {
        let key = media_key(raw);
        let Some(asset) = assets.get(&key) else {
            return Ok(raw.to_owned());
        };
        if let Some(path) = resolved.get(&key) {
            return Ok(path.clone());
        }
        let bytes:Vec<u8>=conn.query_row("SELECT o.bytes FROM notebook_version_objects o JOIN notebook_version_refs r ON r.hash=o.hash
            WHERE r.version_id=? AND r.role='media' AND r.name=? AND r.hash=?",params![version_id,key,asset.hash],|r|r.get(0))?;
        anyhow::ensure!(
            hex::encode(Sha256::digest(&bytes)) == asset.hash
                && asset.extension.chars().all(|c| c.is_ascii_alphanumeric()),
            "版本媒体校验失败"
        );
        let original = std::path::Path::new(raw);
        if original.is_absolute() && std::fs::read(original).is_ok_and(|data| data == bytes) {
            return Ok(raw.to_owned());
        }
        let folder = root.join("Media").join("VersionAssets");
        std::fs::create_dir_all(&folder)?;
        let physical = crate::portable_path::canonicalize_portable(&folder)?;
        anyhow::ensure!(
            physical.starts_with(crate::portable_path::canonicalize_portable(root)?),
            "版本媒体位置必须位于资料库内"
        );
        let mut target = folder.join(&asset.hash);
        if !asset.extension.is_empty() {
            target.set_extension(&asset.extension);
        }
        if !target.exists() {
            let mut temp = tempfile::NamedTempFile::new_in(&folder)?;
            temp.write_all(&bytes)?;
            temp.as_file().sync_all()?;
            if let Err(err) = crate::portable_path::persist_noclobber_portable(temp, &target) {
                if err.kind() != std::io::ErrorKind::AlreadyExists {
                    return Err(err.into());
                }
            }
        }
        anyhow::ensure!(
            std::fs::symlink_metadata(&target)?.is_file() && std::fs::read(&target)? == bytes,
            "版本媒体路径碰撞"
        );
        let result = target.to_string_lossy().into_owned();
        resolved.insert(key, result.clone());
        Ok(result)
    })
}

