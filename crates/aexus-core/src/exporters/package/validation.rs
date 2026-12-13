//! Validate and stage declared package assets before database mutation.

use super::archive::COPY_BUFFER_BYTES;
use super::manifest::valid_name;
use anyhow::{anyhow, ensure, Result};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::Path;
use zip::ZipArchive;

pub(super) fn import_assets(
    zip: &mut ZipArchive<File>,
    names: &BTreeSet<String>,
    manifest: &Value,
    stage: &Path,
) -> Result<BTreeSet<String>> {
    let hashes = manifest
        .get("assetSHA256ByRelativePath")
        .and_then(Value::as_object);
    if let Some(h) = hashes {
        for key in h.keys() {
            ensure!(names.contains(key), "清单声明的学习包成员缺失 {key}");
        }
    }
    let mut allowed = BTreeSet::new();
    for name in names {
        let asset = name.starts_with("Documents/")
            || name.starts_with("Media/")
            || name.starts_with("History/");
        let expected = hashes.and_then(|h| h.get(name)).and_then(Value::as_str);
        if !asset && expected.is_none() {
            continue;
        }
        ensure!(
            hashes.is_none() || expected.is_some(),
            "学习包存在未声明的资产 {name}"
        );
        let mut f = zip.by_name(name)?;
        let mut output = if asset {
            let dst = crate::portable_path::join_portable(stage, name);
            fs::create_dir_all(dst.parent().ok_or_else(|| anyhow!("成员没有父目录"))?)?;
            Some(
                fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(&dst)?,
            )
        } else {
            None
        };
        let mut sha = Sha256::new();
        let mut buf = vec![0u8; COPY_BUFFER_BYTES];
        let mut total = 0u64;
        loop {
            let n = f.read(&mut buf)?;
            if n == 0 {
                break;
            }
            sha.update(&buf[..n]);
            total += n as u64;
            if let Some(dst) = output.as_mut() {
                dst.write_all(&buf[..n])?;
            }
        }
        ensure!(
            total == f.size() && expected.is_none_or(|h| h == hex::encode(sha.finalize())),
            "学习包损坏 {name}"
        );
        if let Some(dst) = output {
            dst.sync_all()?;
            allowed.insert(name.clone());
        }
    }
    if let Some(dirs) = manifest
        .get("bundledDocumentPackages")
        .and_then(Value::as_object)
    {
        for (name, members) in dirs {
            ensure!(
                valid_name(name) && name.starts_with("Documents/") && members.is_array(),
                "源文档目录无效"
            );
            let mut declared = BTreeSet::new();
            for m in members.as_array().into_iter().flatten() {
                let m = m.as_str().ok_or_else(|| anyhow!("目录成员无效"))?;
                ensure!(
                    m.starts_with(&format!("{name}/")) && allowed.contains(m) && declared.insert(m),
                    "文档目录成员无效 {m}"
                );
            }
            let actual = allowed
                .iter()
                .filter(|key| key.starts_with(&format!("{name}/")))
                .count();
            ensure!(actual == declared.len(), "源文档目录含未声明成员");
            fs::create_dir_all(crate::portable_path::join_portable(stage, name))?;
            allowed.insert(name.clone());
        }
    }
    Ok(allowed)
}
