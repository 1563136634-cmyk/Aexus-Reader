use super::{write_card,AexusDatabase};
use aexus_review::{Flashcard,FlashcardState};
use anyhow::{ensure,Result};
use rusqlite::params;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryReviewSummary {
    pub study_set_id: String,
    pub total: usize,
    pub due: usize,
    pub fresh: usize,
    pub next_due_at: Option<f64>,
    pub preview: Vec<Flashcard>,
}

impl AexusDatabase {
    /// Reschedule every card in a deck to be due immediately while preserving all FSRS/SM-2 scheduling history.
    pub fn schedule_review_deck_due_today(&self, study_id: &str, deck: &str) -> Result<usize> {
        ensure!(!study_id.is_empty(), "schedule-deck requires a study set");
        self.with_transaction(|conn| {
            let mut stmt = conn.prepare(
                "SELECT payload_json FROM flashcards WHERE study_set_id=?1 AND deck_name=?2",
            )?;
            let records = stmt
                .query_map(params![study_id, deck], |row| row.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            drop(stmt);
            let now = crate::models::now_millis();
            for raw in &records {
                let mut card: Flashcard = serde_json::from_str(raw)?;
                card.due_at = now;
                write_card(conn, &card)?;
                conn.execute("DELETE FROM review_undo WHERE card_id=?1", [&card.id])?;
            }
            Ok(records.len())
        })
    }

    /// Lightweight per-study summary for the Library review shelf without transferring full card payloads.
    pub fn list_library_review_summaries(&self, now_ms: f64) -> Result<Vec<LibraryReviewSummary>> {
        self.with_conn(|conn| {
            let tx = conn.unchecked_transaction()?;
            let mut agg_stmt = tx.prepare(
                "SELECT f.study_set_id, \
                        COUNT(*) AS total, \
                        SUM(CASE WHEN f.due_at <= ?1 THEN 1 ELSE 0 END) AS due, \
                        SUM(CASE WHEN f.state = 0 THEN 1 ELSE 0 END) AS fresh, \
                        MIN(CASE WHEN f.due_at > ?1 THEN f.due_at END) AS next_due_at \
                 FROM flashcards f \
                 LEFT JOIN study_sets s ON f.study_set_id = s.id \
                 WHERE COALESCE(s.is_trashed, 0) = 0 \
                 GROUP BY f.study_set_id \
                 ORDER BY f.study_set_id ASC",
            )?;
            let mut summaries: Vec<LibraryReviewSummary> = agg_stmt
                .query_map([now_ms], |row| {
                    Ok(LibraryReviewSummary {
                        study_set_id: row.get::<_, String>(0)?,
                        total: row.get::<_, i64>(1)? as usize,
                        due: row.get::<_, i64>(2)? as usize,
                        fresh: row.get::<_, i64>(3)? as usize,
                        next_due_at: row.get::<_, Option<f64>>(4)?,
                        preview: Vec::with_capacity(3),
                    })
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            drop(agg_stmt);

            if !summaries.is_empty() {
                let mut prev_stmt = tx.prepare(
                    "SELECT payload_json FROM flashcards \
                     WHERE study_set_id = ?1 \
                     ORDER BY due_at ASC \
                     LIMIT 3",
                )?;
                for summary in &mut summaries {
                    let payloads = prev_stmt
                        .query_map([&summary.study_set_id], |row| row.get::<_, String>(0))?
                        .collect::<rusqlite::Result<Vec<_>>>()?;
                    for payload_json in payloads {
                        let card: Flashcard = serde_json::from_str(&payload_json)?;
                        summary.preview.push(card);
                    }
                }
                drop(prev_stmt);
            }
            tx.commit()?;
            Ok(summaries)
        })
    }

    /// Reset the selected scheduling records together. Review history is retained as in Swift;
    /// snapshots taken before this reset may no longer be replayed by the review undo command.
    pub fn reset_review_progress(&self, study_id:Option<&str>, deck:Option<&str>, card_id:Option<&str>)->Result<usize> {
        let study_id=study_id.filter(|s|!s.is_empty());
        let card_id=card_id.filter(|s|!s.is_empty());
        ensure!(study_id.is_some() || card_id.is_some(),"reset-deck requires a study set or card");
        self.with_transaction(|conn| {
            let mut stmt=conn.prepare("SELECT payload_json FROM flashcards WHERE
                (?1 IS NULL OR study_set_id=?1) AND (
                    (?2 IS NOT NULL AND id=?2) OR (?2 IS NULL AND (?3 IS NULL OR deck_name=?3)))")?;
            let records=stmt.query_map(params![study_id,card_id,deck],|row|row.get::<_,String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            drop(stmt);
            ensure!(card_id.is_none() || !records.is_empty(),"flashcard does not exist in the specified study set");
            let now=crate::models::now_millis();
            for raw in &records {
                let mut card:Flashcard=serde_json::from_str(raw)?;
                card.state=FlashcardState::New;
                card.stability=0.;
                card.difficulty=5.;
                card.elapsed_days=0.;
                card.scheduled_days=0.;
                card.sm2_ease_factor=2.5;
                card.sm2_interval=0.;
                card.reps=0;
                card.lapses=0;
                card.due_at=now;
                card.last_reviewed_at=None;
                write_card(conn,&card)?;
                conn.execute("DELETE FROM review_undo WHERE card_id=?1",[&card.id])?;
            }
            Ok(records.len())
        })
    }
}

impl AexusDatabase {
    /// Remove the reviewed deck snapshot atomically while preserving its source notes and review log.
    pub fn delete_review_deck(&self, study_id: &str, deck: &str, expected_ids: &[String]) -> Result<usize> {
        ensure!(!study_id.is_empty(), "A study set is required");
        self.with_transaction(|conn| {
            let mut statement = conn.prepare(
                "SELECT id FROM flashcards WHERE study_set_id=?1 AND deck_name=?2 ORDER BY id",
            )?;
            let ids = statement.query_map(params![study_id, deck], |row| row.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            drop(statement);
            let mut expected = expected_ids.to_vec();
            expected.sort();
            ensure!(ids == expected, "The deck changed; refresh its cards before deleting");
            for id in &ids {
                super::review_card_edit::remove_card(conn, id)?;
            }
            Ok(ids.len())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{Excerpt, StudySet};
    use aexus_review::ReviewRating;
    use serde_json::json;

    #[test]
    fn deck_reset_and_delete_are_scoped_and_keep_source_notes_and_history() -> Result<()> {
        let db = AexusDatabase::open_in_memory()?;
        let first = StudySet::new("first", vec![]);
        let second = StudySet::new("second", vec![]);
        db.upsert_study_set(&first)?;
        db.upsert_study_set(&second)?;
        let excerpt: Excerpt = serde_json::from_value(json!({
            "id":"origin","studySetID":first.id,"documentID":"doc","pageIndex":0,
            "text":"source stays","colorIndex":2,"createdAt":1,"updatedAt":2
        }))?;
        db.upsert_excerpt(&excerpt)?;
        let mut selected = Flashcard::new(&first.id, "", "selected", "question", "answer");
        selected.source_excerpt_id = Some(excerpt.id.clone());
        let sibling = Flashcard::new(&first.id, "other", "sibling", "q", "a");
        let outside = Flashcard::new(&second.id, "", "outside", "q", "a");
        for card in [&selected, &sibling, &outside] {
            db.upsert_flashcard(card)?;
            db.rate_flashcard(&card.id, ReviewRating::Good, 100)?;
        }
        let logs = db.list_review_logs(None)?;
        assert_eq!(db.reset_review_progress(Some(&first.id), Some(""), None)?, 1);
        assert_eq!(db.get_flashcard(&selected.id)?.unwrap().reps, 0);
        assert_eq!(db.get_flashcard(&sibling.id)?.unwrap().reps, 1);
        assert_eq!(db.get_flashcard(&outside.id)?.unwrap().reps, 1);
        assert!(db.delete_review_deck(&first.id, "", &[]).is_err());
        assert_eq!(db.delete_review_deck(&first.id, "", &[selected.id.clone()])?, 1);
        assert!(db.get_flashcard(&selected.id)?.is_none());
        assert!(db.get_flashcard(&sibling.id)?.is_some());
        assert!(db.get_flashcard(&outside.id)?.is_some());
        assert_eq!(db.get_excerpt(&excerpt.id)?.unwrap().text, "source stays");
        assert_eq!(db.list_review_logs(None)?, logs);
        Ok(())
    }

    #[test]
    fn deck_deletion_rolls_back_if_a_later_card_cannot_be_deleted() -> Result<()> {
        let db = AexusDatabase::open_in_memory()?;
        let study = StudySet::new("atomic", vec![]);
        db.upsert_study_set(&study)?;
        let mut first = Flashcard::new(&study.id, "deck", "first", "q", "a");
        let mut second = Flashcard::new(&study.id, "deck", "second", "q", "a");
        first.id = "deck-first".into();
        second.id = "deck-second".into();
        db.upsert_flashcard(&first)?;
        db.upsert_flashcard(&second)?;
        db.with_conn(|conn| {
            conn.execute_batch("CREATE TRIGGER reject_second BEFORE DELETE ON flashcards
                WHEN OLD.id='deck-second' BEGIN SELECT RAISE(ABORT, 'disk write rejected'); END;")?;
            Ok(())
        })?;
        assert!(db.delete_review_deck(&study.id, "deck", &[first.id.clone(), second.id.clone()]).is_err());
        assert!(db.get_flashcard(&first.id)?.is_some());
        assert!(db.get_flashcard(&second.id)?.is_some());
        db.with_conn(|conn| {
            let count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM aexus_fts WHERE entity_kind='flashcard' AND entity_id IN ('deck-first','deck-second')",
                [], |row| row.get(0),
            )?;
            assert_eq!(count, 2);
            Ok(())
        })?;
        Ok(())
    }
}
