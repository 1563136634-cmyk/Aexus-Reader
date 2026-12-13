use super::{ensure_workspace, HostWindowMode};
use crate::windows_sta::StaApartment;
use std::os::windows::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use tauri::{Runtime, WebviewWindow};
use windows::core::PCWSTR;
use windows::Win32::System::Com::{CoTaskMemFree, IBindCtx};
use windows::Win32::UI::Shell::{
    Common::ITEMIDLIST, SHOpenFolderAndSelectItems, SHParseDisplayName,
};

struct ItemIdList(*mut ITEMIDLIST);

impl Drop for ItemIdList {
    fn drop(&mut self) {
        // SAFETY: SHParseDisplayName returns a task-allocator PIDL; null is allowed.
        unsafe { CoTaskMemFree(Some(self.0.cast_const().cast())) };
    }
}

fn reveal_on_thread<R: Runtime>(
    window: &WebviewWindow<R>,
    mode: &HostWindowMode,
    path: &Path,
) -> Result<(), String> {
    let _apartment = StaApartment::new()
        .map_err(|error| format!("无法初始化文件管理器连接：{error}"))?;
    let clean = aexus_core::portable_path::strip_windows_verbatim(path);
    let wide: Vec<u16> = clean.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut item = ItemIdList(std::ptr::null_mut());
    // SAFETY: the validated path has no interior NUL, and the buffer outlives parsing.
    unsafe {
        SHParseDisplayName(PCWSTR(wide.as_ptr()), None::<&IBindCtx>, &mut item.0, 0, None)
    }
    .map_err(|error| format!("无法定位文档源文件：{error}"))?;
    if item.0.is_null() {
        return Err("文件管理器未返回文档源文件位置".into());
    }
    // PIDL preparation may outlive the originating window or its trusted document.
    ensure_workspace(window, mode)?;
    // With zero child items, the absolute PIDL identifies the file to select in its parent.
    // SAFETY: the PIDL and COM apartment remain alive for the complete Shell call.
    unsafe { SHOpenFolderAndSelectItems(item.0, None, 0) }
        .map_err(|error| format!("无法在文件管理器中显示文档源文件：{error}"))
}

pub(super) async fn reveal<R: Runtime>(
    window: WebviewWindow<R>,
    mode: HostWindowMode,
    path: PathBuf,
) -> Result<(), String> {
    let (sender, receiver) = tokio::sync::oneshot::channel();
    // A fresh STA avoids inheriting a different COM mode from a pooled worker.
    let _worker = std::thread::Builder::new()
        .name("aexus-reveal-source".into())
        .spawn(move || {
            if !sender.is_closed() {
                let result = reveal_on_thread(&window, &mode, &path);
                let _ = sender.send(result);
            }
        })
        .map_err(|error| format!("无法启动文件管理器任务：{error}"))?;
    receiver.await.map_err(|_| "文件管理器任务意外中止".to_owned())?
}
