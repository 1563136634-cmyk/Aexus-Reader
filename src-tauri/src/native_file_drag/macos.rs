use super::NativeDragEndPayload;
use anyhow::{anyhow, Context, Result};
use objc2::rc::Retained;
use objc2::runtime::{AnyObject, ProtocolObject};
use objc2::{define_class, DefinedClass, MainThreadMarker, MainThreadOnly};
use objc2_app_kit::{
    NSApplication, NSDragOperation, NSDraggingContext, NSDraggingFormation, NSDraggingItem,
    NSDraggingSession, NSDraggingSource, NSEvent, NSEventModifierFlags, NSEventType,
    NSPasteboardWriting, NSView, NSWorkspace,
};
use objc2_foundation::{
    NSArray, NSObject, NSObjectProtocol, NSPoint, NSProcessInfo, NSRect, NSSize, NSString, NSURL,
};
use std::cell::RefCell;
use std::path::PathBuf;
use std::sync::mpsc;
use tauri::{Emitter, Runtime, WebviewWindow};

thread_local! {
    static ACTIVE_DRAG_SOURCES: RefCell<Vec<Retained<AexusFileDraggingSource>>> = const { RefCell::new(Vec::new()) };
}

type DragEndCallback = Box<dyn FnOnce(&'static str)>;

struct DragSourceIvars {
    on_end: RefCell<Option<DragEndCallback>>,
}

define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[ivars = DragSourceIvars]
    struct AexusFileDraggingSource;

    unsafe impl NSObjectProtocol for AexusFileDraggingSource {}

    unsafe impl NSDraggingSource for AexusFileDraggingSource {
        #[unsafe(method(draggingSession:sourceOperationMaskForDraggingContext:))]
        fn dragging_session_source_operation_mask(
            &self,
            _session: &NSDraggingSession,
            context: NSDraggingContext,
        ) -> NSDragOperation {
            if context == NSDraggingContext::WithinApplication {
                NSDragOperation::Copy | NSDragOperation::Move
            } else {
                // External apps (Chrome, QQ, WeChat, Finder, Mail, etc.) must always receive Copy
                // so the staged file is never moved/deleted out from under other drop targets.
                NSDragOperation::Copy
            }
        }

        #[unsafe(method(draggingSession:endedAtPoint:operation:))]
        fn dragging_session_ended(
            &self,
            _session: &NSDraggingSession,
            _screen_point: NSPoint,
            operation: NSDragOperation,
        ) {
            let op_name = if operation.contains(NSDragOperation::Copy) {
                "copy"
            } else if operation.contains(NSDragOperation::Move) {
                "move"
            } else {
                "none"
            };
            if let Some(callback) = self.ivars().on_end.borrow_mut().take() {
                callback(op_name);
            }
            let self_ptr = self as *const Self;
            ACTIVE_DRAG_SOURCES.with(|sources| {
                sources
                    .borrow_mut()
                    .retain(|retained| Retained::as_ptr(retained) != self_ptr);
            });
        }
    }
);

impl AexusFileDraggingSource {
    fn new(mtm: MainThreadMarker, on_end: DragEndCallback) -> Retained<Self> {
        let this = Self::alloc(mtm).set_ivars(DragSourceIvars {
            on_end: RefCell::new(Some(on_end)),
        });
        unsafe { objc2::msg_send![super(this), init] }
    }
}

pub(super) fn start_drag<R: Runtime>(window: &WebviewWindow<R>, paths: &[PathBuf]) -> Result<()> {
    let paths = paths.to_vec();
    let emit_window = window.clone();
    let (tx, rx) = mpsc::channel::<Result<()>>();

    window
        .with_webview(move |webview| {
            let outcome = (|| -> Result<()> {
                let mtm = MainThreadMarker::new()
                    .ok_or_else(|| anyhow!("系统文件拖拽必须在主线程发起"))?;
                let ns_view_ptr = webview.inner().cast::<NSView>();
                if ns_view_ptr.is_null() {
                    return Err(anyhow!("无法获取 WebView 视图句柄"));
                }
                let ns_view: &NSView = unsafe { &*ns_view_ptr };
                let ns_window = ns_view
                    .window()
                    .ok_or_else(|| anyhow!("当前窗口不可用，无法发起文件拖拽"))?;

                let app = NSApplication::sharedApplication(mtm);
                let current_event = app.currentEvent();
                let target_window_number = ns_window.windowNumber();
                let drag_event = match current_event {
                    Some(ev)
                        if matches!(
                            ev.r#type(),
                            NSEventType::LeftMouseDown | NSEventType::LeftMouseDragged
                        ) && ev.windowNumber() == target_window_number =>
                    {
                        ev
                    }
                    _ => {
                        let loc = ns_window.mouseLocationOutsideOfEventStream();
                        let timestamp = NSProcessInfo::processInfo().systemUptime();
                        NSEvent::mouseEventWithType_location_modifierFlags_timestamp_windowNumber_context_eventNumber_clickCount_pressure(
                            NSEventType::LeftMouseDragged,
                            loc,
                            NSEventModifierFlags::empty(),
                            timestamp,
                            target_window_number,
                            None,
                            0,
                            1,
                            1.0,
                        )
                        .ok_or_else(|| anyhow!("无法构造系统拖拽鼠标事件"))?
                    }
                };

                let view_point = ns_view.convertPoint_fromView(drag_event.locationInWindow(), None);
                let workspace = NSWorkspace::sharedWorkspace();
                let mut dragging_items: Vec<Retained<NSDraggingItem>> =
                    Vec::with_capacity(paths.len());

                for (index, path) in paths.iter().enumerate() {
                    let path_str = path.to_string_lossy();
                    let ns_path = NSString::from_str(&path_str);
                    // NSURL as NSPasteboardWriting populates public.file-url (Chrome/Finder/Safari),
                    // NSFilenamesPboardType (QQ/WeChat/Qt), and plain-text fallback automatically.
                    let url = NSURL::fileURLWithPath(&ns_path);
                    let writer = ProtocolObject::<dyn NSPasteboardWriting>::from_ref(&*url);
                    let item = NSDraggingItem::initWithPasteboardWriter(mtm.alloc(), writer);
                    let icon = workspace.iconForFile(&ns_path);
                    icon.setSize(NSSize::new(48.0, 48.0));
                    let cascade = (index.min(4) as f64) * 4.0;
                    let frame = NSRect::new(
                        NSPoint::new(view_point.x - 24.0 + cascade, view_point.y - 24.0 - cascade),
                        NSSize::new(48.0, 48.0),
                    );
                    let icon_obj: &AnyObject = &icon;
                    unsafe {
                        item.setDraggingFrame_contents(frame, Some(icon_obj));
                    }
                    dragging_items.push(item);
                }

                let item_refs: Vec<&NSDraggingItem> =
                    dragging_items.iter().map(|i| &**i).collect();
                let items_array = NSArray::from_slice(&item_refs);

                let source = AexusFileDraggingSource::new(
                    mtm,
                    Box::new(move |op| {
                        let _ = emit_window.emit(
                            "aexus://native-drag-end",
                            NativeDragEndPayload {
                                operation: op.to_owned(),
                            },
                        );
                    }),
                );
                let source_proto = ProtocolObject::<dyn NSDraggingSource>::from_ref(&*source);
                ACTIVE_DRAG_SOURCES.with(|sources| {
                    sources.borrow_mut().push(source.clone());
                });
                let session = ns_view.beginDraggingSessionWithItems_event_source(
                    &items_array,
                    &drag_event,
                    source_proto,
                );
                session.setAnimatesToStartingPositionsOnCancelOrFail(true);
                session.setDraggingFormation(NSDraggingFormation::Pile);
                Ok(())
            })();
            let _ = tx.send(outcome);
        })
        .context("无法在主线程启动系统拖拽")?;

    rx.recv()
        .map_err(|_| anyhow!("主线程拖拽初始化通道异常关闭"))?
}
