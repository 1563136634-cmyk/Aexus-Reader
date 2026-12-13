use super::{db_work, map_err, CmdResult};
use crate::AppState;
use aexus_core::db::StudyExcerptCatalog;
use aexus_core::excerpt::{CreateExcerptInput, CreateExcerptOutput};
use aexus_core::models::{Excerpt, PageAnnotation, PdfExtendedNote};
use tauri::State;

#[tauri::command]
pub async fn list_excerpts(
    state: State<'_, AppState>,
    study_set_id: Option<String>,
    document_id: Option<String>,
) -> CmdResult<Vec<Excerpt>> {
    db_work(state, move |db| {
        db
            .list_excerpts(study_set_id.as_deref(), document_id.as_deref())
            .map_err(map_err)
    }).await
}

#[tauri::command]
pub async fn study_excerpt_catalog(
    state: State<'_, AppState>,
    study_set_id: String,
) -> CmdResult<StudyExcerptCatalog> {
    db_work(state, move |db| db.study_excerpt_catalog(&study_set_id).map_err(map_err)).await
}

#[tauri::command]
pub async fn create_excerpt(
    state: State<'_, AppState>,
    input: CreateExcerptInput,
) -> CmdResult<CreateExcerptOutput> {
    db_work(state, move |db| {
        aexus_core::excerpt::create_excerpt(db, input).map_err(map_err)
    })
    .await
}

#[tauri::command]
pub async fn attach_excerpt_to_map(
    state: State<'_, AppState>, id: String, expected_updated_at: f64,
    sheet_index: usize, parent_topic_id: Option<String>,
) -> CmdResult<Excerpt> {
    db_work(state, move |db| db.attach_existing_excerpt(
        &id, expected_updated_at, sheet_index, parent_topic_id.as_deref(),
    ).map_err(map_err)).await
}

#[tauri::command]
pub async fn merge_excerpt_into_topic(
    state: State<'_, AppState>,
    excerpt_id: String,
    expected_updated_at: f64,
    target_topic_id: String,
    expected_workbook_revision: i64,
) -> CmdResult<Excerpt> {
    db_work(state, move |db| {
        db.merge_excerpt_into_topic(
            &excerpt_id,
            expected_updated_at,
            &target_topic_id,
            expected_workbook_revision,
        )
        .map_err(map_err)
    })
    .await
}

#[tauri::command]
pub async fn update_excerpt(state: State<'_, AppState>, excerpt: Excerpt, expected: Option<Excerpt>) -> CmdResult<Excerpt> {
    db_work(state, move |db| {
        db.save_excerpt_changes(&excerpt,expected.as_ref()).map_err(map_err)
    }).await
}

#[tauri::command]
pub async fn delete_excerpt(state: State<'_, AppState>, id: String) -> CmdResult<()> {
    db_work(state, move |db| {
        db.delete_excerpt(&id).map_err(map_err)
    }).await
}

#[tauri::command]
pub async fn list_annotations(
    state: State<'_, AppState>,
    study_set_id: String,
    document_id: String,
    page_index: Option<i32>,
) -> CmdResult<Vec<PageAnnotation>> {
    db_work(state, move |db| {
        db
            .list_annotations(&study_set_id, &document_id, page_index)
            .map_err(map_err)
    }).await
}

#[tauri::command]
pub async fn save_annotation(
    state: State<'_, AppState>,
    annotation: PageAnnotation,
) -> CmdResult<PageAnnotation> {
    db_work(state, move |db| {
        db.upsert_annotation(&annotation).map_err(map_err)?;
        Ok(annotation)
    }).await
}

#[tauri::command]
pub async fn delete_annotation(state: State<'_, AppState>, id: String) -> CmdResult<()> {
    db_work(state, move |db| {
        db.delete_annotation(&id).map_err(map_err)
    }).await
}

#[tauri::command]
pub async fn apply_annotation_history_step(
    state: State<'_, AppState>,
    id: String,
    expected: Option<PageAnnotation>,
    desired: Option<PageAnnotation>,
) -> CmdResult<Option<PageAnnotation>> {
    db_work(state, move |db| {
        db.apply_annotation_history_step(&id, expected.as_ref(), desired.as_ref())
            .map_err(map_err)
    })
    .await
}

#[tauri::command]
pub async fn list_extended_notes(
    state: State<'_, AppState>,
    study_set_id: String,
    document_id: String,
) -> CmdResult<Vec<PdfExtendedNote>> {
    db_work(state, move |db| {
        db
            .list_extended_notes(&study_set_id, &document_id)
            .map_err(map_err)
    }).await
}

#[tauri::command]
pub async fn save_extended_note(
    state: State<'_, AppState>,
    note: PdfExtendedNote,
) -> CmdResult<PdfExtendedNote> {
    db_work(state, move |db| {
        db.save_extended_note_checked(note).map_err(map_err)
    }).await
}

#[tauri::command]
pub async fn delete_extended_note(state: State<'_, AppState>, id: String, expected_revision: Option<i32>) -> CmdResult<()> {
    db_work(state, move |db| {
        db.delete_extended_note_if_revision(&id, expected_revision).map_err(map_err)
    }).await
}
