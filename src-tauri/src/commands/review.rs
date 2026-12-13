use super::{db_work, map_err, CmdResult};
use crate::AppState;
use aexus_core::models::now_millis;
use aexus_review::{
    compute_review_stats, Flashcard, ReviewRating, ReviewSchedulePreview, ReviewStats,
};
use tauri::State;

const DEFAULT_REVIEW_DURATION_MS: i32 = 1_500;

#[tauri::command]
pub async fn patch_flashcard_text(
    state: State<'_, AppState>, card_id: String, expected: serde_json::Map<String,serde_json::Value>,
    changes: serde_json::Map<String,serde_json::Value>,
) -> CmdResult<Flashcard> {
    db_work(state, move |db| db.patch_flashcard_text(&card_id, &expected, &changes).map_err(map_err)).await
}

#[tauri::command]
pub async fn apply_review_batch(
    state: State<'_, AppState>, batch: aexus_core::db::ReviewBatch,
) -> CmdResult<()> {
    db_work(state, move |db| db.apply_review_batch(&batch).map_err(map_err)).await
}

#[tauri::command]
pub async fn delete_review_card(
    state: State<'_, AppState>, card_id: String, expected: serde_json::Map<String,serde_json::Value>,
) -> CmdResult<()> {
    db_work(state, move |db| db.delete_review_card(&card_id, &expected).map_err(map_err)).await
}

#[tauri::command]
pub async fn set_flashcard_due_date(
    state: State<'_, AppState>, card_id: String, due_date: i64,
) -> CmdResult<Flashcard> {
    db_work(state, move |db| db.set_flashcard_due_date(&card_id, due_date).map_err(map_err)).await
}

#[tauri::command]
pub async fn schedule_review_deck_due_today(state: State<'_, AppState>, study_set_id: String, deck_name: String) -> CmdResult<usize> {
    db_work(state, move |db| db.schedule_review_deck_due_today(&study_set_id, &deck_name).map_err(map_err)).await
}

#[tauri::command]
pub async fn list_library_review_summaries(
    state: State<'_, AppState>,
    now_ms: Option<f64>,
) -> CmdResult<Vec<aexus_core::db::LibraryReviewSummary>> {
    let now = now_ms.filter(|v| v.is_finite()).unwrap_or_else(now_millis);
    db_work(state, move |db| db.list_library_review_summaries(now).map_err(map_err)).await
}

#[tauri::command]
pub async fn reset_review_deck(state: State<'_, AppState>, study_set_id: String, deck_name: String) -> CmdResult<usize> {
    db_work(state, move |db| db.reset_review_progress(Some(&study_set_id), Some(&deck_name), None).map_err(map_err)).await
}

#[tauri::command]
pub async fn delete_review_deck(
    state: State<'_, AppState>, study_set_id: String, deck_name: String, expected_ids: Vec<String>,
) -> CmdResult<usize> {
    db_work(state, move |db| db.delete_review_deck(&study_set_id, &deck_name, &expected_ids).map_err(map_err)).await
}

#[tauri::command]
pub async fn list_flashcards(
    state: State<'_, AppState>,
    study_set_id: Option<String>,
    due_only: Option<bool>,
) -> CmdResult<Vec<Flashcard>> {
    db_work(state, move |db| {
        let due_at = if due_only.unwrap_or(false) {
            Some(now_millis())
        } else {
            None
        };
        db
            .list_flashcards(study_set_id.as_deref(), due_at)
            .map_err(map_err)
    }).await
}

#[tauri::command]
pub async fn sync_study_flashcards(state: State<'_, AppState>, study_set_id: String) -> CmdResult<usize> {
    db_work(state, move |db| {
        db
            .sync_flashcards_from_study(&study_set_id)
            .map_err(map_err)
    }).await
}

#[tauri::command]
pub async fn preview_flashcard_ratings(
    state: State<'_, AppState>,
    card_id: String,
) -> CmdResult<Vec<ReviewSchedulePreview>> {
    db_work(state, move |db| db.preview_flashcard_ratings(&card_id).map_err(map_err)).await
}

#[tauri::command]
pub async fn rate_flashcard(
    state: State<'_, AppState>,
    card_id: String,
    rating: i32,
    duration_ms: Option<i32>,
) -> CmdResult<ReviewSchedulePreview> {
    db_work(state, move |db| {
        let r = ReviewRating::from_i32(rating).ok_or_else(|| "rating must be 1..4".to_string())?;
        db
            .rate_flashcard(&card_id, r, duration_ms.unwrap_or(DEFAULT_REVIEW_DURATION_MS))
            .map_err(map_err)
    }).await
}

#[tauri::command]
pub async fn undo_flashcard_rating(state: State<'_, AppState>, review_log_id: String) -> CmdResult<Flashcard> {
    db_work(state, move |db| {
        db.undo_flashcard_rating(&review_log_id).map_err(map_err)
    }).await
}

#[tauri::command]
pub async fn update_flashcard(state: State<'_, AppState>, card: Flashcard) -> CmdResult<Flashcard> {
    db_work(state, move |db| {
        db.upsert_flashcard(&card).map_err(map_err)?;
        Ok(card)
    }).await
}

#[tauri::command]
pub async fn list_review_logs(
    state: State<'_, AppState>,
    study_set_id: Option<String>,
    since_ms: Option<f64>,
) -> CmdResult<Vec<aexus_review::ReviewLog>> {
    let since = since_ms.filter(|v| v.is_finite());
    db_work(state, move |db| {
        db.list_review_logs_since(study_set_id.as_deref(), since).map_err(map_err)
    }).await
}

#[tauri::command]
pub async fn acknowledge_review_ui<R: tauri::Runtime>(
    window: tauri::WebviewWindow<R>, state: State<'_, AppState>, expected_command: String, applied_state: serde_json::Value,
) -> CmdResult<bool> {
    if !crate::presentation::trusted_main(&window) { return Ok(false); }
    db_work(state, move |db| db.acknowledge_review_ui(&expected_command, &applied_state).map_err(map_err)).await
}

#[tauri::command]
pub async fn get_review_stats(
    state: State<'_, AppState>,
    study_set_id: Option<String>,
) -> CmdResult<ReviewStats> {
    db_work(state, move |db| {
        let (cards, logs) = db.review_stats_snapshot(study_set_id.as_deref()).map_err(map_err)?;
        Ok(compute_review_stats(&cards, &logs, now_millis()))
    }).await
}
