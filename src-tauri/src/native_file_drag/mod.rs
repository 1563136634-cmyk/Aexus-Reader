#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "windows")]
mod windows;

use crate::presentation::HostWindowMode;
use crate::AppState;
use aexus_core::models::DocumentFormat;
use aexus_core::AexusDatabase;
use anyhow::{bail, Context, Result};
use serde::Serialize;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};
use tauri::{Emitter, Runtime, State, WebviewWindow};
use uuid::Uuid;

const DRAG_STAGE_ROOT: &str = "aexus-reader-drag";
const STALE_STAGE_AGE: Duration = Duration::from_secs(30 * 60);
const MAX_STEM_CHARS: usize = 110;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeDragOutcome {
    pub started: bool,
    pub staged_paths: Vec<String>,
    pub stage_root: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeDragEndPayload {
    pub operation: String,
}

fn default_extension(format: DocumentFormat) -> &'static str {
    match format {
        DocumentFormat::Pdf => "pdf",
        DocumentFormat::Epub => "epub",
        DocumentFormat::Markdown => "md",
        DocumentFormat::Image => "png",
        DocumentFormat::Media => "mp4",
    }
}

pub(crate) fn sanitize_drag_filename(title: &str, ext: &str) -> String {
    let clean_ext: String = ext
        .trim_start_matches('.')
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .collect::<String>()
        .to_ascii_lowercase();
    let suffix = if clean_ext.is_empty() {
        String::new()
    } else {
        format!(".{clean_ext}")
    };

    let mut base = title.trim().to_owned();
    if !suffix.is_empty() && base.to_ascii_lowercase().ends_with(&suffix) {
        let keep = base.len().saturating_sub(suffix.len());
        base.truncate(keep);
    }

    let sanitized: String = base
        .chars()
        .map(|c| {
            if matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') || c.is_control() {
                '_'
            } else {
                c
            }
        })
        .collect();
    let trimmed = sanitized.trim().trim_matches('.');
    let stem: String = if trimmed.is_empty() {
        "document".into()
    } else {
        trimmed.chars().take(MAX_STEM_CHARS).collect::<String>().trim_end().to_owned()
    };
    let stem = if stem.is_empty() { "document".into() } else { stem };
    format!("{stem}{suffix}")
}

fn drag_stage_root() -> PathBuf {
    std::env::temp_dir().join(DRAG_STAGE_ROOT)
}

fn cleanup_stale_drag_stages(root: &Path) {
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    let now = SystemTime::now();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let stale = entry
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|modified| now.duration_since(modified).ok())
            .is_some_and(|age| age > STALE_STAGE_AGE);
        if stale {
            let _ = std::fs::remove_dir_all(&path);
        }
    }
}

fn unique_filename(dir: &Path, desired: &str, used: &mut HashSet<String>) -> PathBuf {
    let lower = desired.to_ascii_lowercase();
    if used.insert(lower) {
        return dir.join(desired);
    }
    let path = Path::new(desired);
    let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("document");
    let ext = path.extension().and_then(|s| s.to_str()).unwrap_or("");
    for index in 2..=9999 {
        let candidate = if ext.is_empty() {
            format!("{stem} ({index})")
        } else {
            format!("{stem} ({index}).{ext}")
        };
        if used.insert(candidate.to_ascii_lowercase()) {
            return dir.join(candidate);
        }
    }
    dir.join(format!("{}_{desired}", Uuid::new_v4().simple()))
}

pub(crate) fn prepare_drag_files(
    db: &AexusDatabase,
    document_ids: &[String],
    root: &Path,
) -> Result<Vec<PathBuf>> {
    if document_ids.is_empty() {
        bail!("未选择可拖出的文档");
    }
    cleanup_stale_drag_stages(root);
    let session_dir = root.join(Uuid::new_v4().simple().to_string());
    std::fs::create_dir_all(&session_dir).context("无法创建拖出临时目录")?;

    let mut seen_ids = HashSet::new();
    let mut used_names = HashSet::new();
    let mut staged = Vec::new();
    for raw_id in document_ids {
        let id = raw_id.trim();
        if id.is_empty() || !seen_ids.insert(id.to_owned()) {
            continue;
        }
        let Some(doc) = db.get_document(id)? else {
            continue;
        };
        let source = PathBuf::from(&doc.file_path);
        if !source.is_file() {
            continue;
        }
        let ext = source
            .extension()
            .and_then(|s| s.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| default_extension(doc.format));
        let clean_name = sanitize_drag_filename(&doc.title, ext);
        let dest = unique_filename(&session_dir, &clean_name, &mut used_names);
        std::fs::copy(&source, &dest)
            .with_context(|| format!("无法准备拖出文件：{}", doc.title))?;
        let canonical = dest.canonicalize().unwrap_or(dest);
        staged.push(canonical);
    }

    if staged.is_empty() {
        let _ = std::fs::remove_dir_all(&session_dir);
        bail!("所选文档的原文件不存在或不可读");
    }
    Ok(staged)
}

#[tauri::command]
pub async fn start_native_file_drag<R: Runtime>(
    window: WebviewWindow<R>,
    state: State<'_, AppState>,
    mode: State<'_, HostWindowMode>,
    document_ids: Vec<String>,
) -> Result<NativeDragOutcome, String> {
    let db = state.db.clone();
    let stage_root = drag_stage_root();
    let stage_root_for_work = stage_root.clone();
    let staged_paths = tokio::task::spawn_blocking(move || {
        prepare_drag_files(&db, &document_ids, &stage_root_for_work)
    })
    .await
    .map_err(|e| format!("准备拖出任务失败: {e}"))?
    .map_err(|e| format!("{e:#}"))?;

    let stage_root_str = stage_root
        .canonicalize()
        .unwrap_or(stage_root)
        .to_string_lossy()
        .into_owned();
    let staged_strings: Vec<String> = staged_paths
        .iter()
        .map(|p| p.to_string_lossy().into_owned())
        .collect();

    if mode.headless {
        let _ = window.emit(
            "aexus://native-drag-end",
            NativeDragEndPayload {
                operation: "headless".into(),
            },
        );
        return Ok(NativeDragOutcome {
            started: true,
            staged_paths: staged_strings,
            stage_root: stage_root_str,
        });
    }

    #[cfg(target_os = "macos")]
    {
        macos::start_drag(&window, &staged_paths).map_err(|e| format!("{e:#}"))?;
        Ok(NativeDragOutcome {
            started: true,
            staged_paths: staged_strings,
            stage_root: stage_root_str,
        })
    }

    #[cfg(target_os = "windows")]
    {
        windows::start_drag(&window, &staged_paths).map_err(|e| format!("{e:#}"))?;
        Ok(NativeDragOutcome {
            started: true,
            staged_paths: staged_strings,
            stage_root: stage_root_str,
        })
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (window, staged_paths);
        Err("当前平台暂不支持系统级文件拖出".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use aexus_core::models::AexusDocument;

    #[test]
    fn sanitize_drag_filename_preserves_clean_title_and_extension() {
        assert_eq!(
            sanitize_drag_filename("01_主动精读与认知重构指南", "pdf"),
            "01_主动精读与认知重构指南.pdf"
        );
        assert_eq!(
            sanitize_drag_filename("Paper: A/B*Test?.PDF", "pdf"),
            "Paper_ A_B_Test_.pdf"
        );
        assert_eq!(sanitize_drag_filename("...", "epub"), "document.epub");
    }

    #[test]
    fn prepare_drag_files_copies_with_deduped_readable_names() {
        let temp = tempfile::tempdir().unwrap();
        let db = AexusDatabase::open(temp.path().join("reader.sqlite")).unwrap();
        let src1 = temp.path().join("uuid-1111.pdf");
        let src2 = temp.path().join("uuid-2222.pdf");
        std::fs::write(&src1, b"%PDF-1.4\none").unwrap();
        std::fs::write(&src2, b"%PDF-1.4\ntwo").unwrap();

        let mut doc1 = AexusDocument::new(
            "认知重构指南",
            src1.to_string_lossy(),
            DocumentFormat::Pdf,
            1,
            12,
        );
        doc1.id = "doc-1".into();
        let mut doc2 = AexusDocument::new(
            "认知重构指南",
            src2.to_string_lossy(),
            DocumentFormat::Pdf,
            1,
            12,
        );
        doc2.id = "doc-2".into();
        db.upsert_document(&doc1).unwrap();
        db.upsert_document(&doc2).unwrap();

        let stage_root = temp.path().join("drag-stage");
        let staged = prepare_drag_files(&db, &["doc-1".into(), "doc-2".into()], &stage_root).unwrap();
        assert_eq!(staged.len(), 2);
        let names: Vec<String> = staged
            .iter()
            .map(|p| p.file_name().unwrap().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, vec!["认知重构指南.pdf", "认知重构指南 (2).pdf"]);
        assert_eq!(std::fs::read(&staged[0]).unwrap(), b"%PDF-1.4\none");
        assert_eq!(std::fs::read(&staged[1]).unwrap(), b"%PDF-1.4\ntwo");
    }
}
