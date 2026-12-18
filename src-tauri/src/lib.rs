mod commands;
mod workspace_actions;
mod research;
mod backup_timer;
mod headless;
mod speech;
mod pdf_selection;
mod document_source;
mod topic_file_link;
#[cfg(target_os = "windows")]
mod windows_sta;
mod reader_translation;
mod mindmap_clipboard;
mod fold_export;
mod system_accent;
#[cfg(target_os = "macos")]
mod window_chrome_layout;
mod presentation;
mod menu_context;
mod native_menu;
mod native_context_menu;
mod native_file_drag;
mod open_file;
mod updater;

use aexus_core::showcase::seed_demo_workspace_if_empty;
use aexus_core::AexusDatabase;
use std::sync::Arc;
pub(crate) use native_menu::install_native_menu;
use tauri::{Emitter, Manager};

pub struct AppState {
    pub db: Arc<AexusDatabase>,
}

pub fn register_commands<R: tauri::Runtime>(builder: tauri::Builder<R>) -> tauri::Builder<R> {
    register_routed_commands(builder, Default::default())
}

fn register_routed_commands<R: tauri::Runtime>(builder: tauri::Builder<R>, mode: presentation::HostWindowMode) -> tauri::Builder<R> {
    let hidden = mode.hidden;
    let handler: Box<dyn Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync> = Box::new(tauri::generate_handler![
            menu_context::set_menu_context,
            native_context_menu::popup_native_context_menu,
            native_file_drag::start_native_file_drag,
            open_file::take_pending_open_files,
            open_file::open_external_document,
            updater::get_app_version,
            updater::check_app_update,
            updater::install_app_update,
            system_accent::get_system_accent_color,
            research::research_web,
            research::research_dictionary,
            research::present_reader_definition,
            speech::detect_review_speech_language,
            research::motion::create_mind_motion_sample,
            research::motion::capture_workbook_transition_layer,
            research::lifecycle::sample_workbook_lifecycle,
            commands::library::get_bootstrap_state,
            commands::library::get_library_stats,
            commands::library::library_study_previews,
            commands::library::list_documents,
            document_source::reveal_document_source,
            document_source::reveal_library_database,
            topic_file_link::open_topic_file_link,
            topic_file_link::topic_file_url,
            commands::reader::import_document,
            commands::reader::create_drop_stage,
            commands::reader::append_drop_stage_chunk,
            commands::reader::cleanup_staged_drop,
            commands::reader::create_blank_notebook,
            commands::notebooks::create_attached_notebook,
            commands::notebooks::bind_attached_notebook,
            commands::notebooks::unbind_attached_notebook,
            commands::library::update_document,
            commands::reader::get_bookmark_note,
            commands::reader::set_bookmark_note,
            commands::library::delete_document,
            commands::library::empty_trash,
            commands::library::restore_trash,
            commands::library::list_folders,
            commands::library::create_folder,
            commands::library::rename_folder,
            commands::library::move_folder,
            presentation::get_host_window_mode,
            presentation::set_control_listener_ready,
            presentation::acknowledge_presentation,
            presentation::acknowledge_control,
            commands::review::patch_flashcard_text,
            commands::review::apply_review_batch,
            commands::review::delete_review_card,
            commands::review::set_flashcard_due_date,
            commands::review::schedule_review_deck_due_today,
            commands::review::list_library_review_summaries,
            commands::review::reset_review_deck,
            commands::review::delete_review_deck,
            commands::mindmap::encode_mindmap_file,
            commands::library::patch_document_progress,
            commands::review::undo_flashcard_rating,
            commands::mindmap::open_workbook_file,
            commands::mindmap::save_workbook_file,
            commands::library::delete_folder,
            commands::study::list_study_sets,
            commands::study::create_study_set,
            commands::study::create_study_set_configured,
            commands::study::apply_study_document_selection,
            commands::study::update_study_set,
            commands::study::delete_study_set,
            commands::study::append_study_topic_comment,
            commands::reader::render_pdf_page,
            commands::reader::render_pdf_page_bytes,
            commands::reader::get_pdf_page_text,
            commands::reader::get_pdf_pages_text_batch,
            commands::reader::get_epub_asset_bytes,
            commands::reader::get_pdf_text_spans,
            commands::reader::get_document_search_index,
            commands::reader::get_source_toc,
            commands::reader::get_effective_toc,
            commands::reader::insert_toc_item,
            commands::reader::reset_toc,
            commands::toc_edit::get_toc_edit_snapshot,
            commands::toc_edit::replace_toc_items,
            commands::toc_edit::release_toc_snapshot,
            commands::document_folds::get_fold_edit_snapshot,
            commands::document_folds::upsert_document_fold,
            commands::document_folds::remove_document_fold,
            fold_export::start_fold_export,
            fold_export::wait_fold_export,
            fold_export::cancel_fold_export,
            reader_translation::reader_translation_available,
            reader_translation::present_reader_translation,
            reader_translation::dismiss_reader_translation,
            pdf_selection::get_pdf_selection_lines,
            commands::reader::get_epub_content,
            commands::reader::get_markdown_content,
            commands::reader::index_ocr_page,
            commands::reader::run_ocr_on_region,
            commands::excerpts::list_excerpts,
            commands::excerpts::study_excerpt_catalog,
            commands::excerpts::create_excerpt,
            commands::excerpts::attach_excerpt_to_map,
            commands::excerpts::merge_excerpt_into_topic,
            commands::excerpts::update_excerpt,
            commands::excerpts::delete_excerpt,
            commands::excerpts::list_annotations,
            commands::excerpts::save_annotation,
            commands::excerpts::delete_annotation,
            commands::excerpts::apply_annotation_history_step,
            commands::excerpts::list_extended_notes,
            commands::excerpts::save_extended_note,
            commands::excerpts::delete_extended_note,
            commands::reader::create_virtual_pdf,
            commands::mindmap::resolve_card_owner,
            commands::mindmap::get_study_workbook,
            commands::mindmap::save_study_workbook,
            commands::mindmap::save_study_workbook_canonical,
            commands::study_history::open_study_history,
            commands::study_history::close_study_history,
            commands::study_history::save_study_workbook_recorded,
            commands::study_history::restore_study_history,
            commands::study_history::append_study_topic_comment_recorded,
            commands::mindmap::compute_mindmap_layout,
            commands::mindmap::get_skeleton_previews,
            commands::inspector_colors::inspector_automatic_colors,
            commands::mindmap::serialize_mindmap_code,
            commands::mindmap::parse_mindmap_code,
            commands::native_clipboard::encode_native_clipboard,
            commands::native_clipboard::decode_native_clipboard,
            commands::clipboard_graph::capture_clipboard_selection,
            commands::clipboard_graph::plan_clipboard_paste,
            commands::clipboard_graph::parse_clipboard_forest,
            mindmap_clipboard::write_mindmap_clipboard,
            mindmap_clipboard::read_mindmap_clipboard,
            commands::mindmap::get_live_code_templates,
            workspace_actions::import_quickstart_tutorial,
            workspace_actions::inspect_backup_with_digest,
            workspace_actions::restore_backup_if_package,
            workspace_actions::reorganize_document,
            workspace_actions::organizer::prepare_organizer_source,
            workspace_actions::organizer::close_organizer_source,
            workspace_actions::organizer::apply_organizer_batch,
            workspace_actions::set_study_graph_layout,
            workspace_actions::make_mindmap_showcase,
            workspace_actions::get_review_ui_state,
            workspace_actions::queue_snapshot_review_state,
            workspace_actions::list_mindmap_templates,
            workspace_actions::make_mindmap_template,
            workspace_actions::set_node_review_membership,
            workspace_actions::store_card_comment_image,
            workspace_actions::create_manual_review_card,
            workspace_actions::rename_review_deck,
            workspace_actions::generate_review_deck,
            workspace_actions::refresh_existing_review_questions,
            workspace_actions::export_review_package,
            workspace_actions::export_open_package,
            workspace_actions::export_study_outline_configured,
            workspace_actions::create_workbook_file,
            workspace_actions::create_workbook_replay_json,
            workspace_actions::create_outline_json,
            workspace_actions::create_workbook_archive,
            commands::review::list_flashcards,
            commands::review::sync_study_flashcards,
            commands::review::preview_flashcard_ratings,
            commands::review::rate_flashcard,
            commands::review::update_flashcard,
            commands::review::get_review_stats,
            commands::library::list_library_categories,
            commands::library::create_library_category,
            commands::library::apply_library_category_assignments,
            commands::review::list_review_logs,
            commands::review::acknowledge_review_ui,
            commands::library::search_library,
            commands::omni_search::search_omni,
            commands::archive::list_versions,
            commands::archive::version_digest,
            commands::archive::save_version,
            commands::archive::preview_version,
            commands::archive::restore_version,
            commands::archive::delete_version,
            commands::archive::get_version_storage,
            commands::archive::compact_versions,
            commands::archive::export_backup,
            commands::backup::local_backup_schedule,
            commands::backup::preview_active_restore,
            commands::backup::apply_active_restore,
            commands::backup::open_restored_library,
            commands::archive::inspect_backup,
            commands::archive::restore_backup,
            commands::archive::list_backups,
            commands::archive::get_backup_schedule,
            commands::archive::save_backup_schedule,
            commands::archive::export_study_file,
            commands::archive::import_package_file,
            commands::archive::import_notebook_file,
            commands::archive::export_notebook_file,
            commands::archive::export_document_pdf,
            commands::settings::get_setting,
            commands::settings::set_setting,
            commands::settings::list_settings,
            commands::reader::read_media_bytes,
            commands::reader::read_media_base64,
        ]);
    builder.manage(mode).manage(menu_context::MenuContext::default())
        .manage(native_context_menu::NativeContextMenuState::default())
        .manage(commands::toc_edit::TocEditSessions::default())
        .manage(commands::backup::RestoredLibrary::default())
        .manage(fold_export::FoldExportJobs::default())
        .manage(system_accent::SystemAccentObservers::default())
        .manage(presentation::ControlListener::default())
        .on_page_load(|webview, payload| {
            fold_export::page_load(webview, payload);
            if webview.label() == "main"
                && payload.event() == tauri::webview::PageLoadEvent::Started
            {
                research::close_all(webview.app_handle());
            }
        })
        .on_window_event(|window, event| {
            fold_export::on_window_event(window, event);
            system_accent::on_window_event(window, event);
            if window.label() == "main" && matches!(event, tauri::WindowEvent::Destroyed) {
                research::close_all(window.app_handle());
            }
        })
        .invoke_handler(move |invoke| {
        if hidden && invoke.message.command() == "research_web" {
            if let tauri::ipc::InvokeBody::Json(args) = invoke.message.payload() {
                if args["action"].as_str() == Some("print") {
                    invoke.resolver.reject("printing needs a visible desktop");
                    return true;
                }
            }
        }
        handler(invoke)
    })
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    match run_desktop() {
        Ok(0) => {}
        Ok(code) => std::process::exit(code),
        Err(error) => {
            eprintln!("Aexus Reader: {error:#}");
            std::process::exit(2);
        }
    }
}

fn cleanup_stale_drop_stages() {
    let temp = std::env::temp_dir();
    let Ok(entries) = std::fs::read_dir(&temp) else {
        return;
    };
    let max_age = std::time::Duration::from_secs(3600);
    let now = std::time::SystemTime::now();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if !name_str.starts_with("aexus-drop-") {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if !meta.is_dir() {
            continue;
        }
        let is_stale = meta
            .modified()
            .ok()
            .and_then(|mtime| now.duration_since(mtime).ok())
            .is_some_and(|age| age >= max_age);
        if is_stale {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

pub(crate) fn apply_window_theme<R: tauri::Runtime>(
    window: &tauri::WebviewWindow<R>,
    preset: aexus_core::ThemePreset,
) {
    let palette = aexus_core::theme_palette(preset);
    let native_theme = if palette.is_dark {
        tauri::Theme::Dark
    } else {
        tauri::Theme::Light
    };
    let _ = window.set_theme(Some(native_theme));
    if let Some(hex) = palette.window_background.strip_prefix('#') {
        if hex.len() == 6 {
            if let (Ok(r), Ok(g), Ok(b)) = (
                u8::from_str_radix(&hex[0..2], 16),
                u8::from_str_radix(&hex[2..4], 16),
                u8::from_str_radix(&hex[4..6], 16),
            ) {
                let _ = window.set_background_color(Some(tauri::window::Color(r, g, b, 255)));
            }
        }
    }
}

fn run_desktop() -> anyhow::Result<i32> {
    let mut launch = headless::Launch::read()?;
    let _ = std::thread::Builder::new()
        .name("aexus-drop-cleanup".into())
        .spawn(cleanup_stale_drop_stages);
    // Warm the existing PDF owner while the library loads; actual PDF work still verifies it.
    let _ = std::thread::Builder::new().name("aexus-pdfium-warmup".into())
        .spawn(aexus_core::pdf_engine::pdfium_available);
    let db = AexusDatabase::open(&launch.database)?;
    if !launch.headless && launch.explicit_database && std::env::var("AEXUS_READER_DEMO").as_deref() == Ok("1") {
        seed_demo_workspace_if_empty(&db)?;
    }

    let mut context = tauri::generate_context!();
    let profile = headless::configure(&mut context, &db, &launch)?;
    let hidden = launch.hidden;
    let replay_root = if launch.mind_workbook_path.is_some(){
        Some(tempfile::Builder::new().prefix("aexus-workbook-replay-").tempdir()?)
    }else{None};
    let mode = presentation::HostWindowMode {
        hidden, headless: launch.headless, mind_workbook_path: launch.mind_workbook_path.take(),
    };
    let builder = routed_builder(db, launch.endpoint.take(), mode, profile.as_ref().map(|dir| dir.path().to_owned()));
    #[cfg(target_os = "macos")]
    let builder = if hidden {
        builder.activate_ignoring_other_apps(false).enable_macos_default_menu(false)
    } else {
        builder
    };
    let app = builder.build(context)?;
    #[cfg(target_os = "macos")]
    let app = {
        let mut app = app;
        if hidden {
            app.set_activation_policy(tauri::ActivationPolicy::Prohibited);
            headless::prohibit_activation()?;
        }
        app
    };
    if let Some(dir)=&replay_root {app.manage(workspace_actions::ReplayRoot(dir.path().to_owned()));}
    if !launch.open_files.is_empty() {
        app.state::<open_file::OpenFileQueue>()
            .push_paths(std::mem::take(&mut launch.open_files));
    }
    launch.watch_stop(app.handle())?;
    let code = app.run_return(move |handle, event| {
        #[cfg(any(target_os = "macos", target_os = "ios", target_os = "android"))]
        if !hidden {
            if let tauri::RunEvent::Opened { urls } = &event {
                let paths: Vec<std::path::PathBuf> = urls
                    .iter()
                    .filter_map(|url| url.to_file_path().ok())
                    .collect();
                open_file::enqueue_and_emit(handle, paths);
            }
        }
        // AppKit can reset the policy of a long-lived background instance.
        // Enforce it through the event loop, independently of the capture checks.
        #[cfg(target_os = "macos")]
        if hidden && matches!(event, tauri::RunEvent::MainEventsCleared | tauri::RunEvent::Resumed) {
            if let Err(error) = headless::prohibit_activation() {
                eprintln!("Aexus Reader: hidden session: {error:#}");
                handle.exit(2);
            }
        }
        if hidden && matches!(event, tauri::RunEvent::Ready) {
            if let Err(error) = headless::verify_hidden(handle) {
                eprintln!("Aexus Reader: phase=Ready: {error:#}");
                handle.exit(2);
            }
        }
        if matches!(event, tauri::RunEvent::Exit) {
            if let Some(accents) = handle.try_state::<system_accent::SystemAccentObservers>() {
                accents.shutdown();
            }
            if let Some(jobs) = handle.try_state::<fold_export::FoldExportJobs>() {
                jobs.cancel_all();
            }
            if let Some(host) = handle.try_state::<Arc<aexus_core::presentation::PresentationHost>>() {
                host.begin_shutdown();
            }
        }
    });
    drop(profile);
    drop(replay_root);
    Ok(code)
}

/// Also used by the native parity harness, which supplies its own window configuration.
pub fn desktop_builder(db: AexusDatabase) -> tauri::Builder<tauri::Wry> {
    routed_builder(db, None, Default::default(), None)
}

fn routed_builder(
    db: AexusDatabase, endpoint: Option<String>, mode: presentation::HostWindowMode, profile_directory: Option<std::path::PathBuf>,
) -> tauri::Builder<tauri::Wry> {
    let hidden = mode.hidden;
    let headless = mode.headless;
    let nav_guard = tauri::plugin::Builder::<tauri::Wry, ()>::new("main-nav-guard")
        .on_navigation(|webview, url| {
            if webview.label() != "main" {
                return true;
            }
            match url.scheme() {
                "tauri" | "about" | "blob" | "data" => true,
                "http" | "https" => matches!(
                    url.host_str(),
                    Some("tauri.localhost" | "localhost" | "127.0.0.1" | "[::1]")
                ),
                _ => false,
            }
        })
        .build();
    let builder = register_routed_commands(tauri::Builder::default(), mode)
        .plugin(nav_guard)
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_updater::Builder::new().build());
    let builder = if headless {
        builder
    } else {
        builder
            .plugin(tauri_plugin_dialog::init())
            .plugin(tauri_plugin_shell::init())
    };
    builder.setup(move |app| {
            if let Some(directory) = profile_directory {
                let config = app.config().app.windows.iter().find(|w| w.label == "main")
                    .ok_or_else(|| std::io::Error::other("missing main window"))?;
                tauri::WebviewWindowBuilder::from_config(app,config)?.data_directory(directory).build()?;
            }
            if !headless {
                backup_timer::install(app)?;
                let language = aexus_core::PreferenceCatalog::get(&app.state::<AppState>().db, "language")?.unwrap_or_else(|| "zh-CN".into());
                install_native_menu(app.handle(), &language)?;
            }
            if let Some(window) = app.get_webview_window("main") {
                let preset = aexus_core::PreferenceCatalog::get(&app.state::<AppState>().db, "theme")
                    .ok()
                    .flatten()
                    .and_then(|raw| aexus_core::ThemePreset::from_str_loose(&raw))
                    .unwrap_or_default();
                apply_window_theme(&window, preset);
                #[cfg(target_os = "macos")]
                window_chrome_layout::install(&window)?;
            }
            if let Err(error) = presentation::install(app,endpoint.as_deref()) {
                if hidden || endpoint.is_some() { return Err(error.into()); }
                eprintln!("Could not start the local presentation host: {error}");
            }
            Ok(())
        })
        .on_menu_event(|app, event| {
            let id: &str = event.id().as_ref();
            if let Some(ctx_state) = app.try_state::<native_context_menu::NativeContextMenuState>() {
                if ctx_state.try_handle_menu_event(id) {
                    return;
                }
            }
            // The predefined macOS Quit action bypasses WebView close handlers.
            if id == "app.quit" && !app.state::<menu_context::MenuContext>().is_workbook() {
                if let Some(window) = app.get_webview_window("main") {
                    if let Err(error) = window.close() { eprintln!("Could not request close: {error}"); }
                }
                return;
            }
            if id == "window.minimize" {
                if let Some(window) = app.webview_windows().into_values().find(|w| w.is_focused().unwrap_or(false)) {
                    if let Err(error) = window.minimize() { eprintln!("Could not minimize window: {error}"); }
                }
                return;
            }
            if id.starts_with("study.split.") || id.starts_with("review.algorithm.")
                || (id.starts_with("theme.") && id != "theme.cycle") || id == "reader.preserve_image_colors"
            {
                // Check items toggle themselves before the workspace commits the choice.
                if let Some(menu) = app.menu() {
                    if let Err(error) = menu_context::apply_current(&menu) {
                        eprintln!("Could not refresh menu checks: {error}");
                    }
                }
            }
            let command = if id == "file.export_document_pdf" { "export.pdf" } else { id };
            let _ = app.emit("aexus://menu", command);
        })
        .manage(open_file::OpenFileQueue::default())
        .manage(updater::UpdaterState::default())
        .manage(AppState { db: Arc::new(db) })
}
