use super::{db_work, map_err, CmdResult};
use crate::AppState;
use aexus_core::preferences::PreferenceCatalog;
use std::collections::HashMap;
use tauri::{Manager, State};

#[tauri::command]
pub async fn get_setting(state: State<'_, AppState>, key: String) -> CmdResult<Option<String>> {
    db_work(state, move |db| {
        PreferenceCatalog::get(db, &key).map_err(map_err)
    }).await
}

#[tauri::command]
pub async fn set_setting<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: State<'_, AppState>,
    key: String,
    value: String,
) -> CmdResult<String> {
    let validated = PreferenceCatalog::validate(&key, &value).map_err(map_err)?;
    let preference_key = key.trim();
    let changes_language = preference_key.eq_ignore_ascii_case("language")
        || PreferenceCatalog::storage_key("language")
            .is_some_and(|alias| preference_key.eq_ignore_ascii_case(alias));
    let changes_theme = preference_key.eq_ignore_ascii_case("theme")
        || PreferenceCatalog::storage_key("theme")
            .is_some_and(|alias| preference_key.eq_ignore_ascii_case(alias));
    let rebuild = changes_language && !app.try_state::<crate::presentation::HostWindowMode>()
        .is_some_and(|mode| mode.headless);
    let app_for_theme = app.clone();
    let result = db_work(state, move |db| {
        if !rebuild {
            return PreferenceCatalog::set(db, &key, &validated).map_err(map_err);
        }
        // Never hold a DB transaction while waiting for a platform menu.
        let previous = PreferenceCatalog::get(db, "language").map_err(map_err)?
            .unwrap_or_else(|| "zh-CN".into());
        let saved = crate::install_native_menu(&app, &validated).map_err(map_err)
            .and_then(|()| PreferenceCatalog::set(db, &key, &validated).map_err(map_err));
        if let Err(reason) = &saved {
            if let Err(restore) = crate::install_native_menu(&app, &previous) {
                return Err(format!("{reason} (menu restore failed: {restore})"));
            }
        }
        saved
    }).await;
    if changes_theme {
        if let Ok(saved_theme) = &result {
            if let (Some(preset), Some(window)) = (
                aexus_core::ThemePreset::from_str_loose(saved_theme),
                app_for_theme.get_webview_window("main"),
            ) {
                crate::apply_window_theme(&window, preset);
            }
        }
    }
    result
}

#[tauri::command]
pub async fn list_settings(state: State<'_, AppState>) -> CmdResult<HashMap<String, String>> {
    db_work(state, move |db| {
        PreferenceCatalog::values(db).map_err(map_err)
    }).await
}
