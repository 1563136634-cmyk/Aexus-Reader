use super::{excerpt_ops, AexusDatabase};
use anyhow::{ensure, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;
use std::collections::BTreeSet;
use std::path::PathBuf;

pub(super) struct ManagedFile {
    owner: String,
    path: PathBuf,
}

fn doc_files(row: &Value) -> impl Iterator<Item = &str> {
    [
        row["filePath"].as_str(),
        row["originalFilePath"].as_str(),
        row["coverImagePath"].as_str(),
        row.pointer("/virtualPDF/basePDFPath")
            .and_then(Value::as_str),
    ]
    .into_iter()
    .flatten()
    .filter(|p| !p.is_empty())
}

pub(super) fn delete_document(
    conn: &Connection,
    id: &str,
    deleting: &BTreeSet<String>,
) -> Result<Vec<ManagedFile>> {
    ensure!(!id.is_empty(), "空文档标识");
    let old: Option<String> = conn
        .query_row("SELECT payload_json FROM documents WHERE id=?", [id], |r| {
            r.get(0)
        })
        .optional()?;
    let Some(old) = old else {
        return Ok(Vec::new());
    };
    let old: Value = serde_json::from_str(&old)?;
    super::remember_paper_revisions(conn, conn, None, Some(id))?;
    let mut q=conn.prepare("SELECT d.id,d.title FROM documents d WHERE d.id<>?1 AND EXISTS (SELECT 1 FROM json_each(d.payload_json,'$.virtualPDF.pages') p WHERE json_extract(p.value,'$.documentID')=?1)")?;
    for item in q.query_map([id], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
    })? {
        let (owner, title) = item?;
        ensure!(
            deleting.contains(&owner),
            "「{title}」仍在引用这个 PDF 的书页"
        );
    }
    drop(q);
    let mut q=conn.prepare("SELECT id,payload_json FROM study_sets WHERE json_extract(payload_json,'$.activeDocumentID')=?1 OR EXISTS(SELECT 1 FROM json_each(study_sets.payload_json,'$.documentIDs') WHERE value=?1) OR EXISTS(SELECT 1 FROM json_each(study_sets.payload_json,'$.inkLayersByDocument') WHERE key=?1)")?;
    let studies = q
        .query_map([id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(q);
    for (study_id, raw) in studies {
        let mut study: Value = serde_json::from_str(&raw)?;
        if let Some(ids) = study["documentIDs"].as_array_mut() {
            ids.retain(|v| v.as_str() != Some(id));
        }
        super::prune_unmounted_pairs(&mut study);
        if study["activeDocumentID"].as_str() == Some(id) {
            study["activeDocumentID"] = study["documentIDs"].get(0).cloned().unwrap_or(Value::Null);
        }
        if let Some(layers) = study
            .get_mut("inkLayersByDocument")
            .and_then(Value::as_object_mut)
        {
            layers.remove(id);
        }
        conn.execute(
            "UPDATE study_sets SET payload_json=?1 WHERE id=?2",
            params![study.to_string(), study_id],
        )?;
    }
    let mut q = conn.prepare("SELECT id FROM excerpts WHERE document_id=?1")?;
    let excerpts = q
        .query_map([id], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(q);
    for eid in excerpts {
        excerpt_ops::delete(conn, &eid)?;
    }
    for table in ["flashcards", "mindmap_nodes"] {
        conn.execute(&format!("UPDATE {table} SET payload_json=json_set(payload_json,'$.documentID',NULL,'$.pageIndex',NULL,'$.highlightRect',NULL) WHERE json_extract(payload_json,'$.documentID')=?1"),[id])?;
    }
    conn.execute("UPDATE aexus_fts SET document_id='',page_index=NULL WHERE document_id=?1 AND entity_kind IN ('flashcard','mindMapNode')",[id])?;
    conn.execute("DELETE FROM native_geometry WHERE table_name='page_annotations' AND row_id IN(SELECT id FROM page_annotations WHERE document_id=?)",[id])?;
    for table in [
        "document_pages",
        "excerpts",
        "page_annotations",
        "pdf_extended_notes",
        "virtual_excerpt_members",
    ] {
        conn.execute(&format!("DELETE FROM {table} WHERE document_id=?"), [id])?;
    }
    conn.execute(
        "DELETE FROM virtual_excerpt_pages WHERE source_doc=?1 OR destination_doc=?1",
        [id],
    )?;
    conn.execute("DELETE FROM aexus_fts WHERE document_id=? AND entity_kind IN ('documentPage','ocrText','excerpt')",[id])?;
    conn.execute("DELETE FROM documents WHERE id=?", [id])?;
    Ok(doc_files(&old)
        .map(|path| ManagedFile {
            owner: id.to_owned(),
            path: path.into(),
        })
        .collect())
}

pub(super) fn delete_study(conn: &Connection, id: &str) -> Result<()> {
    ensure!(!id.is_empty(), "空学习集标识属于独立文档");
    super::remember_paper_revisions(conn, conn, Some(id), None)?;
    conn.execute(
        "DELETE FROM review_undo WHERE card_id IN(SELECT id FROM flashcards WHERE study_set_id=?)",
        [id],
    )?;
    for table in [
        "page_annotations",
        "excerpts",
        "mindmap_nodes",
        "flashcards",
    ] {
        conn.execute(&format!("DELETE FROM native_geometry WHERE table_name=?1 AND row_id IN(SELECT id FROM {table} WHERE study_set_id=?2)"),params![table,id])?;
    }
    for table in [
        "card_link_origins",
        "virtual_excerpt_members",
        "virtual_excerpt_pages",
        "excerpts",
        "page_annotations",
        "pdf_extended_notes",
        "mindmap_nodes",
        "study_mind_maps",
        "mindmap_frames",
        "cross_links",
        "review_logs",
        "flashcards",
        "aexus_fts",
    ] {
        conn.execute(&format!("DELETE FROM {table} WHERE study_set_id=?"), [id])?;
    }
    conn.execute("DELETE FROM study_sets WHERE id=?", [id])?;
    Ok(())
}

pub(super) fn cleanup(db: &AexusDatabase, files: Vec<ManagedFile>) -> Result<()> {
    if files.is_empty() {
        return Ok(());
    }
    let managed_root = db.managed_documents_dir().canonicalize().ok();
    let media_root = db.media_dir().canonicalize().ok();
    if managed_root.is_none() && media_root.is_none() {
        return Ok(());
    }
    // A second write reservation prevents another process from registering a
    // path between checking surviving references and unlinking a managed copy.
    db.with_transaction(|conn| {
        let mut references = BTreeSet::new();
        let mut q = conn.prepare("SELECT payload_json FROM documents")?;
        for raw in q.query_map([], |r| r.get::<_, String>(0))? {
            let doc: Value = serde_json::from_str(&raw?)?;
            references.extend(doc_files(&doc).filter_map(|path| std::fs::canonicalize(path).ok()));
        }
        drop(q);
        // Document snapshots recover deleted owners from their managed source.
        // The external original may be gone by the time a backup is restored.
        let mut history = conn.prepare(
            "SELECT EXISTS(SELECT 1 FROM notebook_versions WHERE owner_kind='document' AND owner_id=?)"
        )?;
        for file in files {
            if uuid::Uuid::parse_str(&file.owner).is_err() {
                continue;
            }
            let Ok(actual) = file.path.canonicalize() else {
                continue;
            };
            if references.contains(&actual)
                || history.query_row([&file.owner], |r| r.get::<_, bool>(0))?
            {
                continue;
            }
            let in_managed_doc = managed_root.as_ref().is_some_and(|root| {
                actual.parent() == Some(root.join(&file.owner).as_path())
            });
            let is_owned_cover = media_root.as_ref().is_some_and(|media| {
                actual.parent() == Some(media.as_path())
                    && actual
                        .file_name()
                        .and_then(|n| n.to_str())
                        .is_some_and(|name| name == format!("cover_{}.png", file.owner))
            });
            if !in_managed_doc && !is_owned_cover {
                continue;
            }
            if let Ok(meta) = file.path.symlink_metadata() {
                if meta.file_type().is_file() {
                    let _ = std::fs::remove_file(&actual);
                } else if in_managed_doc && meta.file_type().is_dir() {
                    let _ = std::fs::remove_dir_all(&actual);
                } else {
                    continue;
                }
                if in_managed_doc {
                    if let Some(root) = &managed_root {
                        let _ = std::fs::remove_dir(root.join(&file.owner));
                    }
                }
            }
        }
        Ok(())
    })
}

#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmptyTrashResult {
    pub deleted_document_ids: Vec<String>,
    pub deleted_study_set_ids: Vec<String>,
    pub failed_count: usize,
    pub first_failure: Option<String>,
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrashSelection {
    pub document_ids: BTreeSet<String>,
    pub study_set_ids: BTreeSet<String>,
}

impl AexusDatabase {
    // Patch only the trash flag and timestamp, preserving edits made since the shelf loaded.
    pub fn restore_trash(&self, selection: &TrashSelection) -> Result<usize> {
        self.with_transaction(|conn| {
            let now = crate::models::now_millis();
            let mut count = 0;
            for (table, ids) in [("documents", &selection.document_ids), ("study_sets", &selection.study_set_ids)] {
                if ids.is_empty() { continue; }
                count += conn.execute(
                    &format!("UPDATE {table} SET is_trashed=0, updated_at=?1, \
                        payload_json=json_set(payload_json,'$.isTrashed',json('false'),'$.updatedAt',?1) \
                        WHERE is_trashed=1 AND id IN (SELECT value FROM json_each(?2))"),
                    params![now, serde_json::to_string(ids)?],
                )?;
            }
            Ok(count)
        })
    }

    /// Permanently delete a document only if it is still in the trash inside the write transaction.
    pub fn delete_trashed_document_permanently(&self, id: &str) -> Result<bool> {
        let (deleted, files) = self.with_transaction(|conn| {
            let trashed: Option<i64> = conn
                .query_row("SELECT is_trashed FROM documents WHERE id=?1", [id], |r| r.get(0))
                .optional()?;
            if trashed != Some(1) {
                return Ok((false, Vec::new()));
            }
            let files = delete_document(conn, id, &BTreeSet::new())?;
            Ok((true, files))
        })?;
        cleanup(self, files)?;
        Ok(deleted)
    }

    /// Permanently delete a study set only if it is still in the trash inside the write transaction.
    pub fn delete_trashed_study_set_permanently(&self, id: &str) -> Result<bool> {
        self.with_transaction(|conn| {
            let trashed: Option<i64> = conn
                .query_row("SELECT is_trashed FROM study_sets WHERE id=?1", [id], |r| r.get(0))
                .optional()?;
            if trashed != Some(1) {
                return Ok(false);
            }
            delete_study(conn, id)?;
            Ok(true)
        })
    }

    /// Empty all currently-trashed items inside a single SQLite write transaction, continuing past
    /// individual failures (e.g., documents still referenced by an active virtual PDF) just like Swift
    /// `AexusDatabase.deleteTrashedDocumentPermanently` + `LibraryStoreExtensions.libraryEmptyTrash`.
    pub fn empty_trash_partial(&self) -> Result<EmptyTrashResult> {
        self.purge_trash(None)
    }

    /// Limit desktop confirmations to their original owners, even after a concurrent trash operation.
    pub fn purge_trash(&self, selection: Option<&TrashSelection>) -> Result<EmptyTrashResult> {
        let (result, files) = self.with_transaction(|conn| {
            let studies: Vec<String> = {
                let mut q = conn.prepare(
                    "SELECT id FROM study_sets WHERE is_trashed=1 ORDER BY updated_at DESC,id",
                )?;
                let rows = q
                    .query_map([], |r| r.get(0))?
                    .collect::<rusqlite::Result<Vec<String>>>()?;
                rows
            };
            // Delete trashed virtual PDFs before source PDFs so a trashed pair purges cleanly.
            let docs: Vec<String> = {
                let mut q = conn.prepare(
                    "SELECT id FROM documents WHERE is_trashed=1 \
                     ORDER BY CASE WHEN json_extract(payload_json,'$.virtualPDF') IS NOT NULL THEN 0 ELSE 1 END, \
                     updated_at DESC, id",
                )?;
                let rows = q
                    .query_map([], |r| r.get(0))?
                    .collect::<rusqlite::Result<Vec<String>>>()?;
                rows
            };
            let mut result = EmptyTrashResult::default();
            let mut files = Vec::new();
            let empty_set = BTreeSet::new();

            for id in docs {
                if selection.is_some_and(|s| !s.document_ids.contains(&id)) { continue; }
                conn.execute_batch("SAVEPOINT empty_trash_item")?;
                match delete_document(conn, &id, &empty_set) {
                    Ok(item_files) => {
                        conn.execute_batch("RELEASE SAVEPOINT empty_trash_item")?;
                        result.deleted_document_ids.push(id);
                        files.extend(item_files);
                    }
                    Err(err) => {
                        conn.execute_batch(
                            "ROLLBACK TO SAVEPOINT empty_trash_item; RELEASE SAVEPOINT empty_trash_item",
                        )?;
                        result.failed_count += 1;
                        if result.first_failure.is_none() {
                            result.first_failure = Some(err.to_string());
                        }
                    }
                }
            }
            for id in studies {
                if selection.is_some_and(|s| !s.study_set_ids.contains(&id)) { continue; }
                conn.execute_batch("SAVEPOINT empty_trash_item")?;
                match delete_study(conn, &id) {
                    Ok(()) => {
                        conn.execute_batch("RELEASE SAVEPOINT empty_trash_item")?;
                        result.deleted_study_set_ids.push(id);
                    }
                    Err(err) => {
                        conn.execute_batch(
                            "ROLLBACK TO SAVEPOINT empty_trash_item; RELEASE SAVEPOINT empty_trash_item",
                        )?;
                        result.failed_count += 1;
                        if result.first_failure.is_none() {
                            result.first_failure = Some(err.to_string());
                        }
                    }
                }
            }
            Ok((result, files))
        })?;
        cleanup(self, files)?;
        Ok(result)
    }

    /// Return the documents and study sets actually purged from this database.
    pub fn empty_trash(&self) -> Result<(Vec<String>, Vec<String>)> {
        let (docs, studies, files) = self.with_transaction(|conn| {
            let ids = |table: &str| -> Result<Vec<String>> {
                let mut q = conn.prepare(&format!(
                    "SELECT id FROM {table} WHERE is_trashed=1 ORDER BY updated_at DESC,id"
                ))?;
                let rows = q
                    .query_map([], |r| r.get(0))?
                    .collect::<rusqlite::Result<Vec<String>>>()?;
                Ok(rows)
            };
            let studies = ids("study_sets")?;
            let docs = ids("documents")?;
            let deleting = docs.iter().cloned().collect();
            for id in &studies {
                delete_study(conn, id)?;
            }
            let mut files = Vec::new();
            for id in &docs {
                files.extend(delete_document(conn, id, &deleting)?);
            }
            Ok((docs, studies, files))
        })?;
        cleanup(self, files)?;
        Ok((docs, studies))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{AexusDocument, DocumentFormat, VirtualPdfLayout, VirtualPdfPage};

    #[test]
    fn confirmed_trash_targets_exclude_later_additions_and_restored_items() -> Result<()> {
        let db = AexusDatabase::open_in_memory()?;
        let mut doc = AexusDocument::new("Draft", "/tmp/draft.pdf", DocumentFormat::Pdf, 2, 0);
        doc.is_trashed = true;
        db.upsert_document(&doc)?;
        let selection = TrashSelection {
            document_ids: BTreeSet::from([doc.id.clone()]),
            study_set_ids: BTreeSet::new(),
        };
        let study = db.create_study_set("Later".into(), Vec::new(), None)?;
        db.delete_study_set(&study.id, false)?;
        doc.bookmarks.push(1);
        db.upsert_document(&doc)?;
        assert_eq!(db.restore_trash(&selection)?, 1);
        assert_eq!(db.restore_trash(&selection)?, 0);
        let result = db.purge_trash(Some(&selection))?;
        assert!(result.deleted_document_ids.is_empty() && result.deleted_study_set_ids.is_empty());
        let restored = db.get_document(&doc.id)?.unwrap();
        assert!(!restored.is_trashed);
        assert_eq!(restored.bookmarks, vec![1]);
        assert_eq!(db.empty_trash_partial()?.deleted_study_set_ids, vec![study.id]);
        Ok(())
    }

    #[test]
    fn empty_trash_partial_skips_restored_items_and_continues_past_virtual_pdf_refs() -> Result<()> {
        let db = AexusDatabase::open_in_memory()?;
        let mut source = AexusDocument::new("Source", "/tmp/source.pdf", DocumentFormat::Pdf, 2, 0);
        source.is_trashed = true;
        db.upsert_document(&source)?;

        let mut other = AexusDocument::new("Other", "/tmp/other.pdf", DocumentFormat::Pdf, 1, 0);
        other.is_trashed = true;
        db.upsert_document(&other)?;

        let mut live_virtual =
            AexusDocument::new("Active Virtual", "/tmp/virtual.pdf", DocumentFormat::Pdf, 1, 0);
        live_virtual.virtual_pdf = Some(VirtualPdfLayout {
            pages: vec![VirtualPdfPage {
                id: "vp-1".into(),
                document_id: source.id.clone(),
                page_index: 0,
                source_excerpt_ids: Vec::new(),
            }],
        });
        db.upsert_document(&live_virtual)?;

        let mut restored = AexusDocument::new("Restored", "/tmp/restored.pdf", DocumentFormat::Pdf, 1, 0);
        restored.is_trashed = false;
        db.upsert_document(&restored)?;

        let study = db.create_study_set("Trashed Study".into(), Vec::new(), None)?;
        db.delete_study_set(&study.id, false)?;

        // Restored item must not be purged by delete_trashed_document_permanently.
        assert!(!db.delete_trashed_document_permanently(&restored.id)?);
        assert!(db.get_document(&restored.id)?.is_some());

        // Partial empty trash must delete `other` and `study` even though `source` is blocked by `live_virtual`.
        let res = db.empty_trash_partial()?;
        assert_eq!(res.deleted_document_ids, vec![other.id.clone()]);
        assert_eq!(res.deleted_study_set_ids, vec![study.id.clone()]);
        assert_eq!(res.failed_count, 1);
        assert!(res.first_failure.as_deref().unwrap_or("").contains("仍在引用"));
        assert!(db.get_document(&source.id)?.is_some());
        assert!(db.get_document(&other.id)?.is_none());
        assert!(db.get_document(&restored.id)?.is_some());
        assert!(db.get_study_set(&study.id)?.is_none());

        // When both virtual PDF and its source PDF are trashed, both purge cleanly.
        db.delete_document(&live_virtual.id, false)?;
        let res2 = db.empty_trash_partial()?;
        assert_eq!(res2.failed_count, 0);
        assert_eq!(res2.deleted_document_ids.len(), 2);
        assert!(db.get_document(&source.id)?.is_none());
        assert!(db.get_document(&live_virtual.id)?.is_none());
        Ok(())
    }
}
