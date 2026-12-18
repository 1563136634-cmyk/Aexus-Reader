import { useEffect } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { api, type MenuContext } from "../api/tauri";
import type { SplitOrientation } from "../types/aexus";
import { useAexusStore } from "./useAexusStore";

const editable = 'input:not([type=button]):not([type=submit]), textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]';
const modal = 'dialog[open], [aria-modal="true"], .modal-backdrop, [role="menu"]:not([hidden])';

function visibleElement(element: HTMLElement): boolean {
  if (!element.isConnected || !element.getClientRects().length
    || element.closest('[inert], [hidden], [aria-hidden="true"]')) return false;
  const style = getComputedStyle(element);
  if (style.visibility === "hidden" || style.visibility === "collapse") return false;
  for (let ancestor: HTMLElement | null = element; ancestor; ancestor = ancestor.parentElement) {
    if (Number((ancestor === element ? style : getComputedStyle(ancestor)).opacity) === 0) return false;
    // All application dialogs use showModal; their top layer ignores ancestor opacity.
    if (ancestor instanceof HTMLDialogElement && ancestor.open) break;
  }
  return true;
}

function visible(selector: string): boolean {
  return Array.from(document.querySelectorAll<HTMLElement>(selector)).some(visibleElement);
}

export function menuFocusContext() {
  const surfaces = Array.from(document.querySelectorAll<HTMLElement>(modal)).filter(visibleElement);
  const state = useAexusStore.getState();
  const only = surfaces.length === 1 ? surfaces[0] : undefined;
  const globalHud = Boolean(only instanceof HTMLDialogElement && only.open && (
    state.showOmniSearch && !state.showShortcuts && only.matches("dialog.ax-search")
    || state.showShortcuts && !state.showOmniSearch && only.matches("dialog.ax-shortcuts")
  ));
  return {
    editing: Boolean(document.activeElement?.closest(editable)),
    modal: surfaces.length > 0,
    globalHud,
  };
}

export function targetStudyID(state=useAexusStore.getState()):string|null {
  const route=state.route;
  const id=route.kind==="study" && document.querySelector<HTMLElement>(".study-shell")?.dataset.studySetId===route.studySetId ? route.studySetId
    : route.kind==="review" && document.querySelector<HTMLElement>(".rv-workspace")?.dataset.reviewDeckId===route.studySetId ? route.studySetId
    : route.kind==="library" ? document.querySelector<HTMLElement>(".al-library")?.dataset.menuStudyId : null;
  return id && state.studySets.some(study=>study.id===id && !study.isTrashed) ? id : null;
}

export function editHistoryOwner(): HTMLElement | undefined {
  const owners = Array.from(document.querySelectorAll<HTMLElement>(
    ".mm-workspace[data-undo-title], .mm-workspace[data-redo-title], .ar-reader[data-undo-title], .ar-reader[data-redo-title]",
  )).filter(visibleElement);
  const focused = owners.find(el => el.contains(document.activeElement));
  if (focused) return focused;
  const active = (el: HTMLElement) => Boolean(el.dataset.undoTitle || el.dataset.redoTitle);
  return owners.find(el => el.classList.contains("mm-workspace") && active(el))
    ?? owners.find(el => el.dataset.readerRole === "primary" && active(el))
    ?? owners.find(el => el.classList.contains("mm-workspace"))
    ?? owners.find(el => el.dataset.readerRole === "primary");
}

export function editHistoryTitles() {
  const owner = editHistoryOwner();
  return {undoTitle:owner?.dataset.undoTitle || null,redoTitle:owner?.dataset.redoTitle || null};
}

export function useNativeMenuContext(ready: boolean) {
  useEffect(() => {
    if (!ready || !isTauri()) return;
    let disposed = false;
    let queued = false;
    let sent = "";
    let failed = "";
    let retry: number | undefined;
    let busy = false;
    let dirty = false;
    const tracked = ".mm-workspace,.ar-reader,.ar-reader-body,.study-shell,.rv-workspace,.al-library,"+modal;
    let contextNodes:Element[] = [];

    async function update() {
      queued = false;
      if (disposed) return;
      contextNodes = Array.from(document.querySelectorAll(tracked));
      const state = useAexusStore.getState();
      const study = state.route.kind === "study" ? document.querySelector<HTMLElement>(".study-shell") : null;
      const split = study?.dataset.splitOrientation as SplitOrientation | undefined;
      const context: MenuContext = {
        route: state.route.kind,
        theme: state.theme,
        preserveImageColors: state.settings["reader.preserve-image-colors"] !== "false",
        hasMap: (state.route.kind === "study" || state.route.kind === "workbook") && visible(".mm-workspace"),
        hasDocument: visible(".ar-reader-body"),
        ...menuFocusContext(),
        hasSelectedTopic: study?.dataset.hasSelectedTopic === "true",
        hasTargetStudy: Boolean(targetStudyID(state)),
        ...editHistoryTitles(),
        splitOrientation: split ?? null,
        canUndoRating: state.route.kind === "review" && visible('.rv-workspace[data-can-undo-rating="true"]'),
        reviewAlgorithm: state.settings["review.algorithm"] === "sm2" ? "sm2" : "fsrs",
      };
      // Reapply after a language change rebuilds the native menu tree.
      const digest = JSON.stringify([state.settings.language, context]);
      if (digest === sent) return;
      busy = true;
      try {
        await api.setMenuContext(context);
        sent = digest;
        failed = "";
        window.clearTimeout(retry);
      } catch (error) {
        // A failed update can leave only part of the menu applied. Refresh once,
        // then wait for another focus/ownership event without spamming toasts.
        sent = "";
        if (!disposed && failed !== digest) {
          failed = digest;
          window.clearTimeout(retry);
          retry = window.setTimeout(schedule, 250);
        } else if (!disposed && retry !== undefined) {
          window.clearTimeout(retry);
          retry = undefined;
          state.showToast(String(error));
        }
      } finally {
        busy = false;
        if (dirty && !disposed) { dirty = false; schedule(); }
      }
    }

    function schedule() {
      if (disposed || queued) return;
      if (busy) { dirty = true; return; }
      // Menu eligibility follows focus and ownership even when the WebView stops painting.
      queued = true;
      queueMicrotask(() => { void update(); });
    }

    const unsubscribe = useAexusStore.subscribe((state, previous) => {
      if (state.route !== previous.route || state.studySets !== previous.studySets ||
          state.showOmniSearch !== previous.showOmniSearch || state.showShortcuts !== previous.showShortcuts ||
          state.theme !== previous.theme || state.settings.language !== previous.settings.language ||
          state.settings["reader.preserve-image-colors"] !== previous.settings["reader.preserve-image-colors"] ||
          state.settings["review.algorithm"] !== previous.settings["review.algorithm"]) schedule();
    });
    // Rendering a PDF tile, moving a canvas label or typing text does not change the menu.
    const observer = new MutationObserver(records => {
      for (const record of records) {
        if (!(record.target instanceof Element)) continue;
        if (record.type==="attributes") {
          const attr = record.attributeName ?? "";
          if (attr === "style" && record.target.classList.contains("study-stage")) continue;
          if (!["style", "class"].includes(attr) || contextNodes.some(node=>record.target.contains(node))) {schedule();return;}
        } else {
          for (const node of [...record.addedNodes,...record.removedNodes]) {
            if (node instanceof Element && (node.matches(tracked) || node.childElementCount>0 && node.querySelector(tracked))) {schedule();return;}
          }
        }
      }
    });
    observer.observe(document.body, {
      subtree: true, childList: true, attributes: true,
      attributeFilter: ["open", "role", "hidden", "inert", "aria-modal", "aria-hidden", "style", "class", "data-can-undo-rating", "data-split-orientation", "data-has-selected-topic", "data-menu-study-id", "data-study-set-id", "data-review-deck-id", "data-undo-title", "data-redo-title"],
    });
    document.addEventListener("focusin", schedule);
    document.addEventListener("focusout", schedule);
    window.addEventListener("focus", schedule);
    schedule();
    return () => {
      disposed = true;
      window.clearTimeout(retry);
      unsubscribe();
      observer.disconnect();
      document.removeEventListener("focusin", schedule);
      document.removeEventListener("focusout", schedule);
      window.removeEventListener("focus", schedule);
    };
  }, [ready]);
}
