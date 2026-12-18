import { isTauri } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { PointerEvent as ReactPointerEvent } from "react";
import { api } from "../api/tauri";
import { useAexusStore } from "./useAexusStore";

interface ActiveNativeDrag {
  documentIds: string[];
  startedAt: number;
  stagedPaths: Set<string>;
  stageRoot: string | null;
}

interface RecentNativeDrag {
  documentIds: string[];
  stagedPaths: Set<string>;
  stageRoot: string | null;
  expiresAt: number;
}

let activeDrag: ActiveNativeDrag | null = null;
let recentDrag: RecentNativeDrag | null = null;
let suppressClickUntil = 0;
let endListenerAttached = false;
let endUnlisten: UnlistenFn | null = null;
const endSubscribers = new Set<(operation: string) => void>();

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\/\/\?\//, "").replace(/\/+$/, "").toLowerCase();
}

function finishActiveDrag(operation: string) {
  if (activeDrag) {
    recentDrag = {
      documentIds: [...activeDrag.documentIds],
      stagedPaths: new Set(activeDrag.stagedPaths),
      stageRoot: activeDrag.stageRoot,
      expiresAt: performance.now() + 3000,
    };
    activeDrag = null;
  }
  suppressClickUntil = Math.max(suppressClickUntil, performance.now() + 300);
  for (const fn of endSubscribers) fn(operation);
}

function ensureEndListener() {
  if (endListenerAttached || !isTauri()) return;
  endListenerAttached = true;
  void listen<{ operation?: string }>("aexus://native-drag-end", ({ payload }) => {
    finishActiveDrag(payload?.operation ?? "none");
  }).then(unlisten => {
    endUnlisten = unlisten;
  }).catch(() => {
    endListenerAttached = false;
  });
}

export function subscribeNativeDragEnd(listener: (operation: string) => void): () => void {
  ensureEndListener();
  endSubscribers.add(listener);
  return () => {
    endSubscribers.delete(listener);
  };
}

export function isNativeDocumentDragActive(): boolean {
  if (!activeDrag) return false;
  // Guard against any abandoned drag if the OS never delivered an end callback.
  if (performance.now() - activeDrag.startedAt > 120_000) {
    finishActiveDrag("timeout");
    return false;
  }
  return true;
}

export function getActiveNativeDragDocumentIds(): string[] {
  if (activeDrag) return [...activeDrag.documentIds];
  if (recentDrag && performance.now() <= recentDrag.expiresAt) return [...recentDrag.documentIds];
  return [];
}

export function isStagedNativeDragPath(path: string): boolean {
  const norm = normalizePath(path);
  if (norm.includes("/aexus-reader-drag/")) return true;
  const check = (entry: ActiveNativeDrag | RecentNativeDrag | null) => {
    if (!entry) return false;
    if (entry.stagedPaths.has(norm)) return true;
    if (entry.stageRoot && norm.startsWith(entry.stageRoot + "/")) return true;
    return false;
  };
  return check(activeDrag) || (recentDrag !== null && performance.now() <= recentDrag.expiresAt && check(recentDrag));
}

export function resolveOwnNativeDragDrop(paths: string[]): { own: boolean; documentIds: string[] } {
  const ownByState = isNativeDocumentDragActive();
  const ownByPath = paths.length > 0 && paths.every(isStagedNativeDragPath);
  if (!ownByState && !ownByPath) return { own: false, documentIds: [] };
  const ids = getActiveNativeDragDocumentIds();
  finishActiveDrag("internal");
  return { own: true, documentIds: ids };
}

/** Matches a Windows DOM `drop` event (which only exposes File.name, not full paths) against an active or just-ended native drag. */
export function resolveOwnNativeDomDrop(fileNames: string[]): { own: boolean; documentIds: string[] } {
  const ownByState = isNativeDocumentDragActive();
  let ownByRecentName = false;
  if (!ownByState && recentDrag && performance.now() <= recentDrag.expiresAt && fileNames.length > 0) {
    const stagedNames = new Set(
      Array.from(recentDrag.stagedPaths).map(p => p.split("/").pop() ?? ""),
    );
    ownByRecentName = stagedNames.size > 0 && fileNames.every(name => stagedNames.has(name.toLowerCase()));
  }
  if (!ownByState && !ownByRecentName) return { own: false, documentIds: [] };
  const ids = getActiveNativeDragDocumentIds();
  finishActiveDrag("internal");
  return { own: true, documentIds: ids };
}

export function wasNativeDragClickSuppressed(): boolean {
  return performance.now() < suppressClickUntil;
}

export function startNativeDocumentDrag(documentIds: string[]): void {
  const unique = Array.from(new Set(documentIds.map(id => id.trim()).filter(Boolean)));
  if (!unique.length || !isTauri()) return;
  ensureEndListener();
  suppressClickUntil = performance.now() + 500;
  const session: ActiveNativeDrag = {
    documentIds: unique,
    startedAt: performance.now(),
    stagedPaths: new Set(),
    stageRoot: null,
  };
  activeDrag = session;
  void api.startNativeFileDrag(unique).then(outcome => {
    const normalizedPaths = outcome.stagedPaths.map(normalizePath);
    const normalizedRoot = outcome.stageRoot ? normalizePath(outcome.stageRoot) : null;
    if (activeDrag === session) {
      for (const p of normalizedPaths) session.stagedPaths.add(p);
      session.stageRoot = normalizedRoot;
    } else if (recentDrag) {
      for (const p of normalizedPaths) recentDrag.stagedPaths.add(p);
      if (normalizedRoot) recentDrag.stageRoot = normalizedRoot;
    }
  }).catch(error => {
    if (activeDrag === session) finishActiveDrag("error");
    useAexusStore.getState().showToast(String(error));
  });
}

const IGNORED_TARGET_SELECTOR =
  "button.al-card-more, button.al-card-play, button.al-selection, button.doc-tab-close, button.study-tab-close, input, textarea, select, [contenteditable='true']";

export interface PointerDragOptions {
  /** Threshold in CSS pixels before starting native drag (default 6). */
  threshold?: number;
  /** When set, horizontal drag stays inside the strip and native file drag starts once pointer leaves the strip vertically. */
  verticalExitBand?: () => DOMRect | null;
  /** Optional horizontal reorder callback while staying inside `verticalExitBand`. */
  onHorizontalReorder?: (clientX: number, clientY: number) => void;
  /** Called right before invoking native drag. */
  onNativeStart?: () => void;
}

/**
 * Starts a real OS-level native file drag (Chrome AI, QQ, WeChat, Finder, Explorer, Desktop)
 * on pointer drag threshold while preserving normal single-click and optional in-strip tab reorder.
 */
export function handleNativeDocumentPointerDown(
  event: ReactPointerEvent<HTMLElement>,
  getDocumentIds: () => string[],
  options: PointerDragOptions = {},
): void {
  if (!isTauri() || event.button !== 0 || event.isPrimary === false) return;
  const target = event.target instanceof Element ? event.target : null;
  if (target?.closest(IGNORED_TARGET_SELECTOR)) return;

  const startX = event.clientX;
  const startY = event.clientY;
  const threshold = options.threshold ?? 6;
  let startedNative = false;
  let reordered = false;

  const cleanup = () => {
    window.removeEventListener("pointermove", onMove, true);
    window.removeEventListener("pointerup", onUp, true);
    window.removeEventListener("pointercancel", onUp, true);
  };

  const onMove = (moveEvent: PointerEvent) => {
    if (startedNative) return;
    if ((moveEvent.buttons & 1) === 0) {
      cleanup();
      return;
    }
    const dx = moveEvent.clientX - startX;
    const dy = moveEvent.clientY - startY;
    const dist = Math.hypot(dx, dy);
    if (dist < threshold) return;

    const band = options.verticalExitBand?.() ?? null;
    if (band) {
      const outsideVertically =
        moveEvent.clientY < band.top - 12 ||
        moveEvent.clientY > band.bottom + 12 ||
        Math.abs(dy) >= 20;
      if (!outsideVertically) {
        reordered = true;
        options.onHorizontalReorder?.(moveEvent.clientX, moveEvent.clientY);
        return;
      }
    }

    const ids = getDocumentIds();
    if (!ids.length) {
      cleanup();
      return;
    }
    startedNative = true;
    cleanup();
    moveEvent.preventDefault();
    options.onNativeStart?.();
    startNativeDocumentDrag(ids);
  };

  const onUp = () => {
    if (reordered) suppressClickUntil = Math.max(suppressClickUntil, performance.now() + 250);
    cleanup();
  };

  window.addEventListener("pointermove", onMove, true);
  window.addEventListener("pointerup", onUp, true);
  window.addEventListener("pointercancel", onUp, true);
}

export function disposeNativeDragListener(): void {
  endUnlisten?.();
  endUnlisten = null;
  endListenerAttached = false;
}
