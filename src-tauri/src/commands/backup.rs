use super::{db_work, map_err, AppState, CmdResult};
use crate::presentation::{trusted_main, HostWindowMode};
use aexus_core::backup::{
    self, ActiveRestoreMode, ActiveRestorePreview, ActiveRestoreReport, BackupRun,
};
use std::{
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::{Runtime, State, WebviewWindow};

/// The completion panel can open only the library produced by its last restore.
#[derive(Default)]
pub(crate) struct RestoredLibrary(Mutex<Option<PathBuf>>);

impl RestoredLibrary {
    pub(crate) fn remember(&self, database: &Path) {
        *self.0.lock().unwrap_or_else(|e| e.into_inner()) =
            aexus_core::portable_path::canonicalize_portable(database).ok();
    }

    fn check(&self, database: &Path) -> CmdResult<()> {
        let resolved = aexus_core::portable_path::canonicalize_portable(database).map_err(map_err)?;
        if self.0.lock().unwrap_or_else(|e| e.into_inner()).as_ref() != Some(&resolved)
            || !resolved.is_file()
        {
            return Err("恢复目标已改变，请重新检查文库".into());
        }
        Ok(())
    }
}

#[tauri::command]
pub async fn open_restored_library<R: Runtime>(
    window: WebviewWindow<R>,
    mode: State<'_, HostWindowMode>,
    restored: State<'_, RestoredLibrary>,
    database: PathBuf,
) -> CmdResult<()> {
    if !trusted_main(&window)
        || mode.hidden
        || mode.headless
        || mode.mind_workbook_path.is_some()
        || !window.is_visible().map_err(map_err)?
    {
        return Err("请从当前文库窗口打开恢复的文库".into());
    }
    restored.check(&database)?;
    let environment = backup::library_session_environment(&database).map_err(map_err)?;
    let mut child = std::process::Command::new(std::env::current_exe().map_err(map_err)?)
        .envs(environment)
        .env_remove("AEXUS_READER_DEMO")
        .spawn()
        .map_err(map_err)?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

#[tauri::command]
pub async fn local_backup_schedule<R: Runtime>(
    window: WebviewWindow<R>,
    state: State<'_, AppState>,
    run: bool,
) -> CmdResult<BackupRun> {
    if !trusted_main(&window) {
        return Err("需要本地工作区".into());
    }
    db_work(state, move |db| {
        if run {
            backup::run_due_backup(db, true)
        } else {
            backup::backup_schedule_status(db)
        }
        .map_err(map_err)
    })
    .await
}

#[tauri::command]
pub async fn preview_active_restore<R: Runtime>(
    window: WebviewWindow<R>,
    state: State<'_, AppState>,
    bundle_path: PathBuf,
    action: ActiveRestoreMode,
) -> CmdResult<ActiveRestorePreview> {
    if !trusted_main(&window) {
        return Err("需要本地工作区".into());
    }
    db_work(state, move |db| {
        backup::preview_active_restore(db, &bundle_path, action).map_err(map_err)
    })
    .await
}

#[tauri::command]
pub async fn apply_active_restore<R: Runtime>(
    window: WebviewWindow<R>,
    mode: State<'_, HostWindowMode>,
    state: State<'_, AppState>,
    restored: State<'_, RestoredLibrary>,
    bundle_path: PathBuf,
    preview: ActiveRestorePreview,
) -> CmdResult<ActiveRestoreReport> {
    if !trusted_main(&window)
        || mode.hidden
        || mode.mind_workbook_path.is_some()
        || !window.is_visible().map_err(map_err)?
    {
        return Err("请在当前文库窗口中确认恢复".into());
    }
    let report = db_work(state, move |db| {
        backup::apply_active_restore(
            db,
            &bundle_path,
            preview.mode,
            Some(&preview.current_digest),
            Some(&preview.package_digest),
        )
        .map_err(map_err)
    })
    .await?;
    if report.mode == ActiveRestoreMode::Replace {
        restored.remember(&report.previous_database_path);
    }
    Ok(report)
}

#[test]
fn restore_target_belongs_to_the_latest_receipt() {
    let targets = RestoredLibrary::default();
    let first = tempfile::NamedTempFile::new().unwrap();
    let next = tempfile::NamedTempFile::new().unwrap();
    assert!(targets.check(first.path()).is_err());
    targets.remember(first.path());
    assert!(targets.check(first.path()).is_ok());
    targets.remember(next.path());
    assert!(targets.check(first.path()).is_err());
    assert!(targets.check(next.path()).is_ok());
}
