mod connection;
mod schema;
mod library;
mod library_actions;
mod library_study_edit;
pub use library_study_edit::{CreateStudySetInput, StudyDocumentSelectionChange};
mod reader_index;
mod review_schedule;
#[cfg(test)]
mod review_consistency_tests;
pub use reader_index::IndexedReaderPage;
mod study;
mod graph_history;
pub use graph_history::{
    HistoryDirection, RecordedTopicCommentCommit, RecordedWorkbookCommit, StudyHistoryCommit,
    StudyHistoryEdit, StudyHistoryError, StudyHistoryResult, StudyHistoryScope, StudyHistoryToken,
    StudyNativeTitleExpectation,
};
mod bookmarks;
mod history;
mod attached_notebooks;
pub(crate) use attached_notebooks::prune_unmounted_pairs;
mod excerpt_ops;
mod excerpt_capture;
mod excerpt_catalog;
pub use excerpt_catalog::StudyExcerptCatalog;
mod excerpt_comments;
pub use excerpt_comments::AppendStudyTopicCommentResult;
mod node_projection;
mod excerpt_merge;
mod review_queue;
mod quickstart;
mod document_import;
mod epub_titles;
mod metadata;
pub mod categories;
mod library_preview;
pub use library_preview::{LibraryPreviewNode, LibraryStudyPreview};
mod search_index;
mod omni_search;
pub use omni_search::{
    OmniCandidate, OmniCandidateKind, OmniDisplayEntry, OmniDisplaySource,
    OmniPrimaryPresentation, OmniQueryMode, OmniQuickCommandCandidate, OmniSearchBudgets,
    OmniSearchRequest, OmniSearchResult, OmniSearchScope,
};
mod topic_index;
pub(crate) mod projected_root;
pub(crate) mod page_titles;
use library::{normalize_sidebar_tag, sidebar_category_parents};
mod review_sync;
pub mod review_deck;
pub mod study_layout;
mod review_mutations;
pub use review_mutations::LibraryReviewSummary;
mod review_card_edit;
pub use review_card_edit::ReviewBatch;
mod rich_cards;
mod manual_review;
pub use manual_review::ManualReviewCardInput;
mod extended_notes;
pub(crate) use extended_notes::{advance_paper_revisions, native_note_payload, remember_paper_revisions};
mod native;
mod relocate;
pub(crate) use native::{materialize_workbook, node_notes};
pub use native::{frames::frame_member_rect, snapshot_study_workbook};
pub use rows::{write_graph_workbook, write_workbook, GraphAnnotationEdit};
mod geometry;
mod trash;
pub use trash::{EmptyTrashResult, TrashSelection};
mod rows;
pub(crate) use rows::*;

use crate::models::*;
use aexus_mind::Workbook;
use aexus_review::{Flashcard, ReviewAlgorithm, ReviewLog, ReviewRating};
use anyhow::{anyhow, Context, Result};
use rusqlite::{params, Connection, OptionalExtension};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// Cross-platform SQLite WAL + FTS5 storage engine, 100% schema-compatible with Aexus Reader v3 `reader.sqlite`.
pub struct AexusDatabase {
    pub db_path: PathBuf,
    conn: Mutex<Connection>,
}

impl AexusDatabase {
    // ---- Flashcards & Review Logs ----

    pub fn upsert_flashcard(&self, card: &Flashcard) -> Result<()> {
        self.with_transaction(|conn| write_card(conn, card))
    }

    pub fn get_flashcard(&self, id: &str) -> Result<Option<Flashcard>> {
        self.with_conn(|conn| read_card(conn, id))
    }

    pub fn list_flashcards(
        &self,
        study_set_id: Option<&str>,
        due_only_at: Option<f64>,
    ) -> Result<Vec<Flashcard>> {
        self.with_conn(|conn| {
            let mut cards: Vec<Flashcard> = filtered_payloads(conn,
                "SELECT f.payload_json FROM flashcards f LEFT JOIN study_sets s ON f.study_set_id=s.id WHERE COALESCE(s.is_trashed,0)=0",
                &[("f.study_set_id = ?", optional(&study_set_id)), ("f.due_at <= ?", optional(&due_only_at))],
                " ORDER BY f.due_at ASC")?;
            cards.sort_by(|a, b| {
                a.state
                    .queue_priority()
                    .cmp(&b.state.queue_priority())
                    .then_with(|| a.due_at.partial_cmp(&b.due_at).unwrap_or(std::cmp::Ordering::Equal))
            });
            Ok(cards)
        })
    }

    pub fn insert_review_log(&self, log: &ReviewLog) -> Result<()> {
        self.with_transaction(|conn| write_log(conn, log))
    }

    pub fn list_review_logs(&self, study_set_id: Option<&str>) -> Result<Vec<ReviewLog>> {
        self.list_review_logs_since(study_set_id, None)
    }

    pub fn list_review_logs_since(
        &self,
        study_set_id: Option<&str>,
        since_ms: Option<f64>,
    ) -> Result<Vec<ReviewLog>> {
        self.with_conn(|conn| {
            filtered_payloads(
                conn,
                "SELECT payload_json FROM review_logs WHERE 1=1",
                &[
                    ("study_set_id = ?", optional(&study_set_id)),
                    ("reviewed_at >= ?", optional(&since_ms)),
                ],
                " ORDER BY reviewed_at DESC",
            )
        })
    }

    /// Take a single WAL snapshot for analytics. Keep history for deleted cards,
    /// but apply the same study visibility to both halves of the result.
    pub fn review_stats_snapshot(
        &self, study_set_id: Option<&str>,
    ) -> Result<(Vec<Flashcard>, Vec<ReviewLog>)> {
        self.with_conn(|conn| {
            let tx = conn.transaction()?;
            let cards = filtered_payloads(&tx,
                "SELECT f.payload_json FROM flashcards f LEFT JOIN study_sets s ON s.id=f.study_set_id
                 WHERE COALESCE(s.is_trashed,0)=0",
                &[("f.study_set_id = ?", optional(&study_set_id))], "")?;
            let logs = filtered_payloads(&tx,
                "SELECT l.payload_json FROM review_logs l LEFT JOIN study_sets s ON s.id=l.study_set_id
                 WHERE COALESCE(s.is_trashed,0)=0",
                &[("l.study_set_id = ?", optional(&study_set_id))], " ORDER BY l.reviewed_at DESC")?;
            tx.commit()?;
            Ok((cards, logs))
        })
    }

    pub fn rate_flashcard(
        &self,
        card_id: &str,
        rating: ReviewRating,
        duration_ms: i32,
    ) -> Result<aexus_review::ReviewSchedulePreview> {
        self.rate_flashcard_with_options(card_id, rating, duration_ms, None, None)
    }

    pub fn rate_flashcard_with_options(
        &self, card_id: &str, rating: ReviewRating, duration_ms: i32,
        algorithm: Option<ReviewAlgorithm>, retention: Option<f64>,
    ) -> Result<aexus_review::ReviewSchedulePreview> {
        review_schedule::validate_retention(retention)?;
        self.with_transaction(|conn| {
            let card = read_card(conn, card_id)?.context("复习卡已不存在")?;
            let preview = review_schedule::configured_scheduler(conn, algorithm, retention)?
                .schedule(&card, rating, None, duration_ms.max(0), now_millis());
            write_card(conn, &preview.updated_card)?;
            write_log(conn, &preview.review_log)?;
            conn.execute(
                // Preserve the actual stored log without duplicating IDs that
                // cloze regrouping and archive import intentionally remap.
                "INSERT INTO review_undo (log_id, card_id, before_json, after_json)
                 VALUES (?1, ?2, ?3, json_set(?4, '$._reviewLog', json_remove(
                    (SELECT payload_json FROM review_logs WHERE id=?1), '$.id', '$.cardID', '$.studySetID'
                 )))",
                params![preview.review_log.id, card.id, serde_json::to_string(&card)?, serde_json::to_string(&preview.updated_card)?],
            )?;
            Ok(preview)
        })
    }

    /// Consume a rendered review UI request without acknowledging a later command.
    pub fn acknowledge_review_ui(&self, expected: &str, applied: &serde_json::Value) -> Result<bool> {
        anyhow::ensure!(expected.len() <= 1_048_576 && serde_json::to_vec(applied)?.len() <= 1_048_576, "review receipt too large");
        let request: serde_json::Value = serde_json::from_str(expected)?;
        let Some(id) = request["requestID"].as_str().filter(|id| !id.trim().is_empty()) else { return Ok(false); };
        if applied["requestID"].as_str() != Some(id) || applied["applied"].as_bool() != Some(true)
            || request["studySetID"].as_str().filter(|id| !id.is_empty()).is_some_and(|id| applied["studySetID"].as_str() != Some(id)) { return Ok(false); }
        self.with_transaction(|conn| {
            let current = read_setting(conn, "review.ui.command")?;
            match current.as_deref() {
                Some(raw) if raw != expected => return Ok(false),
                None => {
                    let prior = read_setting(conn, "review.ui.applied")?.and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok());
                    return Ok(prior.is_some_and(|p| p["applied"].as_bool()==Some(true) && p["requestID"].as_str()==Some(id)
                        && p["studySetID"]==applied["studySetID"]));
                }
                _ => {}
            }
            if request["expiresAt"].as_f64().is_some_and(|expiry| expiry <= now_millis()) { return Ok(false); }
            let removed = conn.execute("DELETE FROM app_kv WHERE key='review.ui.command' AND value=?", [expected])?;
            if removed != 1 { return Ok(false); }
            conn.execute("INSERT INTO app_kv(key,value) VALUES('review.ui.applied',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                [serde_json::to_string(applied)?])?;
            Ok(true)
        })
    }

    pub fn undo_flashcard_rating(&self, log_id: &str) -> Result<Flashcard> {
        self.with_transaction(|conn| {
            let (card_id, study, before, after, current, log) = conn.query_row(
                "SELECT u.card_id, l.study_set_id, u.before_json, u.after_json, f.payload_json, l.payload_json
                 FROM review_undo u
                 JOIN review_logs l ON l.id = u.log_id AND l.card_id = u.card_id
                 JOIN flashcards f ON f.id = u.card_id AND f.study_set_id = l.study_set_id
                 WHERE u.log_id = ?1 AND l.reviewed_at = json_extract(l.payload_json,'$.reviewedAt')
                   AND NOT EXISTS (
                     SELECT 1 FROM review_logs later WHERE later.card_id = l.card_id AND later.rowid > l.rowid
                   )",
                [log_id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?, r.get::<_, String>(3)?, r.get::<_, String>(4)?, r.get::<_, String>(5)?)),
            ).optional()?.context("只能撤销这张卡片的最近一次评分")?;
            let mut current: serde_json::Value = serde_json::from_str(&current)?;
            let before: serde_json::Value = serde_json::from_str(&before)?;
            let after: serde_json::Value = serde_json::from_str(&after)?;
            let mut log: serde_json::Value = serde_json::from_str(&log)?;
            for card in [&before, &after, &current] {
                anyhow::ensure!(card["id"] == card_id && card["studySetID"] == study, "评分所属卡片或学习集已修改");
            }
            anyhow::ensure!(log["id"] == log_id && log["cardID"] == card_id && log["studySetID"] == study,
                "评分记录归属已修改，无法撤销");
            if let Some(expected) = after.get("_reviewLog") {
                let fields = log.as_object_mut().context("评分记录格式错误")?;
                for key in ["id", "cardID", "studySetID"] { fields.remove(key); }
                anyhow::ensure!(*expected == log, "评分记录已修改，无法撤销");
            } else {
                // Earlier undo rows only stored the two card snapshots.
                anyhow::ensure!(log["reviewedAt"] == after["lastReviewedAt"] && log["stateBefore"] == before["state"]
                    && log["stabilityAfter"] == after["stability"] && log["difficultyAfter"] == after["difficulty"]
                    && log["scheduledDays"] == after["scheduledDays"], "评分记录与排程不符，无法撤销");
            }
            for key in ["state","stability","difficulty","elapsedDays","scheduledDays","reps","lapses",
                        "sm2EaseFactor","sm2Interval","dueAt","lastReviewedAt"] {
                anyhow::ensure!(current[key] == after[key], "评分后排程已修改，无法撤销");
                current[key] = before[key].clone();
            }
            let card: Flashcard = serde_json::from_value(current)?;
            write_card(conn, &card)?;
            conn.execute("DELETE FROM review_logs WHERE id = ?1", [log_id])?;
            conn.execute("DELETE FROM review_undo WHERE log_id = ?1", [log_id])?;
            Ok(card)
        })
    }

    /// Generates or syncs flashcards from a study set's mind map topics & excerpts.
    pub fn sync_flashcards_from_study(&self, study_set_id: &str) -> Result<usize> {
        self.with_transaction(|conn| review_sync::sync(conn, study_set_id))
    }
}

fn single_payload<T: serde::de::DeserializeOwned>(conn: &Connection, sql: &str, id: &str) -> Result<Option<T>> {
    let mut stmt = conn.prepare_cached(sql)?;
    let mut rows = stmt.query([id])?;
    rows.next()?.map(|row| Ok(serde_json::from_str(row.get_ref(0)?.as_str()?)?)).transpose()
}

pub(crate) fn query_payloads<T: serde::de::DeserializeOwned>(
    conn: &Connection, sql: &str, args: impl rusqlite::Params,
) -> Result<Vec<T>> {
    let mut stmt = conn.prepare_cached(sql)?;
    let mut rows = stmt.query(args)?;
    let mut items = Vec::new();
    while let Some(row) = rows.next()? {
        items.push(serde_json::from_str(row.get_ref(0)?.as_str()?)?);
    }
    Ok(items)
}

fn optional<T: rusqlite::ToSql>(value: &Option<T>) -> Option<&dyn rusqlite::ToSql> {
    value.as_ref().map(|v| v as &dyn rusqlite::ToSql)
}

// Omit inactive predicates so SQLite can still use its column indexes.
// All SQL fragments are selected by the caller; only bound values come from users.
fn filtered_payloads<T: serde::de::DeserializeOwned>(
    conn: &Connection, base: &str, filters: &[(&str, Option<&dyn rusqlite::ToSql>)], order: &str,
) -> Result<Vec<T>> {
    let mut sql = base.to_owned();
    let mut args = Vec::with_capacity(filters.len());
    for &(predicate, value) in filters {
        if let Some(value) = value {
            sql.push_str(" AND ");
            sql.push_str(predicate);
            args.push(value);
        }
    }
    sql.push_str(order);
    query_payloads(conn, &sql, args.as_slice())
}
