use crate::presentation::HostWindowMode;
use serde::Deserialize;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use tauri::menu::{CheckMenuItemBuilder, Menu, MenuBuilder, MenuItemBuilder, SubmenuBuilder};
use tauri::{LogicalPosition, Manager, Position, Runtime, State, WebviewWindow};
use tokio::sync::oneshot;

const CTX_PREFIX: &str = "aexus_ctx:";

#[derive(Default)]
pub struct NativeContextMenuState {
    next_nonce: AtomicU64,
    pending: Mutex<HashMap<u64, oneshot::Sender<String>>>,
}

impl NativeContextMenuState {
    fn register(&self) -> (u64, oneshot::Receiver<String>) {
        let nonce = self.next_nonce.fetch_add(1, Ordering::Relaxed) + 1;
        let (tx, rx) = oneshot::channel();
        if let Ok(mut map) = self.pending.lock() {
            map.insert(nonce, tx);
        }
        (nonce, rx)
    }

    fn cancel(&self, nonce: u64) {
        if let Ok(mut map) = self.pending.lock() {
            map.remove(&nonce);
        }
    }

    fn guard(&self, nonce: u64) -> CancelGuard<'_> {
        CancelGuard {
            state: self,
            nonce,
            active: true,
        }
    }

    pub fn try_handle_menu_event(&self, raw_id: &str) -> bool {
        let Some(rest) = raw_id.strip_prefix(CTX_PREFIX) else {
            return false;
        };
        if let Some((nonce_str, action_id)) = rest.split_once(':') {
            if let Ok(nonce) = nonce_str.parse::<u64>() {
                let sender = self
                    .pending
                    .lock()
                    .ok()
                    .and_then(|mut map| map.remove(&nonce));
                if let Some(tx) = sender {
                    let _ = tx.send(action_id.to_owned());
                }
            }
        }
        true
    }
}

struct CancelGuard<'a> {
    state: &'a NativeContextMenuState,
    nonce: u64,
    active: bool,
}

impl CancelGuard<'_> {
    fn disarm(&mut self) {
        self.active = false;
    }
}

impl Drop for CancelGuard<'_> {
    fn drop(&mut self) {
        if self.active {
            self.state.cancel(self.nonce);
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum NativeMenuItemSpec {
    Item {
        id: String,
        label: String,
        #[serde(default)]
        enabled: Option<bool>,
        #[serde(default)]
        checked: Option<bool>,
        #[serde(default)]
        accelerator: Option<String>,
    },
    Submenu {
        label: String,
        #[serde(default)]
        enabled: Option<bool>,
        items: Vec<NativeMenuItemSpec>,
    },
    Separator,
}

fn normalize_accelerator(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    // Convert macOS glyph shortcuts (e.g., "⌘C", "⇧⌘B", "⌥⌘V", "↩", "⇥", "⇧↩", "⌘↩", "⌘/", "⌘;")
    // or standard strings ("CmdOrCtrl+C", "Ctrl+Shift+B") into Tauri/muda accelerator syntax.
    if trimmed.contains("CmdOrCtrl")
        || trimmed.contains("Ctrl+")
        || trimmed.contains("Super+")
        || trimmed.contains("Shift+")
        || trimmed.contains("Alt+")
        || trimmed.contains("Control+")
    {
        let (mods_part, last) = if let Some(prefix) = trimmed.strip_suffix("++") {
            (Some(prefix), "+")
        } else if let Some((prefix, tail)) = trimmed.rsplit_once('+') {
            (Some(prefix), tail)
        } else {
            (None, trimmed)
        };
        if last.is_empty() {
            return None;
        }
        let mut out: Vec<&str> = mods_part
            .into_iter()
            .flat_map(|s| s.split('+'))
            .filter(|m| !m.is_empty())
            .map(|m| match m {
                "Ctrl" => "CmdOrCtrl",
                other => other,
            })
            .collect();
        let mapped = match last {
            ";" => "Semicolon",
            "/" => "Slash",
            "," => "Comma",
            "." => "Period",
            "-" => "Minus",
            "+" | "=" => "Equal",
            "[" => "BracketLeft",
            "]" => "BracketRight",
            "Return" => "Enter",
            "Del" => "Delete",
            other => other,
        };
        out.push(mapped);
        return Some(out.join("+"));
    }
    let mut parts: Vec<String> = Vec::new();
    let mut rest = trimmed;
    loop {
        if let Some(r) = rest.strip_prefix('⌃') {
            parts.push("Control".into());
            rest = r;
        } else if let Some(r) = rest.strip_prefix('⌥') {
            parts.push("Alt".into());
            rest = r;
        } else if let Some(r) = rest.strip_prefix('⇧') {
            parts.push("Shift".into());
            rest = r;
        } else if let Some(r) = rest.strip_prefix('⌘') {
            parts.push("CmdOrCtrl".into());
            rest = r;
        } else {
            break;
        }
    }
    let key = match rest {
        "↩" | "↵" | "Enter" | "Return" => "Enter",
        "⇥" | "Tab" => "Tab",
        "⌫" | "Backspace" => "Backspace",
        "⌦" | "Delete" | "Del" => "Delete",
        "⎋" | "Esc" => "Escape",
        "␣" | "Space" => "Space",
        "/" => "Slash",
        ";" => "Semicolon",
        "," => "Comma",
        "." => "Period",
        "]" => "BracketRight",
        "[" => "BracketLeft",
        "+" | "=" => "Equal",
        "-" => "Minus",
        other if other.len() == 1 && other.as_bytes()[0].is_ascii_alphanumeric() => other,
        _ => return None,
    };
    parts.push(key.into());
    Some(parts.join("+"))
}

trait MenuContainer<R: Runtime>: Sized {
    fn add_separator(self) -> Self;
    fn add_item(self, item: &dyn tauri::menu::IsMenuItem<R>) -> Self;
}

impl<R: Runtime> MenuContainer<R> for MenuBuilder<'_, R, tauri::AppHandle<R>> {
    fn add_separator(self) -> Self {
        self.separator()
    }
    fn add_item(self, item: &dyn tauri::menu::IsMenuItem<R>) -> Self {
        self.item(item)
    }
}

impl<R: Runtime> MenuContainer<R> for SubmenuBuilder<'_, R, tauri::AppHandle<R>> {
    fn add_separator(self) -> Self {
        self.separator()
    }
    fn add_item(self, item: &dyn tauri::menu::IsMenuItem<R>) -> Self {
        self.item(item)
    }
}

fn populate_menu<R: Runtime, C: MenuContainer<R>>(
    app: &tauri::AppHandle<R>,
    mut container: C,
    items: &[NativeMenuItemSpec],
    nonce: u64,
) -> tauri::Result<C> {
    for spec in items {
        match spec {
            NativeMenuItemSpec::Separator => {
                container = container.add_separator();
            }
            NativeMenuItemSpec::Item {
                id,
                label,
                enabled,
                checked,
                accelerator,
            } => {
                let full_id = format!("{CTX_PREFIX}{nonce}:{id}");
                let is_enabled = enabled.unwrap_or(true);
                let acc = accelerator.as_deref().and_then(normalize_accelerator);
                if let Some(is_checked) = checked {
                    let mut item = CheckMenuItemBuilder::with_id(&full_id, label)
                        .checked(*is_checked)
                        .enabled(is_enabled);
                    if let Some(a) = &acc {
                        item = item.accelerator(a.as_str());
                    }
                    let built = match item.build(app) {
                        Ok(built) => built,
                        Err(_) => CheckMenuItemBuilder::with_id(&full_id, label)
                            .checked(*is_checked)
                            .enabled(is_enabled)
                            .build(app)?,
                    };
                    container = container.add_item(&built);
                } else {
                    let mut item = MenuItemBuilder::with_id(&full_id, label).enabled(is_enabled);
                    if let Some(a) = &acc {
                        item = item.accelerator(a.as_str());
                    }
                    let built = match item.build(app) {
                        Ok(built) => built,
                        Err(_) => MenuItemBuilder::with_id(&full_id, label)
                            .enabled(is_enabled)
                            .build(app)?,
                    };
                    container = container.add_item(&built);
                }
            }
            NativeMenuItemSpec::Submenu {
                label,
                enabled,
                items: children,
            } => {
                let sub = build_submenu(app, label, enabled.unwrap_or(true), children, nonce)?;
                container = container.add_item(&sub);
            }
        }
    }
    Ok(container)
}

fn add_items_to_menu<R: Runtime>(
    app: &tauri::AppHandle<R>,
    builder: MenuBuilder<'_, R, tauri::AppHandle<R>>,
    items: &[NativeMenuItemSpec],
    nonce: u64,
) -> tauri::Result<Menu<R>> {
    populate_menu(app, builder, items, nonce)?.build()
}

fn build_submenu<R: Runtime>(
    app: &tauri::AppHandle<R>,
    label: &str,
    is_enabled: bool,
    items: &[NativeMenuItemSpec],
    nonce: u64,
) -> tauri::Result<tauri::menu::Submenu<R>> {
    populate_menu(app, SubmenuBuilder::new(app, label).enabled(is_enabled), items, nonce)?.build()
}

#[tauri::command]
pub async fn popup_native_context_menu<R: Runtime>(
    window: WebviewWindow<R>,
    state: State<'_, NativeContextMenuState>,
    mode: State<'_, HostWindowMode>,
    items: Vec<NativeMenuItemSpec>,
    x: Option<f64>,
    y: Option<f64>,
) -> Result<Option<String>, String> {
    if mode.hidden || mode.headless {
        return Err("headless".into());
    }
    if items.is_empty() {
        return Ok(None);
    }

    let (nonce, rx) = state.register();
    let mut guard = state.guard(nonce);
    let app = window.app_handle().clone();
    let menu = add_items_to_menu(&app, MenuBuilder::new(&app), &items, nonce)
        .map_err(|e| format!("Failed to build native context menu: {e}"))?;

    let popup_window = window.clone();
    let popup_res = tokio::task::spawn_blocking(move || match (x, y) {
        (Some(px), Some(py)) if px.is_finite() && py.is_finite() => {
            popup_window.popup_menu_at(&menu, Position::Logical(LogicalPosition::new(px, py)))
        }
        _ => popup_window.popup_menu(&menu),
    })
    .await
    .map_err(|e| format!("Native context menu task failed: {e}"))?;

    if let Err(err) = popup_res {
        return Err(format!("Failed to show native context menu: {err}"));
    }

    match tokio::time::timeout(Duration::from_millis(180), rx).await {
        Ok(Ok(action_id)) => {
            guard.disarm();
            Ok(Some(action_id))
        }
        _ => Ok(None),
    }
}

#[cfg(test)]
mod tests {
    use super::normalize_accelerator;

    #[test]
    fn normalizes_cross_platform_accelerators_without_corruption() {
        assert_eq!(normalize_accelerator("Ctrl+Delete").as_deref(), Some("CmdOrCtrl+Delete"));
        assert_eq!(normalize_accelerator("Ctrl+Del").as_deref(), Some("CmdOrCtrl+Delete"));
        assert_eq!(normalize_accelerator("Ctrl+]").as_deref(), Some("CmdOrCtrl+BracketRight"));
        assert_eq!(normalize_accelerator("Ctrl+[").as_deref(), Some("CmdOrCtrl+BracketLeft"));
        assert_eq!(normalize_accelerator("CmdOrCtrl+Return").as_deref(), Some("CmdOrCtrl+Enter"));
        assert_eq!(normalize_accelerator("Ctrl++").as_deref(), Some("CmdOrCtrl+Equal"));
        assert_eq!(normalize_accelerator("Ctrl+Shift++").as_deref(), Some("CmdOrCtrl+Shift+Equal"));
        assert_eq!(normalize_accelerator("Del").as_deref(), Some("Delete"));
        assert_eq!(normalize_accelerator("Return").as_deref(), Some("Enter"));
        assert_eq!(normalize_accelerator("⌘]").as_deref(), Some("CmdOrCtrl+BracketRight"));
        assert_eq!(normalize_accelerator("⌘,").as_deref(), Some("CmdOrCtrl+Comma"));
        assert_eq!(normalize_accelerator("⌘.").as_deref(), Some("CmdOrCtrl+Period"));
        assert_eq!(normalize_accelerator("⌘+").as_deref(), Some("CmdOrCtrl+Equal"));
    }
}
