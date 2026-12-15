import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api } from "../../api/tauri";
import type { Sheet, SheetLayout, SkeletonKey, TopicStyle, Workbook } from "../../types/aexus";
import type { GraphCopyFormat, GraphTopicSortOrder } from "./GraphNodeContextMenu";
import { graphBranchExportSheet, planGraphNodeMutation, type GraphNodeMutation, type GraphNodeSelection } from "./GraphNodeActionPlans";
import { pngMap } from "./LiveCodeExport";
import { entries } from "./workbookEditing";
import { runClipboardPublication } from "./ClipboardPublication";

type HistoryLabel = readonly [zh: string, en: string];
export interface GraphNodeActionSnapshot extends GraphNodeSelection {
  workbook: Workbook;
  generation: number;
  revision: number | null;
  ownerKey: string;
  dbPath: string | null;
}
export interface GraphNodeActionOwner {
  read(): GraphNodeActionSnapshot;
  host(): HTMLElement | null;
  active(): boolean;
  commitInput(): Promise<boolean>;
  /** Compare the expected workbook and record exactly one owner history entry. */
  apply(before: Workbook, next: Workbook, label: HistoryLabel): boolean;
  select(ids: string[], sheet: Sheet, origin?: "recorded" | "projection"): void;
  /** Return only the active sheet's current measured layout. */
  layout(): SheetLayout | null;
  reportError(reason: unknown): void;
}
export interface GraphNodeActions {
  canPasteStyle: boolean;
  duplicate(): Promise<void>;
  copyStyle(): Promise<void>;
  pasteStyle(): Promise<void>;
  resetStyle(): Promise<void>;
  expandSubtree(): Promise<void>;
  collapseSubtree(): Promise<void>;
  expandAll(): Promise<void>;
  collapseAll(): Promise<void>;
  detachFloating(): Promise<void>;
  newSheetFromBranch(): Promise<void>;
  sortSubtopics(order: GraphTopicSortOrder): Promise<void>;
  structure(value: SkeletonKey | null): Promise<void>;
  copyAs(format: GraphCopyFormat): Promise<void>;
}

interface ActionAnchor extends GraphNodeActionSnapshot { host: HTMLElement }
interface PreparedAction { state: GraphNodeActionSnapshot; host: HTMLElement }
class AbandonedAction extends Error {}
const historyLabels: Record<GraphNodeMutation["kind"], HistoryLabel> = {
  duplicate: ["创建副本", "Duplicate"],
  pasteStyle: ["粘贴样式", "Paste Style"],
  resetStyle: ["重置样式", "Reset Style"],
  expandSubtree: ["展开全部子主题", "Expand All Subtopics"],
  collapseSubtree: ["折叠全部子主题", "Collapse All Subtopics"],
  expandAll: ["展开全部主题", "Expand All Topics"],
  collapseAll: ["折叠全部主题", "Collapse All Topics"],
  detachFloating: ["转为自由主题", "Detach to Floating Topic"],
  newSheetFromBranch: ["从分支新建工作表", "New Sheet from Branch"],
  sortSubtopics: ["排序子主题", "Sort Subtopics"],
  structure: ["更改结构", "Change Structure"],
};

/** The existing serializer always emits sheet metadata; native branch copy deliberately omits it. */
function branchCode(code: string, format: "markdown" | "mermaid"): string {
  if (format === "mermaid") return code.replace(/^(?:%% [^\n]*\n)+(?=mindmap\n)/, "");
  if (!code.startsWith("---\n")) return code;
  const end = code.indexOf("\n---\n", 4);
  return end < 0 ? code : code.slice(end + 5);
}

function observed<T>(promise: Promise<T>): Promise<T> {
  // A browser can reject write() before consuming its promised ClipboardItem data.
  void promise.catch(() => {});
  return promise;
}

/** Native canvas actions share the mounted workbook's history, selection and input-commit boundary. */
export function useGraphNodeActions(owner: GraphNodeActionOwner): GraphNodeActions {
  const latest = useRef(owner), alive = useRef(true), copiedStyle = useRef<TopicStyle | null>(null);
  const [canPasteStyle, setCanPasteStyle] = useState(false);
  useLayoutEffect(() => { latest.current = owner; });
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  function capture(): ActionAnchor | null {
    const current = latest.current, host = current.host();
    if (!alive.current || !host?.isConnected || !current.active()) return null;
    const state = current.read();
    return {...state, host, ids: [...state.ids]};
  }
  function valid(anchor: ActionAnchor, expected?: GraphNodeActionSnapshot): boolean {
    const current = latest.current;
    if (!alive.current || !anchor.host.isConnected || current.host() !== anchor.host || !current.active()) return false;
    const state = current.read();
    return state.ownerKey === anchor.ownerKey && state.dbPath === anchor.dbPath &&
      state.sheetId === anchor.sheetId && state.ids.length === anchor.ids.length &&
      state.ids.every((id, index) => id === anchor.ids[index]) &&
      (!expected || state.workbook === expected.workbook && state.generation === expected.generation && state.revision === expected.revision);
  }
  function report(anchor: ActionAnchor | null, reason: unknown, expected?: GraphNodeActionSnapshot) {
    if (!(reason instanceof AbandonedAction) && anchor && valid(anchor, expected)) latest.current.reportError(reason);
  }
  async function prepare(anchor: ActionAnchor): Promise<PreparedAction | null> {
    if (!valid(anchor)) return null;
    const before = latest.current.read();
    if (before.workbook !== anchor.workbook || before.generation !== anchor.generation) return null;
    if (!await latest.current.commitInput() || !valid(anchor)) return null;
    const state = latest.current.read();
    // Input commit may replace the book or advance storage revision; a restored
    // book with a different generation is an intervening undo/redo, not a commit.
    if (state.workbook === before.workbook && state.generation !== before.generation) return null;
    return {state, host: anchor.host};
  }
  async function run(operation: (prepared: PreparedAction) => void): Promise<void> {
    let anchor: ActionAnchor | null = null;
    try {
      anchor = capture();
      if (!anchor) return;
      const prepared = await prepare(anchor);
      if (prepared && valid(anchor, prepared.state)) operation(prepared);
    } catch (reason) { report(anchor, reason); }
  }
  function mutate(action: GraphNodeMutation): Promise<void> {
    return run(({state}) => {
      const current = latest.current, plan = planGraphNodeMutation(state.workbook, state, action, current.layout());
      if (plan.workbook === state.workbook) return;
      if (!current.apply(state.workbook, plan.workbook, historyLabels[action.kind])) throw new Error("The workbook changed before the action could be applied");
      if (plan.ids) {
        const target = plan.workbook.sheets.find(sheet => sheet.id === plan.sheetId);
        if (target) current.select(plan.ids, target, "projection");
      }
    });
  }
  function copyStyle(): Promise<void> {
    return run(({state}) => {
      const sheet = state.workbook.sheets.find(value => value.id === state.sheetId);
      const topic = sheet && entries(sheet).find(row => row.topic.id === state.ids[0])?.topic;
      if (!topic) return;
      // MindStore.copiedStyle is intentionally private to this workbook, separate from the system pasteboard.
      copiedStyle.current = structuredClone(topic.style);
      setCanPasteStyle(true);
    });
  }
  function pasteStyle(): Promise<void> {
    const style = copiedStyle.current;
    return style ? mutate({kind: "pasteStyle", style}) : Promise.resolve();
  }

  function copyAs(format: GraphCopyFormat): Promise<void> {
    return runClipboardPublication(async ticket => {
      let anchor: ActionAnchor | null = null, pendingData: Promise<unknown> | null = null;
      let preparedState: GraphNodeActionSnapshot | null = null, acceptingData = true;
      try {
        anchor = capture();
        if (!anchor) return;
        const clipboard = navigator.clipboard, rich = typeof ClipboardItem !== "undefined" && !!clipboard?.write;
        if (!clipboard || (!rich && (format === "png" || !clipboard.writeText))) {
          throw new Error("This window cannot write the requested clipboard format");
        }
        const captured = anchor;
        const checkData = () => {
          if (!acceptingData || !ticket.current() || !valid(captured, preparedState ?? undefined)) throw new AbandonedAction();
        };
        const data = observed((async () => {
          await ticket.waitForTurn();
          checkData();
          const prepared = await prepare(captured);
          if (!prepared) throw new AbandonedAction();
          preparedState = prepared.state;
          checkData();
          const {state} = prepared, sheet = state.workbook.sheets.find(value => value.id === state.sheetId);
          if (!sheet || !state.ids[0]) throw new Error("Select a topic before copying a branch");
          const branch = graphBranchExportSheet(sheet, state.ids[0]);
          let value: string | Blob;
          if (format === "png") value = await pngMap(branch, prepared.host, false, state.workbook.resources);
          else if (format === "svg") value = await api.encodeMindmapFile({...state.workbook, sheets: [branch]}, branch.id, "svg", false);
          else value = branchCode(await api.serializeMindmapCode(branch, format), format);
          checkData();
          return value;
        })());
        pendingData = data;
        if (rich) {
          const mime = format === "png" ? "image/png" : "text/plain";
          const contents: Record<string, Promise<Blob>> = {
            [mime]: observed(data.then(value => {
              checkData();
              return typeof value === "string" ? new Blob([value], {type: mime}) : value;
            })),
          };
          if (format === "svg" && typeof ClipboardItem.supports === "function" && ClipboardItem.supports("image/svg+xml")) {
            contents["image/svg+xml"] = observed(data.then(value => {
              checkData();
              return new Blob([value], {type: "image/svg+xml"});
            }));
          }
          // Begin in the original gesture; promised data waits for earlier publications.
          await clipboard.write([new ClipboardItem(contents)]);
        } else {
          const value = await data;
          checkData();
          if (typeof value !== "string") throw new Error("The clipboard format is not text");
          await clipboard.writeText(value);
        }
        checkData();
      } catch (reason) {
        acceptingData = false;
        if (ticket.current()) report(anchor, reason, preparedState ?? undefined);
      } finally {
        // A browser may reject before reading data. Cancel further preparation,
        // observe any in-flight work, and keep it inside this publication's turn.
        acceptingData = false;
        if (pendingData) await pendingData.catch(() => {});
      }
    });
  }

  return {
    canPasteStyle, copyStyle, pasteStyle, copyAs,
    duplicate: () => mutate({kind: "duplicate"}),
    resetStyle: () => mutate({kind: "resetStyle"}),
    expandSubtree: () => mutate({kind: "expandSubtree"}),
    collapseSubtree: () => mutate({kind: "collapseSubtree"}),
    expandAll: () => mutate({kind: "expandAll"}),
    collapseAll: () => mutate({kind: "collapseAll"}),
    detachFloating: () => mutate({kind: "detachFloating"}),
    newSheetFromBranch: () => mutate({kind: "newSheetFromBranch"}),
    sortSubtopics: order => mutate({kind: "sortSubtopics", order}),
    structure: value => mutate({kind: "structure", value}),
  };
}
