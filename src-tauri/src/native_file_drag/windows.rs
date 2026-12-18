use super::NativeDragEndPayload;
use anyhow::{anyhow, Context, Result};
use std::ffi::OsStr;
use std::os::windows::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use tauri::{Emitter, Runtime, WebviewWindow};
use windows::core::{implement, BOOL, HRESULT, PCWSTR};
use windows::Win32::Foundation::{
    DRAGDROP_S_CANCEL, DRAGDROP_S_DROP, DRAGDROP_S_USEDEFAULTCURSORS, S_OK,
};
use windows::Win32::System::Com::IDataObject;
use windows::Win32::System::Ole::{
    DoDragDrop, IDropSource, IDropSource_Impl, OleInitialize, OleUninitialize, DROPEFFECT,
    DROPEFFECT_COPY, DROPEFFECT_NONE,
};
use windows::Win32::System::SystemServices::{MK_LBUTTON, MODIFIERKEYS_FLAGS};
use windows::Win32::UI::Shell::Common::ITEMIDLIST;
use windows::Win32::UI::Shell::{
    BHID_DataObject, ILCreateFromPathW, ILFree, SHCreateShellItemArrayFromIDLists,
};

struct OleGuard;

impl OleGuard {
    fn new() -> Result<Self> {
        unsafe { OleInitialize(None) }.context("OleInitialize 失败")?;
        Ok(Self)
    }
}

impl Drop for OleGuard {
    fn drop(&mut self) {
        unsafe { OleUninitialize() };
    }
}

struct PidlList(Vec<*const ITEMIDLIST>);

impl Drop for PidlList {
    fn drop(&mut self) {
        for pidl in self.0.drain(..) {
            unsafe { ILFree(Some(pidl)) };
        }
    }
}

#[implement(IDropSource)]
struct AexusDropSource;

impl IDropSource_Impl for AexusDropSource_Impl {
    fn QueryContinueDrag(
        &self,
        fescapepressed: BOOL,
        grfkeystate: MODIFIERKEYS_FLAGS,
    ) -> HRESULT {
        if fescapepressed.as_bool() {
            DRAGDROP_S_CANCEL
        } else if (grfkeystate.0 & MK_LBUTTON.0) == 0 {
            DRAGDROP_S_DROP
        } else {
            S_OK
        }
    }

    fn GiveFeedback(&self, _dweffect: DROPEFFECT) -> HRESULT {
        DRAGDROP_S_USEDEFAULTCURSORS
    }
}

fn strip_verbatim_prefix(path: &Path) -> String {
    let raw = path.to_string_lossy();
    raw.strip_prefix(r"\\?\").unwrap_or(&raw).to_owned()
}

pub(super) fn start_drag<R: Runtime>(window: &WebviewWindow<R>, paths: &[PathBuf]) -> Result<()> {
    let paths = paths.to_vec();
    let emit_window = window.clone();

    window
        .run_on_main_thread(move || {
            let op_name = (|| -> Result<&'static str> {
                let _ole = OleGuard::new()?;
                let mut pidls = PidlList(Vec::with_capacity(paths.len()));
                for path in &paths {
                    let clean = strip_verbatim_prefix(path);
                    let wide: Vec<u16> = OsStr::new(&clean)
                        .encode_wide()
                        .chain(std::iter::once(0))
                        .collect();
                    let pidl = unsafe { ILCreateFromPathW(PCWSTR(wide.as_ptr())) };
                    if pidl.is_null() {
                        return Err(anyhow!("无法解析拖出文件路径：{clean}"));
                    }
                    pidls.0.push(pidl as *const ITEMIDLIST);
                }

                let array = unsafe { SHCreateShellItemArrayFromIDLists(&pidls.0) }
                    .context("无法构造 Shell 文件列表")?;
                let data_object: IDataObject =
                    unsafe { array.BindToHandler(None, &BHID_DataObject) }
                        .context("无法绑定 Shell IDataObject")?;
                let drop_source: IDropSource = AexusDropSource.into();
                let mut effect = DROPEFFECT_NONE;
                let _ = unsafe {
                    DoDragDrop(&data_object, &drop_source, DROPEFFECT_COPY, &mut effect)
                };
                Ok(if (effect.0 & DROPEFFECT_COPY.0) != 0 {
                    "copy"
                } else {
                    "none"
                })
            })()
            .unwrap_or_else(|err| {
                eprintln!("[native-file-drag] Windows DoDragDrop failed: {err:#}");
                "none"
            });

            let _ = emit_window.emit(
                "aexus://native-drag-end",
                NativeDragEndPayload {
                    operation: op_name.to_owned(),
                },
            );
        })
        .context("无法在 Windows UI 线程启动系统拖拽")?;

    Ok(())
}
