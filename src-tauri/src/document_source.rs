use crate::presentation::{trusted_main, HostWindowMode};
use crate::AppState;
use std::path::PathBuf;
use tauri::{Runtime, State, WebviewWindow};

#[cfg(target_os = "macos")]
#[path = "document_source/macos.rs"]
mod platform;
#[cfg(target_os = "windows")]
#[path = "document_source/windows.rs"]
mod platform;

fn ensure_workspace<R: Runtime>(
    window: &WebviewWindow<R>,
    mode: &HostWindowMode,
) -> Result<(), String> {
    if !trusted_main(window) || mode.mind_workbook_path.is_some() {
        return Err("仅可信主工作区可显示文档源文件".into());
    }
    if mode.hidden || mode.headless {
        return Err("静默会话不可打开文件管理器".into());
    }
    if !window.is_visible().map_err(|error| format!("无法检查文档所属窗口：{error}"))? {
        return Err("文档所属窗口已隐藏或关闭".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn reveal_library_database<R: Runtime>(
    window: WebviewWindow<R>,
    state: State<'_, AppState>,
    mode: State<'_, HostWindowMode>,
) -> Result<(), String> {
    ensure_workspace(&window, &mode)?;
    platform::reveal(window, mode.inner().clone(), state.db.db_path.clone()).await
}

#[tauri::command]
pub async fn reveal_document_source<R: Runtime>(
    window: WebviewWindow<R>,
    state: State<'_, AppState>,
    mode: State<'_, HostWindowMode>,
    document_id: String,
) -> Result<(), String> {
    ensure_workspace(&window, &mode)?;
    let path = crate::commands::db_work(state, move |db| {
        let document = db
            .get_document(&document_id)
            .map_err(crate::commands::map_err)?
            .ok_or_else(|| "文档已不存在".to_owned())?;
        let resolve_existing = |candidate: &str| -> Option<PathBuf> {
            let trimmed = candidate.trim();
            if trimmed.is_empty() || trimmed.contains('\0') {
                return None;
            }
            let path = PathBuf::from(trimmed);
            if !path.is_absolute() {
                return None;
            }
            std::fs::metadata(&path)
                .ok()
                .filter(|meta| meta.is_file() || (cfg!(target_os = "macos") && meta.is_dir()))
                .map(|_| path)
        };
        let path = document
            .original_file_path
            .as_deref()
            .and_then(resolve_existing)
            .or_else(|| resolve_existing(&document.file_path))
            .ok_or_else(|| "无法访问文档源文件，文件可能已被移动或删除".to_owned())?;
        Ok(path)
    })
    .await?;
    // Platform dispatch rechecks this originating window immediately before revealing.
    platform::reveal(window, mode.inner().clone(), path).await
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
mod platform {
    use super::*;

    pub(super) async fn reveal<R: Runtime>(
        _window: WebviewWindow<R>,
        _mode: HostWindowMode,
        _path: PathBuf,
    ) -> Result<(), String> {
        Err("当前平台不支持在文件管理器中显示文档源文件".into())
    }
}
