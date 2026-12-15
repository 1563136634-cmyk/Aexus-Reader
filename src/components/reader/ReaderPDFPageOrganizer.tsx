import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent, type ReactNode } from "react";
import { Check, ChevronDown, Copy } from "lucide-react";
import type { AexusDocument } from "../../types/aexus";
import { useText } from "../../store/i18n";
import { hasInputFocus, hasModalFocus } from "../../store/desktopCommands";
import { ActionMenu } from "../common/ActionMenu";
import { orderedReaderOrganizerSelection, readerOrganizerTabs, selectReaderOrganizerRows,
  type ReaderOrganizerRow, type ReaderOrganizerSelect, type ReaderOrganizerSelection, type ReaderOrganizerTab } from "./readerOrganizerRows";
import "./ReaderPDFPageOrganizer.css";

export type ReaderOrganizerRequest =
  | { mode: "create"; rows: readonly ReaderOrganizerRow[] }
  | { mode: "append"; targetDocumentID: string; rows: readonly ReaderOrganizerRow[] };
export interface ReaderPDFPageOrganizerProps {
  scopeKey: string;
  documentID: string;
  tab: ReaderOrganizerTab;
  rows: readonly ReaderOrganizerRow[];
  targets: readonly Pick<AexusDocument, "id" | "title">[];
  selectionModifier: "meta" | "ctrl";
  busy: boolean;
  status: "loading" | "ready" | "error";
  error?: string | null;
  unavailableReason?: string | null;
  onTabChange: (tab: ReaderOrganizerTab) => void;
  onReturn: () => void;
  onRetry?: () => void;
  onRequest?: (request: ReaderOrganizerRequest) => void;
  renderThumbnail?: (row: ReaderOrganizerRow) => ReactNode;
  onDragStart?: (event: DragEvent<HTMLElement>, rows: readonly ReaderOrganizerRow[]) => void;
  onDragEnd?: () => void;
}

const tabTitles: Record<ReaderOrganizerTab, [string, string]> = {
  toc: ["目录", "Contents"], thumbnails: ["缩略图", "Thumbnails"], bookmarks: ["书签", "Bookmarks"],
  annotations: ["标注", "Annotations"], excerpts: ["卡片", "Cards"],
};
const overscan = 4;
const initialSelection = (): ReaderOrganizerSelection => ({ captured: new Map(), anchorKey: null, focusKey: null });

export function ReaderPDFPageOrganizer(props: ReaderPDFPageOrganizerProps) {
  return <OrganizerPage key={JSON.stringify([props.scopeKey, props.documentID, props.tab])} {...props}/>;
}

function OrganizerPage(props: ReaderPDFPageOrganizerProps) {
  const { rows, tab, targets, selectionModifier, busy, status, error, unavailableReason, onRequest } = props;
  const text = useText(), id = useId();
  const tabGroup = useRef<HTMLDivElement>(null), list = useRef<HTMLDivElement>(null), appendButton = useRef<HTMLButtonElement>(null);
  const [selection, setSelection] = useState(initialSelection);
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const [viewport, setViewport] = useState({ top: 0, height: 0 });
  const rowHeight = tab === "thumbnails" ? 52 : 30;
  const ready = status === "ready", canUse = ready && !busy && !unavailableReason;
  const selected = useMemo(() => orderedReaderOrganizerSelection(rows, selection), [rows, selection]);
  const canRequest = canUse && !!selected.length && !!onRequest;
  const canAppend = canRequest && targets.length > 0;
  const draggable = canUse && !!props.onDragStart;
  const apple = selectionModifier === "meta";
  const modified = (event: { metaKey: boolean; ctrlKey: boolean }) =>
    apple ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  const focused = useMemo(() => Math.max(0, rows.findIndex(row => row.key === selection.focusKey)), [rows, selection.focusKey]);
  const first = Math.max(0, Math.floor(viewport.top / rowHeight) - overscan);
  const end = Math.min(rows.length, Math.ceil((viewport.top + viewport.height) / rowHeight) + overscan);
  const indices = Array.from({ length: Math.max(0, end - first) }, (_, i) => first + i);
  // Keep the list's aria-activedescendant mounted when scrolling away from the keyboard cursor.
  if (rows.length && (focused < first || focused >= end)) indices.push(focused);

  useLayoutEffect(() => {
    tabGroup.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus({ preventScroll: true });
  }, []);
  useLayoutEffect(() => {
    if (!canAppend) setAnchor(null);
  }, [canAppend]);
  useLayoutEffect(() => {
    if (!ready) return;
    const keys = new Set(rows.map(row => row.key));
    setSelection(old => {
      const anchorKey = old.anchorKey && keys.has(old.anchorKey) ? old.anchorKey : null;
      const focusKey = old.focusKey && keys.has(old.focusKey) ? old.focusKey : null;
      const captured = new Map([...old.captured].filter(([key]) => keys.has(key)));
      return captured.size === old.captured.size && anchorKey === old.anchorKey && focusKey === old.focusKey
        ? old : { captured, anchorKey, focusKey };
    });
  }, [ready, rows]);
  useLayoutEffect(() => {
    const node = list.current;
    if (!node) return;
    const measure = () => setViewport({ top: node.scrollTop, height: node.clientHeight });
    const observer = new ResizeObserver(measure);
    observer.observe(node); measure();
    return () => observer.disconnect();
  }, [ready, rows.length]);

  function choose(index: number, how: ReaderOrganizerSelect) {
    if (busy || !ready || !rows[index]) return;
    setSelection(old => selectReaderOrganizerRows(rows, old, rows[index].key, how));
    const node = list.current;
    if (!node) return;
    node.focus({ preventScroll: true });
    const top = index * rowHeight, bottom = top + rowHeight;
    if (top < node.scrollTop) node.scrollTop = top;
    else if (bottom > node.scrollTop + node.clientHeight) node.scrollTop = bottom - node.clientHeight;
  }
  function tableKey(event: KeyboardEvent<HTMLDivElement>) {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || event.altKey) return;
    const mod = modified(event);
    if ((event.ctrlKey || event.metaKey) && !mod) return;
    const step = Math.max(1, Math.floor(event.currentTarget.clientHeight / rowHeight));
    const moves: Partial<Record<string, number>> = {
      ArrowDown: selection.focusKey === null ? 0 : focused + 1,
      ArrowUp: selection.focusKey === null ? rows.length - 1 : focused - 1,
      Home: 0, End: rows.length - 1, PageDown: focused + step, PageUp: focused - step,
    };
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") { event.stopPropagation(); return; }
    const next = moves[event.key];
    const all = mod && !event.shiftKey && event.key.toLowerCase() === "a";
    if (next === undefined && !all && event.key !== " ") return;
    event.preventDefault(); event.stopPropagation();
    if (all) { if (!event.repeat) choose(focused, "all"); return; }
    if (event.key === " " && event.repeat) return;
    const index = Math.max(0, Math.min(rows.length - 1, next ?? focused));
    choose(index, event.shiftKey ? mod ? "extend-add" : "extend" : event.key === " " ? "toggle" : mod ? "focus" : "replace");
  }
  const selectAllRef = useRef<() => void>(() => {});
  selectAllRef.current = () => {
    if (busy || !rows.length || !list.current?.offsetWidth || hasModalFocus() || hasInputFocus()) return;
    choose(focused, "all");
  };
  useEffect(() => {
    const onMenu = (event: Event) => {
      if ((event as CustomEvent<string>).detail !== "edit.select_all") return;
      selectAllRef.current();
    };
    window.addEventListener("aexus-menu-action", onMenu);
    return () => window.removeEventListener("aexus-menu-action", onMenu);
  }, []);
  function create() {
    if (canRequest) onRequest?.({ mode: "create", rows: selected });
  }
  function organizerKey(event: KeyboardEvent<HTMLElement>) {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229
      || event.altKey || event.shiftKey || (event.target as Element).closest('[role="menu"],dialog,input,textarea,select,[contenteditable]')) return;
    const close = event.key === "Escape" && !event.metaKey && !event.ctrlKey;
    if (!close && !(event.key === "Enter" && modified(event))) return;
    event.preventDefault(); event.stopPropagation();
    if (event.repeat || busy) return;
    if (anchor) { setAnchor(null); return; }
    if (close) props.onReturn(); else create();
  }
  function tabKey(event: KeyboardEvent<HTMLDivElement>) {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229
      || event.altKey || event.shiftKey || event.ctrlKey || event.metaKey) return;
    const offset = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
    if (!offset && event.key !== "Home" && event.key !== "End") return;
    event.preventDefault(); event.stopPropagation();
    const count = readerOrganizerTabs.length;
    const index = event.key === "Home" ? 0 : event.key === "End" ? count - 1
      : (readerOrganizerTabs.indexOf(tab) + offset + count) % count;
    if (!busy) props.onTabChange(readerOrganizerTabs[index]);
  }
  function option(index: number) {
    const row = rows[index], chosen = selection.captured.has(row.key);
    return <div key={row.key} id={id + "-row-" + index} role="option" aria-selected={chosen}
      aria-setsize={rows.length} aria-posinset={index + 1} data-organizer-row={row.key}
      data-focused={index === focused} data-odd={index % 2 === 1} className="ar-organizer-row"
      style={{ top: index * rowHeight, height: rowHeight, paddingInlineStart: 8 + row.depth * 14 }}
      draggable={draggable} onDragStart={event => {
        if (!draggable || !props.onDragStart) { event.preventDefault(); return; }
        props.onDragStart(event, chosen ? selected : [structuredClone(row)]);
      }} onDragEnd={props.onDragEnd}
      onClick={event => choose(index, event.shiftKey ? modified(event) ? "extend-add" : "extend" : modified(event) ? "toggle" : "replace")}>
      <span className="ar-organizer-mark" aria-hidden="true">{chosen && <Check size={14}/>}</span>
      {tab === "thumbnails" && <span className="ar-organizer-thumb" aria-hidden="true">{props.renderThumbnail?.(row)}</span>}
      <span className="ar-organizer-title" title={row.title}>{row.title}</span>
      {tab !== "thumbnails" && <span className="ar-organizer-page">{text("第 " + (row.pageIndex + 1) + " 页", "Page " + (row.pageIndex + 1))}</span>}
    </div>;
  }

  const hint = apple ? text("按住 ⌘ 或 ⇧ 多选，可拖到标签页或 ＋。", "Hold ⌘ or Shift to select. Drag to a tab or +.")
    : text("按住 Ctrl 或 Shift 多选，可拖到标签页或 ＋。", "Hold Ctrl or Shift to select. Drag to a tab or +.");
  return <section className="ar-organizer" aria-labelledby={id + "-heading"} data-organizer-document={props.documentID}
    data-organizer-tab={tab} aria-busy={busy || status === "loading"} onKeyDown={organizerKey}>
    <header><strong id={id + "-heading"}>{text("重组书页", "Organize pages")}</strong>
      <button type="button" data-control-id="reader.organizer.close" disabled={busy} onClick={props.onReturn}>
        {text("返回阅读", "Back to reading")}</button></header>
    <div ref={tabGroup} className="ar-organizer-tabs" role="tablist" aria-label={text("来源", "Source")} onKeyDown={tabKey}>
      {readerOrganizerTabs.map(item => <button type="button" key={item} id={id + "-" + item} role="tab"
        aria-selected={item === tab} aria-controls={item === tab ? id + "-panel" : undefined}
        tabIndex={item === tab ? 0 : -1} disabled={busy} onClick={() => props.onTabChange(item)}>{text(...tabTitles[item])}</button>)}
    </div>
    <div id={id + "-panel"} role="tabpanel" aria-labelledby={id + "-" + tab} className="ar-organizer-panel">
      {status === "loading" ? <p role="status">{text("正在读取…", "Loading…")}</p>
        : status === "error" ? <div role="alert">{error || text("读取失败", "Unable to load items")}
          {props.onRetry && <button type="button" disabled={busy} onClick={props.onRetry}>{text("重试", "Retry")}</button>}</div>
        : !rows.length ? <div className="ar-organizer-empty"><Copy size={32} aria-hidden="true"/>{text("没有可选项目", "No items to select")}</div>
        : <div ref={list} role="listbox" className="ar-organizer-list" data-control-id="reader.organizer.table"
          aria-label={text("可拖到文档标签的书页项目", "Pages to drag to document tabs")} aria-multiselectable="true"
          aria-activedescendant={id + "-row-" + focused} aria-disabled={busy} tabIndex={0} onKeyDown={tableKey}
          onScroll={event => setViewport({ top: event.currentTarget.scrollTop, height: event.currentTarget.clientHeight })}
          onClick={event => { if (!busy && event.target === event.currentTarget) setSelection(initialSelection()); }}>
          <div className="ar-organizer-space" style={{ height: rows.length * rowHeight }}>{indices.map(option)}</div>
        </div>}
    </div>
    <footer>
      <span role="status">{unavailableReason || (selected.length
        ? text("已选 " + selected.length + " 项", selected.length + " selected") : hint)}</span>
      <button ref={appendButton} type="button" disabled={!canAppend} aria-haspopup="menu" aria-expanded={!!anchor && canAppend}
        onClick={event => { const bounds = event.currentTarget.getBoundingClientRect(); setAnchor(previous => previous ? null : bounds); }}>
        {text("追加到标签页", "Append to tab")}<ChevronDown size={12} aria-hidden="true"/></button>
      <button type="button" data-control-id="reader.organizer.create" disabled={!canRequest} onClick={create}>
        {text("新建重组文档", "Create document")}</button>
    </footer>
    {anchor && canAppend && <ActionMenu anchor={anchor} trigger={appendButton} close={() => setAnchor(null)}
      items={targets.map(target => ({ title: target.title, actionKey: target.id,
        run: () => onRequest?.({ mode: "append", targetDocumentID: target.id, rows: selected }) }))}/>}
  </section>;
}
