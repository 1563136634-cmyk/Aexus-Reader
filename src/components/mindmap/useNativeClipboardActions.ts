import { useEffect, useLayoutEffect, useRef } from "react";
import { mindmapClipboardApi as clipboard } from "../../api/mindmapClipboard";
import type { ClipboardIntent, MindmapClipboardSnapshot, NativeClipboardFormat, NativeClipboardSelection } from "../../types/mindmapClipboard";
import type { GraphNodeActionOwner, GraphNodeActionSnapshot } from "./useGraphNodeActions";
import { runClipboardPublication, waitForClipboardPublications } from "./ClipboardPublication";
import {
  mergeNativeClipboardPaste, nativeClipboardForest, planNativeClipboardCut, planNativeClipboardImage,
  type NativeClipboardEdit,
} from "./NativeClipboardPlans";
import { entries } from "./workbookEditing";

export type NativeClipboardCommand = "copy" | "cut" | "paste";
export type NativeClipboardOwner = Pick<GraphNodeActionOwner,
  "read" | "host" | "active" | "commitInput" | "apply" | "select" | "reportError"> & {canCut?():boolean};
export interface NativeClipboardActions { run(command: NativeClipboardCommand): Promise<void> }

type HistoryLabel = Parameters<NativeClipboardOwner["apply"]>[2];
interface ClipboardAnchor extends GraphNodeActionSnapshot { host: HTMLElement }
class AbandonedClipboardAction extends Error {}

async function decodeSelection(
  snapshot: MindmapClipboardSnapshot, check: () => void,
): Promise<NativeClipboardSelection | null> {
  const representations: ReadonlyArray<readonly [NativeClipboardFormat, string | null]> = [
    ["selectionV1", snapshot.selectionJson], ["legacyTopics", snapshot.legacyTopicsJson], ["legacyTopic", snapshot.legacyTopicJson],
  ];
  for (const [format, source] of representations) {
    check();
    if (!source) continue;
    let selection: NativeClipboardSelection;
    try { selection = await clipboard.decodeNativeClipboard(source, format); }
    catch { check(); continue; }
    check();
    if (selection.topics.length) return selection;
  }
  return null;
}

async function waitForPublicationDrain(check: () => void): Promise<void> {
  for (;;) {
    const pending = waitForClipboardPublications();
    await pending;
    check();
    // Include writes reserved while an earlier publication was still settling.
    if (pending === waitForClipboardPublications()) return;
  }
}

/** Only real user routes call this owner; replay and headless routes keep their private branch buffer. */
export function useNativeClipboardActions(owner: NativeClipboardOwner): NativeClipboardActions {
  const latest = useRef(owner), alive = useRef(true), pasteIntent = useRef<symbol | null>(null);
  useLayoutEffect(() => { latest.current = owner; });
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; pasteIntent.current = null; };
  }, []);

  function capture(): ClipboardAnchor | null {
    const current = latest.current, host = current.host();
    if (!alive.current || !host?.isConnected || !current.active()) return null;
    const state = current.read();
    return {...state, host, ids: [...state.ids]};
  }
  function valid(anchor: ClipboardAnchor, expected?: GraphNodeActionSnapshot): boolean {
    const current = latest.current;
    if (!alive.current || !anchor.host.isConnected || current.host() !== anchor.host || !current.active()) return false;
    const state = current.read();
    return state.ownerKey === anchor.ownerKey && state.dbPath === anchor.dbPath &&
      state.sheetId === anchor.sheetId && state.ids.length === anchor.ids.length &&
      state.ids.every((id, index) => id === anchor.ids[index]) &&
      (!expected || state.workbook === expected.workbook && state.generation === expected.generation && state.revision === expected.revision);
  }
  async function prepare(anchor: ClipboardAnchor, current: () => boolean): Promise<GraphNodeActionSnapshot | null> {
    if (!current() || !valid(anchor)) return null;
    const before = latest.current.read();
    if (before.workbook !== anchor.workbook || before.generation !== anchor.generation) return null;
    if (!await latest.current.commitInput() || !current() || !valid(anchor)) return null;
    const state = latest.current.read();
    // A normal input commit can replace the book or only advance storage revision.
    if (state.workbook === before.workbook && state.generation !== before.generation) return null;
    return {...state, ids: [...state.ids]};
  }
  function report(anchor: ClipboardAnchor | null, expected: GraphNodeActionSnapshot | null, reason: unknown) {
    if (!(reason instanceof AbandonedClipboardAction) && anchor && valid(anchor, expected ?? undefined)) latest.current.reportError(reason);
  }
  function apply(
    anchor: ClipboardAnchor, expected: GraphNodeActionSnapshot, edit: NativeClipboardEdit | null, label: HistoryLabel,
    origin?: "recorded" | "projection",
  ) {
    if (!edit) return;
    if (!valid(anchor, expected)) throw new AbandonedClipboardAction();
    const current = latest.current;
    if (edit.workbook !== expected.workbook && !current.apply(expected.workbook, edit.workbook, label)) throw new AbandonedClipboardAction();
    // Equal image pastes still select their target; changed content has exactly one history entry.
    current.select(edit.selectedIds, edit.sheet, origin);
  }

  function publish(command: ClipboardIntent): Promise<void> {
    return runClipboardPublication(async ticket => {
      let anchor: ClipboardAnchor | null = null, prepared: GraphNodeActionSnapshot | null = null;
      try {
        anchor = capture();
        if (!anchor || !anchor.ids.length) return;
        const captured = anchor, initialSheet = captured.workbook.sheets.find(sheet => sheet.id === captured.sheetId);
        if (command === "cut" && (latest.current.canCut?.()===false || initialSheet && captured.ids.every(id => id === initialSheet.root.id))) return;
        const state = await prepare(captured, ticket.current);
        if (!state) return;
        prepared = state;
        const check = () => {
          if (!ticket.current() || !valid(captured, state)) throw new AbandonedClipboardAction();
        };
        check();
        await ticket.waitForTurn();
        check();
        const selection = await clipboard.captureClipboardSelection(state.workbook, state.sheetId, [...state.ids], command);
        check();
        if (!selection || !selection.selection.topics.length) return;
        if (selection.sourceSheetId !== state.sheetId) throw new Error("The captured clipboard selection belongs to another worksheet");
        const sheet = state.workbook.sheets.find(value => value.id === state.sheetId);
        if (!sheet) throw new Error("The clipboard worksheet is no longer available");
        if (command === "cut" && !selection.sourceRootIds.some(id => id !== sheet.root.id)) return;
        const encoded = await clipboard.encodeNativeClipboard(selection.selection);
        check();
        await clipboard.writeMindmapClipboard(encoded.selectionJson, selection.plainText, encoded.legacyTopicsJson, encoded.legacyTopicJson);
        check();
        // Rejections, timeouts and stale owners never reach source deletion.
        if (command === "cut" && latest.current.canCut?.()!==false)
          apply(captured, state, planNativeClipboardCut(state.workbook, state.ids, selection), ["剪切", "Cut"], "projection");
      } catch (reason) {
        if (ticket.current()) report(anchor, prepared, reason);
      }
    });
  }

  async function paste(): Promise<void> {
    const intent = Symbol("native-clipboard-paste");
    pasteIntent.current = intent;
    const current = () => pasteIntent.current === intent;
    let anchor: ClipboardAnchor | null = null, prepared: GraphNodeActionSnapshot | null = null;
    try {
      anchor = capture();
      if (!anchor) return;
      const captured = anchor, state = await prepare(captured, current);
      if (!state) return;
      prepared = state;
      const check = () => {
        if (!current() || !valid(captured, state)) throw new AbandonedClipboardAction();
      };
      check();
      await waitForPublicationDrain(check);
      check();
      const snapshot = await clipboard.readMindmapClipboard();
      check();
      let selection = await decodeSelection(snapshot, check);
      check();
      if (!selection && snapshot.image) {
        const edit = planNativeClipboardImage(state.workbook, state.sheetId, state.ids[0] ?? null, snapshot.image);
        if (edit) {
          apply(captured, state, edit, ["粘贴图片", "Paste Image"]);
          return;
        }
      }
      if (!selection) {
        if (snapshot.plainText === null) return;
        const topics = await clipboard.parseClipboardForest(snapshot.plainText);
        check();
        if (!topics.length) return;
        selection = nativeClipboardForest(topics);
      }
      const sheet = state.workbook.sheets.find(value => value.id === state.sheetId);
      if (!sheet) throw new Error("The clipboard worksheet is no longer available");
      const primary = state.ids[0], parentId = primary && entries(sheet).some(row => row.topic.id === primary) ? primary : null;
      // A decoded nonempty rich payload is authoritative; planner failures never fall through to image or text.
      const plan = await clipboard.planClipboardPaste(state.workbook, state.sheetId, parentId, selection);
      check();
      apply(captured, state, mergeNativeClipboardPaste(state.workbook, state.sheetId, plan), ["粘贴", "Paste"]);
    } catch (reason) {
      if (current()) report(anchor, prepared, reason);
    } finally {
      if (current()) pasteIntent.current = null;
    }
  }

  return {run: command => command === "paste" ? paste() : publish(command)};
}
