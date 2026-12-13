import { useEffect, useEffectEvent } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { api } from "../api/tauri";
import { textFor } from "./i18n";
import { useAexusStore, type AppRoute } from "./useAexusStore";

// There is one active notebook in a window. Serialize its final snapshot with
// the next notebook's baseline, including a quick return to the same notebook.
let pending = Promise.resolve();
let prepare: (() => Promise<boolean>) | undefined;
const deletedNotebooks = new Set<string>();
export const pendingVersions = () => pending;
export const prepareNotebookDeparture = () => prepare?.() ?? true;
export function markNotebookDeleted(kind: "study" | "document", id: string) {
  deletedNotebooks.add(`${kind}:${id}`);
}

export async function leaveNotebookFor(destination: AppRoute, origin = useAexusStore.getState().route) {
  const { getState } = useAexusStore;
  if (getState().route === origin && await prepareNotebookDeparture() && getState().route === origin)
    getState().setRoute(destination);
}

export function canLeaveReader() {
  if (!document.querySelector('[data-reader-unsaved=true],.ar-toc-title-form,.ar-bookmark-note,.ar-hud-composer,.ar-hud-text-panel')) return true;
  const state = useAexusStore.getState();
  state.showToast(textFor(state.settings.language ?? state.settings["ui.language"])("请先完成当前阅读编辑","Finish the current reader edit first"));
  return false;
}

export function useNotebookSession(kind: "study" | "document", id?: string, flush?: (idle:boolean) => Promise<boolean>) {
  const enabled = useAexusStore(state => state.settings["history.auto-versions"] === "true");
  const commit = useEffectEvent((idle:boolean) => flush?.(idle) ?? true);
  useEffect(() => {
    if (!id) return;
    const key = `${kind}:${id}`;
    deletedNotebooks.delete(key);
    const { showToast, headlessHost } = useAexusStore.getState();
    const tr = (zh: string, en: string) => {
      const s = useAexusStore.getState().settings;
      return textFor(s.language ?? s["ui.language"])(zh, en);
    };
    let active = true;
    let previous: string | undefined;
    let timer: number;
    const record = (reason?: "idle" | "leave") => {
      if (!enabled || deletedNotebooks.has(key)) return;
      pending = pending.then(async () => {
        if (deletedNotebooks.has(key)) return;
        if (reason === "idle" && (!active || !await commit(true) || !active)) return;
        if (deletedNotebooks.has(key)) return;
        const digest = await api.versionDigest(kind, id);
        previous = reason && previous && digest !== previous
          ? (await api.saveVersion(id, "", reason, kind)).digest : digest;
      }).catch(error => showToast(tr("自动版本保存失败","Could not save automatic version")+" · "+String(error)));
      return pending;
    };
    record();
    const changed = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => record("idle"), 30_000);
    };
    const events = enabled ? ["input","pointerup","keydown"] : [];
    for (const type of events) window.addEventListener(type, changed, true);

    const leave = async () => {
      if (!canLeaveReader()) return false;
      try {
        if (await commit(false)) return active && canLeaveReader();
        showToast(tr("请先完成或保存当前编辑","Finish or save the current edit first"));
      } catch (error) { showToast(String(error)); }
      return false;
    };
    prepare = leave;
    let detach: (() => void) | undefined;
    if (isTauri() && !headlessHost) {
      void getCurrentWindow().onCloseRequested(async event => {
        if (!active || !await leave()) { event.preventDefault(); return; }
        await record("leave");
        if (!active) event.preventDefault();
      }).then(fn => { if (active) detach = fn; else fn(); }).catch(error => showToast(String(error)));
    }
    return () => {
      active = false;
      detach?.();
      if (prepare === leave) prepare = undefined;
      for (const type of events) window.removeEventListener(type, changed, true);
      window.clearTimeout(timer);
      const next = useAexusStore.getState().route;
      const sameOwner = (kind === "document" && next.kind === "document" && next.documentId === id)
        || (kind === "study" && next.kind === "study" && next.studySetId === id);
      if (!sameOwner && !deletedNotebooks.has(key)) record("leave");
    };
  }, [enabled, kind, id]);
}
