use super::{
    metadata, query_payloads, read_setting, rows, search_index, single_payload, trash,
    write_document, write_page, AexusDatabase,
};
use crate::models::{now_millis, AexusDocument, CategoryFolder, LibraryStats, SearchHit};
use anyhow::Result;
use rusqlite::{params, Connection, OptionalExtension};
use std::collections::HashMap;

impl AexusDatabase {
    pub fn patch_document_progress(
        &self, id: &str, current_page: i32, progress: f64, media_position: Option<i64>,
    ) -> Result<AexusDocument> {
        self.patch_reader_position(id, current_page, progress, media_position, None)
    }

    pub fn patch_reader_position(
        &self, id: &str, current_page: i32, progress: f64,
        media_position: Option<i64>, epub_offset: Option<u32>,
    ) -> Result<AexusDocument> {
        anyhow::ensure!(progress.is_finite() && (0.0..=1.0).contains(&progress), "阅读进度超出范围");
        anyhow::ensure!(media_position.is_none_or(|p| p >= 0), "媒体位置不能为负");
        self.with_transaction(|conn| {
            let raw: String = conn.query_row("SELECT payload_json FROM documents WHERE id=?1 AND is_trashed=0", [id], |r| r.get(0))?;
            let mut payload: serde_json::Value = serde_json::from_str(&raw)?;
            let count = payload["pageCount"].as_i64().unwrap_or(1).max(1);
            anyhow::ensure!(current_page >= 0 && i64::from(current_page) < count, "页码超出范围");
            let now = now_millis();
            if let Some(offset) = epub_offset {
                anyhow::ensure!(payload["format"] == "epub", "章内位置仅适用于 EPUB");
                payload["epubCharacterOffset"] = offset.into();
            } else if payload["currentPage"] != current_page {
                payload.as_object_mut().unwrap().remove("epubCharacterOffset");
            }
            payload["currentPage"] = current_page.into();
            payload["readingProgress"] = progress.into();
            payload["lastOpenedAt"] = now.into();
            payload["updatedAt"] = now.into();
            if let Some(ms) = media_position { payload["mediaPositionMilliseconds"] = ms.into(); }
            conn.execute("UPDATE documents SET payload_json=?1,updated_at=?2 WHERE id=?3", params![payload.to_string(), now, id])?;
            Ok(serde_json::from_value(payload)?)
        })
    }

    pub fn import_document_with_pages(
        &self,
        doc: &AexusDocument,
        pages: &[(i32, String, String)],
    ) -> Result<()> {
        self.with_transaction(|conn| {
            write_document(conn, doc)?;
            for (page, title, text) in pages {
                write_page(conn, &doc.id, *page, title, text, "")?;
            }
            Ok(())
        })
    }

    pub fn get_kv(&self, key: &str) -> Result<Option<String>> {
        self.with_conn(|conn| read_setting(conn, key))
    }

    pub fn set_kv(&self, key: &str, value: &str) -> Result<()> {
        self.with_conn(|conn| {
            conn.execute(
                "INSERT OR REPLACE INTO app_kv (key, value) VALUES (?1, ?2)",
                params![key, value],
            )?;
            Ok(())
        })
    }

    pub fn delete_kv(&self, key: &str) -> Result<()> {
        self.with_conn(|conn| {
            conn.execute("DELETE FROM app_kv WHERE key = ?1", params![key])?;
            Ok(())
        })
    }

    pub fn list_all_kv(&self) -> Result<HashMap<String, String>> {
        self.with_conn(|conn| {
            let mut stmt = conn.prepare_cached("SELECT key, value FROM app_kv ORDER BY key")?;
            let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
            Ok(rows.collect::<rusqlite::Result<_>>()?)
        })
    }

    // ---- Folders ----

    pub fn upsert_folder(&self, folder: &CategoryFolder) -> Result<()> {
        let json = serde_json::to_string(folder)?;
        self.with_conn(|conn| {
            conn.execute(
                "INSERT OR REPLACE INTO folders (id, parent_id, name, sort_order, payload_json) VALUES (?1, ?2, ?3, ?4, ?5)",
                params![folder.id, folder.parent_id, folder.name, folder.sort_order, json],
            )?;
            Ok(())
        })
    }

    pub fn list_folders(&self) -> Result<Vec<CategoryFolder>> {
        self.with_conn(|conn| query_payloads(conn,
            "SELECT payload_json FROM folders ORDER BY sort_order ASC, name ASC", []))
    }

    pub fn move_folder(&self, id: &str, parent_id: Option<&str>) -> Result<CategoryFolder> {
        self.with_transaction(|conn| {
            let raw: String = conn.query_row("SELECT payload_json FROM folders WHERE id=?1", [id], |r| r.get(0))?;
            let mut folder: CategoryFolder = serde_json::from_str(&raw)?;
            if let Some(parent) = parent_id {
                let exists: bool = conn.query_row("SELECT EXISTS(SELECT 1 FROM folders WHERE id=?1)", [parent], |r| r.get(0))?;
                anyhow::ensure!(exists, "找不到目标文件夹");
                let cycle: bool = conn.query_row(
                    "WITH RECURSIVE descendants(id) AS (
                       SELECT ?1 UNION SELECT f.id FROM folders f JOIN descendants d ON f.parent_id=d.id
                     ) SELECT EXISTS(SELECT 1 FROM descendants WHERE id=?2)", params![id, parent], |r| r.get(0)
                )?;
                anyhow::ensure!(!cycle, "无法移入自身或下级文件夹");
            }
            if folder.parent_id.as_deref() != parent_id {
                folder.parent_id = parent_id.map(str::to_owned);
                folder.sort_order = conn.query_row("SELECT coalesce(max(sort_order),-1)+1 FROM folders WHERE parent_id IS ?1", [parent_id], |r| r.get(0))?;
                conn.execute("UPDATE folders SET parent_id=?1, sort_order=?2, payload_json=json_set(payload_json,'$.parentID',?1,'$.sortOrder',?2) WHERE id=?3",
                    params![parent_id,folder.sort_order,id])?;
            }
            Ok(folder)
        })
    }

    pub fn delete_folder(&self, folder_id: &str) -> Result<()> {
        self.with_transaction(|conn| {
            let parent: Option<String> = conn.query_row(
                "SELECT parent_id FROM folders WHERE id=?1", [folder_id], |r| r.get(0)
            )?;
            conn.execute("UPDATE folders SET parent_id=?1, payload_json=json_set(payload_json,'$.parentID',?1) WHERE parent_id=?2", params![parent,folder_id])?;
            for table in ["documents","study_sets"] {
                conn.execute(&format!("UPDATE {table} SET folder_id=?1, payload_json=json_set(payload_json,'$.folderID',?1) WHERE folder_id=?2"),
                    params![parent,folder_id])?;
            }
            conn.execute("DELETE FROM folders WHERE id = ?1", [folder_id])?;
            Ok(())
        })
    }

    // ---- Documents ----

    pub fn upsert_document(&self, doc: &AexusDocument) -> Result<()> {
        self.with_transaction(|conn| rows::write_typed_document(conn, doc))
    }

    pub fn get_document(&self, id: &str) -> Result<Option<AexusDocument>> {
        self.with_conn(|conn| single_payload(conn, "SELECT payload_json FROM documents WHERE id=?1", id))
    }

    pub fn list_documents(&self, include_trashed: bool) -> Result<Vec<AexusDocument>> {
        self.with_conn(|conn| {
            let sql = if include_trashed {
                "SELECT payload_json FROM documents ORDER BY updated_at DESC"
            } else {
                "SELECT payload_json FROM documents WHERE is_trashed = 0 ORDER BY updated_at DESC"
            };
            query_payloads(conn, sql, [])
        })
    }

    pub fn has_registered_document_path(&self, canonical_target: &std::path::Path) -> Result<bool> {
        let target_str = canonical_target.to_string_lossy().into_owned();
        let candidates: Vec<String> = self.with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT file_path, json_extract(payload_json, '$.coverImagePath') FROM documents",
            )?;
            let rows = stmt.query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                ))
            })?;
            let mut out = Vec::new();
            for row in rows {
                let (file_path, cover_path) = row?;
                if !file_path.is_empty() {
                    out.push(file_path);
                }
                if let Some(cover) = cover_path {
                    if !cover.is_empty() {
                        out.push(cover);
                    }
                }
            }
            Ok(out)
        })?;
        // Check exact matches before running filesystem canonicalize outside the DB lock.
        if candidates.iter().any(|c| c == &target_str) {
            return Ok(true);
        }
        Ok(candidates.iter().any(|c| {
            std::path::Path::new(c)
                .canonicalize()
                .is_ok_and(|p| p == canonical_target)
        }))
    }

    pub fn delete_document_permanently(&self, id: &str) -> Result<()> {
        let files = self.with_transaction(|conn| trash::delete_document(conn,id,&Default::default()))?;
        trash::cleanup(self, files)
    }

    // ---- Document Pages & FTS5 ----

    pub fn upsert_document_page(
        &self,
        document_id: &str,
        page_index: i32,
        title: &str,
        raw_text: &str,
        ocr_text: &str,
    ) -> Result<()> {
        self.with_transaction(|conn| rows::write_labeled_page(
            conn, document_id, page_index, super::page_titles::Label::Document(title), raw_text, ocr_text,
        ))
    }

    pub fn get_document_page_text(&self, document_id: &str, page_index: i32) -> Result<(String, String)> {
        self.with_conn(|conn| {
            Ok(conn
                .query_row(
                    "SELECT raw_text, ocr_text FROM document_pages WHERE document_id = ?1 AND page_index = ?2",
                    params![document_id, page_index],
                    |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
                )
                .optional()?
                .unwrap_or_default())
        })
    }

    pub fn search_full_text(&self, raw_query: &str, limit: usize) -> Result<Vec<SearchHit>> {
        // Ranked pages, literal fallback and document metadata must all reflect
        // the same WAL snapshot even if another process commits between passes.
        self.with_conn(|conn| {
            let snapshot = conn.transaction()?;
            let hits = search_index::search(&snapshot, raw_query, limit)?;
            snapshot.commit()?;
            Ok(hits)
        })
    }

    pub fn library_stats(&self) -> Result<LibraryStats> {
        self.with_conn(|conn| {
            let (total, active, studies, folders): (usize, usize, usize, usize) = conn.query_row(
                "SELECT count(*), count(*) FILTER (WHERE coalesce(json_extract(payload_json,'$.isTrashed'),0)=0),
                    (SELECT count(*) FROM study_sets WHERE is_trashed=0), (SELECT count(*) FROM folders)
                    FROM documents", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )?;
            shelf_stats(conn, active, total-active, studies, folders)
        })
    }

    pub fn library_stats_for_loaded_shelf(&self, documents: &[AexusDocument], active_studies: usize, folders: usize) -> Result<LibraryStats> {
        let active = documents.iter().filter(|doc| !doc.is_trashed).count();
        self.with_conn(|conn| shelf_stats(conn, active, documents.len()-active, active_studies, folders))
    }
}

fn shelf_stats(conn: &Connection, document_count: usize, trashed_document_count: usize, study_set_count: usize, folder_count: usize) -> Result<LibraryStats> {
    let document_card_counts = metadata::document_card_counts(conn)?;
    // Swift's persisted dueAt is milliseconds. Older libraries may use seconds in the SQL sort column.
    let mut stmt = conn.prepare_cached("SELECT count(*), count(*) FILTER (WHERE json_extract(f.payload_json,'$.dueAt') <= ?1),
        (SELECT count(*) FROM excerpts), (SELECT count(*) FROM page_annotations),
        (SELECT count(*) FROM pdf_extended_notes WHERE payload_json IS NOT NULL), (SELECT count(*) FROM notebook_versions)
        FROM flashcards f LEFT JOIN study_sets s ON s.id=f.study_set_id WHERE coalesce(s.is_trashed,0)=0")?;
    let mut stats = stmt.query_row([now_millis()], |r| Ok(LibraryStats {
        document_count, trashed_document_count, study_set_count, folder_count,
        flashcard_count: r.get(0)?, due_flashcard_count: r.get(1)?, excerpt_count: r.get(2)?,
        annotation_count: r.get(3)?, extended_note_count: r.get(4)?, version_count: r.get(5)?,
        tag_counts: HashMap::new(), document_card_counts,
    }))?;
    stats.tag_counts = sidebar_tag_counts(conn)?;
    Ok(stats)
}

/// The category catalog and tagged owners are read by a single SQLite statement. Trashed
/// owners can reveal category names, while only live owners contribute to their weights.
fn sidebar_tag_counts(conn: &Connection) -> Result<HashMap<String,usize>> {
    use std::collections::HashSet;
    const SQL: &str = "
        WITH owners(item, active, payload) AS (
            SELECT 'document:' || id, is_trashed=0, payload_json FROM documents
            UNION ALL SELECT 'study:' || id, is_trashed=0, payload_json FROM study_sets
            UNION ALL SELECT 'card:' || f.id, COALESCE(s.is_trashed,1)=0, f.payload_json
                      FROM flashcards f LEFT JOIN study_sets s ON s.id=f.study_set_id
        )
        SELECT NULL, 0, value FROM app_kv WHERE key='library.category-catalog.v1'
        UNION ALL
        SELECT item, active, tag.value FROM owners, json_each(owners.payload,'$.tags') tag
        WHERE tag.type='text'";
    let mut statement=conn.prepare(SQL)?;
    let mut rows=statement.query([])?;
    let mut assigned:HashMap<String,HashSet<String>>=HashMap::new();
    let mut counts=HashMap::new();
    let mut catalog=None;
    while let Some(row)=rows.next()? {
        let item:Option<String>=row.get(0)?;
        let raw:String=row.get(2)?;
        let Some(item)=item else { catalog=Some(raw); continue; };
        let tag=normalize_sidebar_tag(&raw);
        if tag.is_empty() { continue; }
        counts.entry(tag.clone()).or_insert(0usize);
        if row.get::<_,bool>(1)? { assigned.entry(item).or_default().insert(tag); }
    }
    let parents=match catalog {
        None => HashMap::new(),
        Some(raw) => match sidebar_category_parents(&raw) {
            Some(valid) => valid,
            // Native libraryCategories suppresses an unreadable catalog and preserves its original bytes.
            None => return Ok(HashMap::new()),
        }
    };
    for name in parents.keys() { counts.entry(name.clone()).or_insert(0); }
    for tags in assigned.values() {
        let mut covered:HashSet<&str>=HashSet::new();
        for tag in tags {
            let mut name=Some(tag.as_str());
            while let Some(current)=name {
                if !covered.insert(current) { break; }
                name=parents.get(current).and_then(|parent|parent.as_deref());
            }
        }
        for name in covered {
            if let Some(count)=counts.get_mut(name) { *count+=1; }
        }
    }
    Ok(counts)
}

pub(super) fn normalize_sidebar_tag(raw:&str)->String {
    raw.trim().trim_matches('#').replace(' ', "_")
}

pub(super) fn sidebar_category_parents(raw:&str)->Option<HashMap<String,Option<String>>> {
    use std::collections::HashSet;
    #[derive(serde::Deserialize)]
    struct Catalog {version:i64,categories:Vec<Category>}
    #[derive(serde::Deserialize)]
    #[serde(rename_all="camelCase")]
    struct Category {name:String,parent_name:Option<String>}
    let catalog:Catalog=serde_json::from_str(raw).ok()?;
    if catalog.version!=1 { return None; }
    let mut parents=HashMap::new();
    for category in catalog.categories {
        if category.name.is_empty() || category.name.chars().any(char::is_control)
            || normalize_sidebar_tag(&category.name)!=category.name
            || parents.insert(category.name,category.parent_name).is_some() { return None; }
    }
    // Validate references/cycles once before discovering legacy names. A tag found
    // on an item cannot repair a broken parent reference in the persisted catalog.
    let mut checked:HashSet<&str>=HashSet::new();
    for name in parents.keys() {
        let mut path=HashSet::new();
        let mut cursor=Some(name.as_str());
        while let Some(entry)=cursor {
            if checked.contains(entry) { break; }
            if !path.insert(entry) { return None; }
            cursor=parents.get(entry)?.as_deref();
        }
        checked.extend(path);
    }
    drop(checked);
    Some(parents)
}

#[test]
fn deleting_a_subfolder_retains_the_parent_and_epub_position() -> Result<()> {
    let db = AexusDatabase::open_in_memory()?;
    let parent = db.create_folder("Parent".into(), None)?;
    let child = db.create_folder("Child".into(), Some(parent.id.clone()))?;
    let nested = db.create_folder("Nested".into(), Some(child.id.clone()))?;
    let study = db.create_study_set("Trashed".into(), vec![], Some(child.id.clone()))?;
    db.delete_study_set(&study.id, false)?;
    let mut doc = AexusDocument::new("Book", "/book.epub", crate::models::DocumentFormat::Epub, 3, 0);
    doc.folder_id = Some(child.id.clone());
    db.upsert_document(&doc)?;
    db.patch_reader_position(&doc.id, 1, 0.5, None, Some(312))?;
    db.delete_folder(&child.id)?;
    let book = db.get_document(&doc.id)?.unwrap();
    assert_eq!(book.epub_character_offset, Some(312));
    assert_eq!(book.folder_id.as_ref(), Some(&parent.id));
    assert_eq!(db.get_study_set(&study.id)?.unwrap().folder_id.as_ref(), Some(&parent.id));
    assert_eq!(db.list_folders()?.iter().find(|f| f.id==nested.id).unwrap().parent_id.as_ref(), Some(&parent.id));
    assert_eq!(db.patch_document_progress(&doc.id, 2, 0.8, None)?.epub_character_offset, None);
    Ok(())
}
