use super::{blocking, db_work, map_err, AppState, CmdResult};
use tauri::State;
use aexus_core::backup::{
    export_manual_backup, inspect_library_backup, inspect_backup_history, load_backup_schedule,
    restore_backup_to_directory, BackupManifest,
    BackupScheduleConfig, LibraryBackupMode,
};
use aexus_core::exporters::{
    export_study_markdown, export_study_opkg, export_study_opml, export_study_svg,
    import_legacy_marginnotes_sqlite, import_study_package, import_xmind_as_study,
};
use aexus_core::versions::{
    compact_versions as core_compact_versions, delete_version as core_delete_version,
    list_versions as core_list_versions, preview_version_restore,
    current_version_digest, restore_version_if_current, save_document_version, save_study_version, version_storage_stats,
    VersionPreviewDiff, VersionStorageStats,
};
use aexus_core::models::{NotebookVersionInfo, StudySet};
use aexus_mind::write_xmind_file;
use serde::Serialize;
use aexus_core::AexusDatabase;
use std::path::{Path, PathBuf};

#[tauri::command]
pub async fn list_versions(
    state: State<'_, AppState>,
    owner_id: Option<String>,
) -> CmdResult<Vec<NotebookVersionInfo>> {
    db_work(state, move |db| core_list_versions(db, owner_id.as_deref()).map_err(map_err)).await
}

#[tauri::command]
pub async fn version_digest(
    state: State<'_, AppState>, kind: String, id: String,
) -> CmdResult<String> {
    db_work(state, move |db| current_version_digest(db, &kind, &id).map_err(map_err)).await
}

#[tauri::command]
pub async fn save_version(
    state: State<'_, AppState>,
    study_set_id: Option<String>,
    document_id: Option<String>,
    reason: Option<String>,
    note: String,
) -> CmdResult<NotebookVersionInfo> {
    db_work(state, move |db| {
        let reason = reason.as_deref().unwrap_or("manual");
        match (document_id, study_set_id) {
            (Some(id), None) => save_document_version(db, &id, reason, &note),
            (None, Some(id)) => save_study_version(db, &id, reason, &note),
            _ => return Err("请指定一个文档或学习集".into()),
        }.map_err(map_err)
    }).await
}

#[tauri::command]
pub async fn preview_version(
    state: State<'_, AppState>,
    version_id: String,
) -> CmdResult<VersionPreviewDiff> {
    db_work(state, move |db| preview_version_restore(db, &version_id).map_err(map_err)).await
}

#[tauri::command]
pub async fn restore_version(
    state: State<'_, AppState>,
    version_id: String,
    current_digest: Option<String>,
) -> CmdResult<NotebookVersionInfo> {
    db_work(state, move |db| restore_version_if_current(db, &version_id, current_digest.as_deref()).map_err(map_err)).await
}

#[tauri::command]
pub async fn delete_version(state: State<'_, AppState>, version_id: String) -> CmdResult<()> {
    db_work(state, move |db| core_delete_version(db, &version_id).map_err(map_err)).await
}

#[tauri::command]
pub async fn get_version_storage(state: State<'_, AppState>) -> CmdResult<VersionStorageStats> {
    db_work(state, move |db| version_storage_stats(db).map_err(map_err)).await
}

#[tauri::command]
pub async fn compact_versions(state: State<'_, AppState>) -> CmdResult<VersionStorageStats> {
    db_work(state, move |db| core_compact_versions(db).map_err(map_err)).await
}

#[tauri::command]
pub async fn export_backup(
    state: State<'_, AppState>,
    mode: LibraryBackupMode,
    out_path: String,
) -> CmdResult<BackupManifest> {
    db_work(state, move |db| {
        export_manual_backup(db, mode, Path::new(&out_path)).map_err(map_err)
    }).await
}

#[tauri::command]
pub async fn inspect_backup(bundle_path: String) -> CmdResult<BackupManifest> {
    blocking(move || inspect_library_backup(&PathBuf::from(bundle_path)).map_err(map_err)).await
}

#[tauri::command]
pub async fn restore_backup(bundle_path: String, target_dir: String) -> CmdResult<String> {
    blocking(move || {
        let p = restore_backup_to_directory(&PathBuf::from(bundle_path), &PathBuf::from(target_dir))
            .map_err(map_err)?;
        Ok(p.to_string_lossy().to_string())
    }).await
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupHistorySummary {
    pub format_version: u32,
    pub snapshot_id: String,
    pub mode: aexus_core::backup::LibraryBackupMode,
    pub created_at: String,
    pub created_at_microseconds: i64,
    pub counts: std::collections::HashMap<String, usize>,
    pub total_bytes: u64,
    pub file_count: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupHistoryItem {
    pub path: String,
    pub manifest: Option<BackupHistorySummary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[tauri::command]
pub async fn list_backups(state: State<'_, AppState>) -> CmdResult<Vec<BackupHistoryItem>> {
    db_work(state, move |db| {
        let cfg = load_backup_schedule(db).map_err(map_err)?;
        let items = inspect_backup_history(Path::new(&cfg.folder)).map_err(map_err)?;
        Ok(items
            .into_iter()
            .map(|(p, m)| {
                let error = m.as_ref().err().map(map_err);
                let manifest = m.ok().map(|manifest| BackupHistorySummary {
                    format_version: manifest.format_version,
                    snapshot_id: manifest.snapshot_id,
                    mode: manifest.mode,
                    created_at: manifest.created_at,
                    created_at_microseconds: manifest.created_at_microseconds,
                    counts: manifest.counts,
                    total_bytes: manifest.entries.iter().map(|e| e.size).sum(),
                    file_count: manifest.entries.iter().filter(|e| e.kind != "directory").count(),
                });
                BackupHistoryItem {
                    path: p.to_string_lossy().to_string(),
                    error,
                    manifest,
                }
            })
            .collect())
    }).await
}

#[tauri::command]
pub async fn get_backup_schedule(state: State<'_, AppState>) -> CmdResult<BackupScheduleConfig> {
    db_work(state, move |db| load_backup_schedule(db).map_err(map_err)).await
}

#[tauri::command]
pub async fn save_backup_schedule(
    state: State<'_, AppState>,
    config: BackupScheduleConfig,
) -> CmdResult<BackupScheduleConfig> {
    db_work(state, move |db| {
        aexus_core::backup::save_backup_schedule(db, &config).map_err(map_err)?;
        load_backup_schedule(db).map_err(map_err)
    }).await
}

#[tauri::command]
pub async fn export_study_file(
    state: State<'_, AppState>,
    study_set_id: String,
    format: String,
    out_path: String,
    dark_mode: Option<bool>,
) -> CmdResult<String> {
    db_work(state, move |db| {
        let out = PathBuf::from(&out_path);
        match format.to_ascii_lowercase().as_str() {
            "md" | "markdown" => export_study_markdown(db, &study_set_id, &out).map_err(map_err)?,
            "opml" => export_study_opml(db, &study_set_id, &out).map_err(map_err)?,
            "svg" => export_study_svg(db, &study_set_id, &out, dark_mode.unwrap_or(false))
                .map_err(map_err)?,
            "xmind" => {
                let target = aexus_core::exporters::checked_export_path(
                    db,
                    &out,
                    aexus_core::exporters::ExportTarget::External,
                )
                .map_err(map_err)?;
                let (_, wb) = db
                    .get_study_workbook(&study_set_id)
                    .map_err(map_err)?
                    .ok_or_else(|| "workbook not found".to_string())?;
                write_xmind_file(&wb, &target).map_err(map_err)?;
            }
            "apkg" | "anki" => {
                aexus_core::exporters::export_study_apkg(db,&study_set_id,&out).map_err(map_err)?;
            }
            "opkg" => export_study_opkg(db, &study_set_id, &out).map_err(map_err)?,
            other => return Err(format!("unsupported export format: {other}")),
        }
        Ok(out_path)
    }).await
}

#[tauri::command]
pub async fn export_document_pdf(state: State<'_, AppState>, document_id: Option<String>,
    study_set_id: Option<String>, output_path: String, options: Option<aexus_core::pdf_engine::PdfExportOptions>)
    -> CmdResult<aexus_core::pdf_engine::PdfExportSummary> {
    db_work(state, move |db| {
        aexus_core::pdf_engine::export_document_pdf(
            db, document_id.as_deref(), study_set_id.as_deref(), std::path::Path::new(&output_path),
            &options.unwrap_or_default(),
        ).map_err(map_err)
    }).await
}

#[tauri::command]
pub async fn export_notebook_file(state: State<'_,AppState>, study_set_id:Option<String>, document_id:Option<String>,
    include_documents:bool, include_history:bool, output_path:String) -> CmdResult<()> {
    db_work(state, move |db| {
        aexus_core::exporters::export_notebook_package(db,study_set_id.as_deref(),document_id.as_deref(),
            include_documents,include_history,std::path::Path::new(&output_path)).map_err(map_err)
    }).await
}

// The generic notebook importer also accepts document packages. The study-only
// command must retain the stricter core import path and its atomic rejection.
fn legacy_study(db: &AexusDatabase, path: &Path) -> Option<anyhow::Result<StudySet>> {
    let extension = path.extension()?.to_str()?;
    if extension.eq_ignore_ascii_case("xmind") {
        Some(import_xmind_as_study(db, path))
    } else if extension.eq_ignore_ascii_case("marginnotes") {
        Some(import_legacy_marginnotes_sqlite(db, path))
    } else {
        None
    }
}

#[tauri::command]
pub async fn import_notebook_file(
    state: State<'_, AppState>, path: String,
) -> CmdResult<aexus_core::exporters::ImportedNotebookPackage> {
    use aexus_core::exporters::{import_notebook_package, ImportedNotebookPackage};
    db_work(state, move |db| {
        let path = Path::new(&path);
        match legacy_study(db, path) {
            Some(result) => result.map(ImportedNotebookPackage::from),
            None => import_notebook_package(db, path),
        }.map_err(map_err)
    }).await
}

#[tauri::command]
pub async fn import_package_file(state: State<'_, AppState>, path: String) -> CmdResult<StudySet> {
    db_work(state, move |db| {
        let path = Path::new(&path);
        legacy_study(db, path).unwrap_or_else(|| import_study_package(db, path)).map_err(map_err)
    }).await
}
