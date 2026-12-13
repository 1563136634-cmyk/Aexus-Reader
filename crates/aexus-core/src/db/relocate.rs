use super::*;
use serde_json::Value;

/// Native backups and copied libraries can originate on either OS. Interpret both
/// separators in stored archive paths, then build the new path with the host API.
/// Search forward so nested `ManagedDocuments/RestoredLibraries/Library-.../ManagedDocuments/...`
/// paths preserve their full relative subtree instead of collapsing to the inner segment.
fn managed_file(root: &Path, previous: &str) -> Option<PathBuf> {
    let parts: Vec<_> = previous.split(['/', '\\']).collect();
    for (index, component) in parts.iter().enumerate() {
        let owner = if component.eq_ignore_ascii_case("Media") {
            "Media"
        } else if component.eq_ignore_ascii_case("ManagedDocuments") {
            "ManagedDocuments"
        } else {
            continue;
        };
        let tail = &parts[index + 1..];
        if tail.is_empty()
            || tail
                .iter()
                .any(|v| v.is_empty() || *v == "." || *v == ".." || v.contains(':'))
        {
            continue;
        }
        let Ok(library) = crate::portable_path::canonicalize_portable(&root.join(owner)) else {
            continue;
        };
        let mut path = root.join(owner);
        for part in tail {
            path.push(part);
        }
        let Ok(real) = crate::portable_path::canonicalize_portable(&path) else {
            continue;
        };
        if real.starts_with(&library) && (real.is_file() || real.is_dir()) {
            return Some(path);
        }
    }
    None
}

fn patch(root: &Path, value: &mut Value) -> bool {
    crate::media_paths::walk_paths(value, &mut |_field, old| {
        Ok(managed_file(root, old)
            .map(|new| new.to_string_lossy().into_owned())
            .unwrap_or_else(|| old.to_owned()))
    })
    .unwrap_or(false)
}

pub(super) fn prepare(db: &AexusDatabase) -> Result<()> {
    let root = crate::portable_path::canonicalize_portable(&db.storage_root())?;
    let key = "migration.cross-platform-asset-root-v2";
    let anchor = root.to_string_lossy();
    if db.get_kv(key)?.as_deref() == Some(anchor.as_ref()) { return Ok(()); }
    db.with_transaction(|conn| {
        for (table, pk) in [
            ("documents", "id"),
            ("excerpts", "id"),
            ("page_annotations", "id"),
            ("mindmap_nodes", "id"),
            ("study_mind_maps", "study_set_id"),
            ("flashcards", "id"),
            ("pdf_extended_notes", "id"),
            ("study_sets", "id"),
        ] {
            let mut query = conn.prepare(&format!("SELECT {pk},payload_json FROM {table} WHERE payload_json IS NOT NULL"))?;
            let mut cursor = query.query([])?;
            let mut changes = Vec::new();
            while let Some(row) = cursor.next()? {
                let original: String = row.get(1)?;
                let mut json: Value = serde_json::from_str(&original)?;
                if patch(&root,&mut json) { changes.push((row.get::<_,String>(0)?,json)); }
            }
            drop(cursor);
            drop(query);
            for (id, json) in changes {
                if table == "documents" {
                    conn.execute("UPDATE documents SET file_path=?1,payload_json=?2 WHERE id=?3",
                        params![json["filePath"].as_str().context("文档缺少路径")?,json.to_string(),id])?;
                } else {
                    conn.execute(&format!("UPDATE {table} SET payload_json=?1 WHERE {pk}=?2"),params![json.to_string(),id])?;
                }
            }
        }
        conn.execute("INSERT OR REPLACE INTO app_kv(key,value) VALUES(?1,?2)",params![key,anchor.as_ref()])?;
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn forward_managed_file_preserves_nested_restored_library_subtrees() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = crate::portable_path::canonicalize_portable(dir.path())?;
        let stale = root.join("ManagedDocuments/doc-1/book.pdf");
        let restored = root.join("ManagedDocuments/RestoredLibraries/Library-abc/ManagedDocuments/doc-1/book.pdf");
        std::fs::create_dir_all(stale.parent().unwrap())?;
        std::fs::create_dir_all(restored.parent().unwrap())?;
        std::fs::write(&stale, b"stale")?;
        std::fs::write(&restored, b"restored")?;

        let old_path = "/old/machine/ManagedDocuments/RestoredLibraries/Library-abc/ManagedDocuments/doc-1/book.pdf";
        let resolved = managed_file(&root, old_path).expect("resolved nested restored path");
        assert_eq!(resolved, restored);
        Ok(())
    }
}
