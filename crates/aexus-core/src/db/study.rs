use super::{
    excerpt_capture, excerpt_ops, extended_notes, filtered_payloads, native, optional,
    query_payloads, read_study, read_workbook, single_payload, trash, write_annotation,
    write_excerpt, write_note, write_study, write_workbook, AexusDatabase,
};
use crate::models::{now_millis, Excerpt, PageAnnotation, PdfExtendedNote, StudySet};
use aexus_mind::Workbook;
use anyhow::{anyhow, Context, Result};
use rusqlite::{params, OptionalExtension};

#[cfg(test)]
mod canonical_tests;

impl AexusDatabase {
    pub fn create_study_with_workbook(&self, study: &StudySet, workbook: &Workbook) -> Result<()> {
        self.with_transaction(|conn| {
            write_study(conn, study)?;
            write_workbook(conn, &study.id, workbook, Some(0))?;
            Ok(())
        })
    }

    pub fn upsert_study_set(&self, study: &StudySet) -> Result<()> {
        self.with_transaction(|conn| write_study(conn, study))
    }

    pub fn get_study_set(&self, id: &str) -> Result<Option<StudySet>> {
        self.with_conn(|conn| read_study(conn, id))
    }

    pub fn list_study_sets(&self, include_trashed: bool) -> Result<Vec<StudySet>> {
        self.read_study_sets(include_trashed).map(|(studies, _)| studies)
    }

    pub fn list_study_sets_with_active_count(&self) -> Result<(Vec<StudySet>, usize)> {
        self.read_study_sets(true)
    }

    fn read_study_sets(&self, include_trashed: bool) -> Result<(Vec<StudySet>, usize)> {
        self.with_conn(|conn| {
            let sql = if include_trashed {
                "SELECT payload_json, is_trashed=0 FROM study_sets ORDER BY updated_at DESC"
            } else {
                "SELECT payload_json, 1 FROM study_sets WHERE is_trashed=0 ORDER BY updated_at DESC"
            };
            let mut stmt = conn.prepare_cached(sql)?;
            let mut rows = stmt.query([])?;
            let mut studies = Vec::new();
            let mut active = 0;
            while let Some(row) = rows.next()? {
                studies.push(serde_json::from_str(row.get_ref(0)?.as_str()?)?);
                active += usize::from(row.get::<_, bool>(1)?);
            }
            Ok((studies, active))
        })
    }

    pub fn delete_study_set_permanently(&self, id: &str) -> Result<()> {
        self.with_transaction(|conn| trash::delete_study(conn, id))
    }

    pub fn load_or_create_workbook(&self, study_id: &str) -> Result<(i64, Workbook)> {
        self.with_transaction(|conn| {
            if let Some(existing) = read_workbook(conn, study_id)? { return Ok(existing); }
            let study = read_study(conn, study_id)?.context("找不到学习集")?;
            native::materialize_workbook(conn, &study)
        })
    }

    /// Snapshot the source and attach its topic while holding one SQLite write reservation.
    pub fn capture_excerpt(
        &self, excerpt: Excerpt, add_to_map: Option<bool>, sheet_index: usize, parent: Option<&str>,
    ) -> Result<Excerpt> {
        self.with_transaction(|conn| excerpt_capture::capture(conn, excerpt, add_to_map, sheet_index, parent))
    }

    pub fn get_study_workbook(&self, study_set_id: &str) -> Result<Option<(i64, Workbook)>> {
        self.with_transaction(|conn| {
            if let Some(existing) = read_workbook(conn, study_set_id)? { return Ok(Some(existing)); }
            let Some(study) = read_study(conn, study_set_id)? else { return Ok(None); };
            let has_graph: bool = conn.query_row("SELECT EXISTS(SELECT 1 FROM mindmap_nodes WHERE study_set_id=?1) OR EXISTS(SELECT 1 FROM mindmap_frames WHERE study_set_id=?1)", [study_set_id], |r| r.get(0))?;
            if has_graph { Ok(Some(native::materialize_workbook(conn, &study)?)) } else { Ok(None) }
        })
    }

    pub fn resolve_card_owner(
        &self,
        candidates: &[String],
        document_id: Option<&str>,
        node_id: &str,
    ) -> Result<Option<String>> {
        if candidates.is_empty() || node_id.is_empty() {
            return Ok(None);
        }
        let same_id = |a: &str, b: &str| {
            a == b
                || (uuid::Uuid::parse_str(a).is_ok()
                    && uuid::Uuid::parse_str(b).is_ok()
                    && a.eq_ignore_ascii_case(b))
        };
        let matches_topic = |topic: &aexus_mind::Topic| {
            [
                Some(topic.id.as_str()),
                topic.foreign_id.as_deref(),
                topic.extras.get("aexus.margin.legacyNodeID").and_then(serde_json::Value::as_str),
                topic.extras.get("aexusLegacyNodeID").and_then(serde_json::Value::as_str),
            ]
            .into_iter()
            .flatten()
            .any(|id| same_id(id, node_id))
        };
        self.with_conn(|conn| {
            let candidates_json = serde_json::to_string(candidates)?;
            let mut stmt = conn.prepare(
                "SELECT study_set_id, payload_json FROM flashcards
                 WHERE study_set_id IN (SELECT value FROM json_each(?1))",
            )?;
            let mut owners = std::collections::HashSet::new();
            let rows = stmt.query_map([&candidates_json], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })?;
            for row in rows {
                let (study_id, raw) = row?;
                if owners.contains(&study_id) {
                    continue;
                }
                let card: aexus_review::Flashcard = serde_json::from_str(&raw)?;
                if (document_id.is_none() || card.document_id.as_deref() == document_id)
                    && [
                        Some(card.id.as_str()),
                        card.source_node_id.as_deref(),
                        card.source_excerpt_id.as_deref(),
                    ]
                    .into_iter()
                    .flatten()
                    .any(|id| same_id(id, node_id))
                {
                    owners.insert(study_id);
                }
            }
            if let Some(id) = candidates.iter().find(|id| owners.contains(*id)) {
                return Ok(Some(id.clone()));
            }
            for id in candidates {
                if let Some((_, book)) = super::rows::read_text_workbook(conn, id)? {
                    if book.topics().any(|(_, topic)| matches_topic(topic)) {
                        return Ok(Some(id.clone()));
                    }
                    continue;
                }
                let node_rows = query_payloads::<crate::MindMapNode>(
                    conn,
                    "SELECT payload_json FROM mindmap_nodes WHERE study_set_id=?1",
                    [id.as_str()],
                )?;
                if node_rows.iter().any(|n| same_id(&n.id, node_id)) {
                    return Ok(Some(id.clone()));
                }
            }
            Ok(None)
        })
    }

    pub fn save_study_workbook(
        &self,
        study_set_id: &str,
        workbook: &Workbook,
        expected_revision: Option<i64>,
    ) -> Result<i64> {
        self.with_transaction(|conn| write_workbook(conn, study_set_id, workbook, expected_revision))
    }

    /// Save and read the canonical graph under the same write reservation.
    /// Preserve native read baselines instead of treating the submitted book as the saved view.
    pub fn save_study_workbook_canonical(
        &self,
        study_set_id: &str,
        workbook: &Workbook,
        expected_revision: Option<i64>,
    ) -> Result<(i64, Workbook)> {
        self.with_transaction(|conn| {
            let revision = write_workbook(conn, study_set_id, workbook, expected_revision)?;
            let (saved_revision, canonical) = read_workbook(conn, study_set_id)?
                .context("已保存工作簿不存在")?;
            anyhow::ensure!(saved_revision == revision, "工作簿保存后版本不一致");
            Ok((revision, canonical))
        })
    }

    // ---- Excerpts ----

    pub fn upsert_excerpt(&self, excerpt: &Excerpt) -> Result<()> {
        self.with_transaction(|conn| write_excerpt(conn, excerpt))
    }

    pub fn list_excerpts(
        &self,
        study_set_id: Option<&str>,
        document_id: Option<&str>,
    ) -> Result<Vec<Excerpt>> {
        self.with_conn(|conn| {
            filtered_payloads(conn, "SELECT payload_json FROM excerpts WHERE 1=1",
                &[("study_set_id = ?", optional(&study_set_id)), ("document_id = ?", optional(&document_id))],
                " ORDER BY page_index ASC, created_at ASC")
        })
    }

    pub fn get_excerpt(&self, id: &str) -> Result<Option<Excerpt>> {
        self.with_conn(|conn| single_payload(conn, "SELECT payload_json FROM excerpts WHERE id=?1", id))
    }

    pub fn delete_excerpt(&self, id: &str) -> Result<()> {
        self.with_transaction(|conn| excerpt_ops::delete(conn, id))
    }

    pub fn edit_excerpt(&self, excerpt: &Excerpt) -> Result<()> {
        self.with_transaction(|conn| excerpt_ops::edit(conn, excerpt, None, None).map(|_| ()))
    }

    pub fn edit_excerpt_if_current(&self, old:&Excerpt, next:&Excerpt) -> Result<()> {
        self.with_transaction(|conn| excerpt_ops::edit(conn,next,Some(old),None).map(|_| ()))
    }

    pub fn save_excerpt_changes(&self, next:&Excerpt, expected:Option<&Excerpt>) -> Result<Excerpt> {
        self.with_transaction(|conn| excerpt_ops::edit(conn,next,expected,Some(next.updated_at)))
    }

    // ---- Page Annotations (Ink / Shapes / Textboxes) ----

    pub fn upsert_annotation(&self, ann: &PageAnnotation) -> Result<()> {
        self.with_transaction(|conn| write_annotation(conn, ann))
    }

    pub fn list_annotations(
        &self,
        study_set_id: &str,
        document_id: &str,
        page_index: Option<i32>,
    ) -> Result<Vec<PageAnnotation>> {
        self.with_conn(|conn| {
            if let Some(page) = page_index {
                query_payloads(conn, "SELECT payload_json FROM page_annotations WHERE study_set_id=?1 AND document_id=?2 AND page_index=?3 ORDER BY created_at ASC",
                    params![study_set_id, document_id, page])
            } else {
                query_payloads(conn, "SELECT payload_json FROM page_annotations WHERE study_set_id=?1 AND document_id=?2 ORDER BY page_index ASC, created_at ASC",
                    params![study_set_id, document_id])
            }
        })
    }

    pub fn delete_annotation(&self, id: &str) -> Result<()> {
        self.with_conn(|conn| {
            conn.execute("DELETE FROM page_annotations WHERE id = ?1", params![id])?;
            Ok(())
        })
    }

    /// Atomically verifies that a single annotation matches `expected` and applies `desired`
    /// (insert/update or delete) in one transaction without loading the document's other strokes.
    pub fn apply_annotation_history_step(
        &self,
        id: &str,
        expected: Option<&PageAnnotation>,
        desired: Option<&PageAnnotation>,
    ) -> Result<Option<PageAnnotation>> {
        self.with_transaction(|conn| {
            let current: Option<PageAnnotation> = conn
                .query_row(
                    "SELECT payload_json FROM page_annotations WHERE id = ?1",
                    params![id],
                    |row| row.get::<_, String>(0),
                )
                .optional()?
                .map(|raw| serde_json::from_str::<PageAnnotation>(&raw))
                .transpose()?;
            let current_val = current.as_ref().map(serde_json::to_value).transpose()?;
            let expected_val = expected.map(serde_json::to_value).transpose()?;
            anyhow::ensure!(
                current_val == expected_val,
                "annotation conflict: modified outside this editor"
            );
            match desired {
                Some(ann) => {
                    write_annotation(conn, ann)?;
                    Ok(Some(ann.clone()))
                }
                None => {
                    conn.execute("DELETE FROM page_annotations WHERE id = ?1", params![id])?;
                    Ok(None)
                }
            }
        })
    }

    // ---- PDF Extended Notes ----

    pub fn upsert_extended_note(&self, note: &PdfExtendedNote) -> Result<()> {
        self.with_transaction(|conn| write_note(conn, note))
    }

    pub fn list_extended_notes(
        &self,
        study_set_id: &str,
        document_id: &str,
    ) -> Result<Vec<PdfExtendedNote>> {
        extended_notes::list(self, study_set_id, document_id)
    }

    pub fn save_extended_note_checked(&self, mut note: PdfExtendedNote) -> Result<PdfExtendedNote> {
        self.with_transaction(|conn| {
            let row: Option<(i32,bool,String,String)> = conn.query_row(
                "SELECT revision,payload_json IS NOT NULL,study_set_id,document_id FROM pdf_extended_notes WHERE id=?1",
                [&note.id], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?))
            ).optional()?;
            match row {
                None if note.revision == 0 => {},
                Some((rev,true,sid,did)) if rev == note.revision && sid == note.study_set_id && did == note.document_id => {},
                _ => return Err(anyhow!("revision conflict: 扩展笔记已更新或删除，请保留草稿")),
            }
            if let Some(id) = &note.source_excerpt_id {
                let occupied: bool = conn.query_row("SELECT EXISTS(SELECT 1 FROM pdf_extended_notes WHERE id<>?1 AND json_extract(payload_json,'$.sourceExcerptID')=?2)",
                    params![note.id,id], |r| r.get(0))?;
                anyhow::ensure!(!occupied,"该摘录已关联其他扩展笔记");
            }
            note.revision = note.revision.checked_add(1).context("笔记版本超出范围")?;
            note.updated_at = now_millis();
            write_note(conn, &note)?;
            let saved:String=conn.query_row("SELECT payload_json FROM pdf_extended_notes WHERE id=?1",[&note.id],|row|row.get(0))?;
            Ok(serde_json::from_str(&saved)?)
        })
    }

    pub fn delete_extended_note_if_revision(&self, id: &str, expected: Option<i32>) -> Result<()> {
        self.with_transaction(|conn| {
            let count = conn.execute("UPDATE pdf_extended_notes SET revision=revision+1,payload_json=NULL
                WHERE id=?1 AND payload_json IS NOT NULL AND (?2 IS NULL OR revision=?2)", params![id, expected])?;
            anyhow::ensure!(expected.is_none() || count == 1,"revision conflict: 扩展笔记已更新或删除");
            Ok(())
        })
    }

    pub fn delete_extended_note(&self, id: &str) -> Result<()> {
        self.delete_extended_note_if_revision(id, None)
    }
}
