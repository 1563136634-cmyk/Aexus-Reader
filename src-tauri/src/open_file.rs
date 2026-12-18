use crate::AppState;
use aexus_core::import::import_local_document;
use aexus_core::models::AexusDocument;
use aexus_core::portable_path::canonicalize_portable;
use aexus_core::AexusDatabase;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

#[derive(Default)]
pub struct OpenFileQueue {
    paths: Mutex<Vec<PathBuf>>,
}

impl OpenFileQueue {
    pub fn push_paths(&self, incoming: Vec<PathBuf>) -> bool {
        let valid: Vec<PathBuf> = incoming
            .into_iter()
            .filter(|p| is_supported_open_file(p) && p.is_file())
            .collect();
        if valid.is_empty() {
            return false;
        }
        let mut guard = self.paths.lock().unwrap_or_else(|e| e.into_inner());
        for path in valid {
            if !guard.iter().any(|existing| existing == &path) {
                guard.push(path);
            }
        }
        true
    }

    pub fn drain_strings(&self) -> Vec<String> {
        let mut guard = self.paths.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .drain(..)
            .filter_map(|p| p.into_os_string().into_string().ok())
            .collect()
    }
}

pub fn is_supported_open_file(path: &Path) -> bool {
    let raw = path.to_string_lossy();
    if raw.contains("aexus-reader-drag") {
        return false;
    }
    let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
        return false;
    };
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "pdf" | "epub" | "md" | "markdown" | "png" | "jpg" | "jpeg" | "webp" | "mp3" | "mp4" | "m4a" | "wav" | "mov" | "webm"
    )
}

#[cfg_attr(not(any(target_os = "macos", target_os = "ios", target_os = "android")), allow(dead_code))]
pub fn enqueue_and_emit<R: Runtime>(app: &AppHandle<R>, paths: Vec<PathBuf>) {
    let Some(queue) = app.try_state::<OpenFileQueue>() else {
        return;
    };
    if !queue.push_paths(paths) {
        return;
    }
    let _ = app.emit("aexus://open-external-files", ());
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn find_or_import_external_document(db: &AexusDatabase, path: &Path) -> anyhow::Result<AexusDocument> {
    if !is_supported_open_file(path) {
        anyhow::bail!("不支持打开该文件格式：{}", path.display());
    }
    let canonical = canonicalize_portable(path)?;
    if !canonical.is_file() {
        anyhow::bail!("文件不存在：{}", path.display());
    }

    // Reuse an existing non-trashed library document if this exact source file was already imported.
    let existing = db.list_documents(false)?;
    for doc in existing {
        let matched = [doc.original_file_path.as_deref(), Some(doc.file_path.as_str())]
            .into_iter()
            .flatten()
            .filter(|candidate| !candidate.is_empty())
            .any(|candidate| {
                canonicalize_portable(Path::new(candidate))
                    .map(|existing_canonical| existing_canonical == canonical)
                    .unwrap_or(false)
            });
        if matched {
            return Ok(doc);
        }
    }

    import_local_document(db, &canonical, None)
}

#[tauri::command]
pub fn take_pending_open_files(queue: State<'_, OpenFileQueue>) -> Vec<String> {
    queue.drain_strings()
}

#[tauri::command]
pub async fn open_external_document(
    path: String,
    state: State<'_, AppState>,
) -> Result<AexusDocument, String> {
    let db = state.db.clone();
    tokio::task::spawn_blocking(move || find_or_import_external_document(&db, Path::new(&path)))
        .await
        .map_err(|e| format!("打开外部文件任务失败：{e}"))?
        .map_err(|e| format!("{e:#}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn supported_open_file_filters_extensions_and_drag_stage() {
        assert!(is_supported_open_file(Path::new("/tmp/book.epub")));
        assert!(is_supported_open_file(Path::new("/tmp/paper.PDF")));
        assert!(is_supported_open_file(Path::new("/tmp/notes.md")));
        assert!(!is_supported_open_file(Path::new("/tmp/archive.zip")));
        assert!(!is_supported_open_file(Path::new(
            "/tmp/aexus-reader-drag/session/book.pdf"
        )));
    }

    #[test]
    fn find_or_import_external_document_deduplicates_repeat_opens() {
        let temp = tempfile::tempdir().unwrap();
        let db = AexusDatabase::open(temp.path().join("reader.sqlite")).unwrap();
        let md_path = temp.path().join("TestNote.md");
        std::fs::write(&md_path, "# Hello Aexus\n\nBody text.").unwrap();

        let first = find_or_import_external_document(&db, &md_path).unwrap();
        let second = find_or_import_external_document(&db, &md_path).unwrap();
        assert_eq!(first.id, second.id);
        assert_eq!(db.list_documents(false).unwrap().len(), 1);
    }
}
