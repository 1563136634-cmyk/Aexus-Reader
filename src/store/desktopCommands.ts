import { editHistoryTitles, menuFocusContext, targetStudyID } from "./menuContext";
import { prepareNotebookDeparture } from "./useNotebookSession";
import { navigateThen } from "./workspaceNavigation";
import { open } from "@tauri-apps/plugin-dialog";
import { nextThemePreset, requireThemePreset } from "../types/themePresets";
import { textFor } from "./i18n";
import { useAexusStore, type AppRoute } from "./useAexusStore";

type LibrarySection = Extract<AppRoute, {kind: "library"}>["section"];
const sections: Record<string, LibrarySection> = {
  "nav.documents": "documents", "nav.study_sets": "studySets", "nav.review": "review",
  "nav.versions": "versions", "nav.backup": "backup", "nav.trash": "trash",
};

let choosingWorkbook = false;
function guardGlobalNavigation(state: ReturnType<typeof useAexusStore.getState>, allowBackup = false): boolean {
  const t = textFor(state.settings.language ?? state.settings["ui.language"]);
  if (state.backupNeedsReload && !allowBackup) {
    state.showToast(t("恢复备份后请先重新载入资料库，再切换到其他页面。", "Reload the library after backup restoration before navigating away."));
    return false;
  }
  if (state.route.kind === "library" && state.route.section === "backup" && state.backupScheduleUnsaved && !allowBackup) {
    state.showToast(t("请先保存或放弃当前本机备份计划的修改。", "Save or discard your backup schedule changes first."));
    return false;
  }
  if (state.route.kind === "review" && state.reviewUnsaved) {
    state.showToast(t("请先保存或关闭当前复习表单编辑", "Save or close the current review form first"));
    return false;
  }
  return true;
}

export async function openWorkbook() {
  if (choosingWorkbook) return;
  const state = useAexusStore.getState();
  if (!guardGlobalNavigation(state)) return;
  choosingWorkbook = true;
  const t = textFor(state.settings.language ?? state.settings["ui.language"]);
  try {
    const path = await open({ multiple: false, directory: false,
      title: t("打开独立脑图", "Open mind map"), filters: [{ name: "XMind", extensions: ["xmind"] }] });
    const current = useAexusStore.getState();
    if (typeof path === "string" && current.route === state.route && current.dbPath === state.dbPath &&
        guardGlobalNavigation(current) &&
        await prepareNotebookDeparture() && useAexusStore.getState().route === state.route) {
      current.setRoute({kind: "workbook", path});
    }
  } catch (error) {
    if (useAexusStore.getState().route === state.route) state.showToast(String(error));
  } finally {
    choosingWorkbook = false;
  }
}

export async function desktopCommand(id: string) {
  const state = useAexusStore.getState();
  if (!state.ready || !nativeMenuCommandAllowed(id)) return;
  if (id === "review.sync_current" && !targetStudyID(state)) return;
  if ((id === "edit.undo" || id === "edit.redo") && (hasInputFocus() || !editHistoryTitles()[id === "edit.undo" ? "undoTitle" : "redoTitle"])) return;
  const leavesWorkspace = id in sections || id === "review.start_all" || id === "file.open_mindmap" || id.startsWith("file.");
  if (leavesWorkspace && !guardGlobalNavigation(state, id === "nav.backup")) return;
  if (id === "file.open_mindmap") { void openWorkbook(); return; }
  if ((state.route.kind === "study" || state.route.kind === "document") && leavesWorkspace) {
    if (!await prepareNotebookDeparture() || useAexusStore.getState().route !== state.route) return;
  }
  if (id in sections) {
    if (!guardGlobalNavigation(useAexusStore.getState(), id === "nav.backup")) return;
    const target = {kind: "library" as const, section: sections[id]};
    if (useAexusStore.getState().route.kind === "workbook") {
      navigateThen(target, () => useAexusStore.getState().setActiveFolderId(null));
    } else {
      state.setActiveFolderId(null);
      state.setRoute(target);
    }
    return;
  }
  if (id === "search.omni" || id === "search.advanced") { state.setShowOmniSearch(id === "search.advanced" || !state.showOmniSearch); return; }
  if (id === "help.shortcuts") { state.setShowShortcuts(!state.showShortcuts); return; }
  if (id === "help.check_updates") { state.setShowUpdater(true); return; }
  if (id === "review.start_all") { state.setRoute({kind: "review", studySetId: null}); return; }
  if (id === "reader.preserve_image_colors") {
    const key = "reader.preserve-image-colors";
    void state.setSetting(key, String(state.settings[key] === "false"));
    return;
  }
  if (id.startsWith("theme.")) {
    const key = id.slice(6);
    try {
      const preset = key === "cycle" ? nextThemePreset(state.theme) : requireThemePreset(key);
      void state.setTheme(preset);
    } catch (error) {
      state.showToast(error instanceof Error ? error.message : String(error));
    }
    return;
  }
  if (id === "review.algorithm.fsrs" || id === "review.algorithm.sm2") {
    void state.setSetting("review.algorithm", id.endsWith(".sm2") ? "sm2" : "fsrs");
    return;
  }
  const inUtilityLibrary = state.route.kind === "library" && (state.route.section === "backup" || state.route.section === "versions" || state.route.section === "trash");
  if (id === "file.new_folder" && state.route.kind !== "library") return;
  if (id.startsWith("file.") && (state.route.kind !== "library" || inUtilityLibrary)) {
    const section = id === "file.new_study" || id === "file.import_pkg" ? "studySets" : "documents";
    navigateThen({kind: "library", section}, () =>
      window.dispatchEvent(new CustomEvent("aexus-menu-action", {detail: id})));
    return;
  }
  window.dispatchEvent(new CustomEvent("aexus-menu-action", { detail: id }));
}

// macOS Cmd+/ uses WK editor handling followed by the native menu fallback.
const sharedAccelerators = new Set([
  "theme.cycle", "file.new_study", "file.new_folder", "file.import_docs", "file.import_pkg",
  "view.toggle_sidebar", "search.omni", "search.advanced",
  "study.toggle_card_inspector", "review.sync_current", "review.undo_rating", "edit.undo", "edit.redo",
]);

const globalHudCommands = new Set(["search.omni", "search.advanced", "help.shortcuts"]);

export function nativeMenuCommandAllowed(id: string) {
  const focus = menuFocusContext();
  return !focus.modal || focus.globalHud && globalHudCommands.has(id);
}

export function nativeAccelerator(id: string) {
  const state = useAexusStore.getState();
  if (state.route.kind === "study" && (id === "search.omni" || id === "search.advanced")) {
    const focus = menuFocusContext();
    if (focus.editing && !focus.modal) return false;
  }
  if (state.platform === "windows") {
    const focus = menuFocusContext();
    if (id === "review.sync_current" && focus.editing) return false;
    if (id === "search.omni" && state.route.kind === "study" && focus.globalHud) return false;
  }
  return sharedAccelerators.has(id)
    || (state.platform === "macos"
      && (id === "help.shortcuts" || (id in sections && id !== "nav.trash")));
}

export function hasModalFocus() {
  return menuFocusContext().modal;
}

export function hasInputFocus(target: EventTarget | null = document.activeElement) {
  return Boolean(target instanceof Element && target.closest(
    'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="menu"]'
  )) || hasModalFocus();
}

export function keyCommand(event: KeyboardEvent): string | undefined {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.repeat) return;
  const {route, platform} = useAexusStore.getState();
  const mac = platform === "macos";
  const mod = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (!mod || hasModalFocus()) return;
  const key = event.key.toLowerCase();
  // Study search also works inside an editor, where native accelerators are suspended.
  if (route.kind === "study" && !event.altKey) {
    if (!event.shiftKey && key === "k") return "search.omni";
    if (event.shiftKey && key === "f") return "search.advanced";
  }
  // Additional native-menu actions fall back through an unconsumed Windows text key.
  if (platform === "windows" && !event.altKey) {
    if (!event.shiftKey && key === "/") return "help.shortcuts";
    if (event.shiftKey && key === "r" && targetStudyID()) return "review.sync_current";
  }
  if (hasInputFocus(event.target)) return;
  if (event.altKey) return !event.shiftKey && (key === "i" || event.code === "KeyI") && route.kind === "study" ? "study.toggle_card_inspector" : undefined;
  if (event.shiftKey) {
    if (key === "f") return "search.advanced";
    if (key === "r" && targetStudyID()) return "review.sync_current";
    if (key === "z" && editHistoryTitles().redoTitle) return "edit.redo";
    if (key === "t") return "theme.cycle";
    if (key === "n" && route.kind === "library") return "file.new_folder";
    if (key === "i") return "file.import_pkg";
    return;
  }
  if (key === "z" && route.kind === "review" && document.querySelector('.rv-workspace[data-can-undo-rating="true"]')) return "review.undo_rating";
  if (key === "z" && editHistoryTitles().undoTitle) return "edit.undo";
  // Within a Windows study editor, Ctrl+1…6 selects the active workspace mode.
  if (!mac && route.kind === "study" && /^[1-6]$/.test(key)) return;
  return ({
    "1": "nav.documents", "2": "nav.study_sets", "3": "nav.review", "4": "nav.versions",
    "5": "nav.backup", k: "search.omni", "/": "help.shortcuts", o: "file.import_docs",
    n: "file.new_study", "\\": "view.toggle_sidebar",
  } as Record<string, string>)[key];
}
