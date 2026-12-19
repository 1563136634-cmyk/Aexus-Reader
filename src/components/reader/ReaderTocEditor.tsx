import { useActiveReaderRow } from "./readerDisplay";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { confirm as confirmDialog } from "@tauri-apps/plugin-dialog";
import { ChevronDown, ChevronRight } from "lucide-react";
import type { AexusDocument, Excerpt, TocItem } from "../../types/aexus";
import { useText } from "../../store/i18n";
import { ActionMenu, type ActionItem } from "../common/ActionMenu";
import { ReaderGlyph } from "../common/ReaderGlyph";
import type { ReaderTocState } from "./readerToc";
import { activeReaderTocID, flattenReaderToc, readerTocExcerptCounts, selectedReaderTocRoots, toggleReaderTocSelection, type ReaderTocEdit, type ReaderTocRow } from "./readerTocTree";
import "./ReaderTocEditor.css";

export interface ReaderTocEditorProps {
  doc: AexusDocument; toc: ReaderTocState; page: number; excerpts: Excerpt[];
  scopeKey: string; standalone?: boolean; busy: boolean; error?: string;
  panelID?: string; labelledBy?: string;
  go: (page: number) => void; showFolds: () => void; foldControls?: ReactNode;
  onInsert: (title: string, pageIndex: number) => Promise<boolean>;
  onReset: () => Promise<boolean>;
  onApply: (edit: ReaderTocEdit, expectedItems: TocItem[]) => Promise<boolean>;
  onReorganizeChapter?: (id: string, expectedItems: TocItem[]) => Promise<boolean>;
  onToggleChapterFold?: (id: string, expectedItems: TocItem[]) => Promise<boolean>;
  onImportChapter?: (id: string, expectedItems: TocItem[]) => Promise<boolean>;
  onImportAll?: (expectedItems: TocItem[]) => Promise<boolean>;
  onOpenTocDialog?: () => void;
  onDirtyChange?: (dirty: boolean) => void;
}
type Base = { items: TocItem[]; signature: string };
type Draft = { kind: "insert"; title: string } | { kind: "rename"; id: string; title: string; originalTitle: string; base: Base };
type Menu = { kind: "toc"; anchor: DOMRect } | { kind: "row"; anchor: DOMRect; row: ReaderTocRow; base: Base };

function SelectionCircle({ selected }: { selected: boolean }) {
  // ReaderIcons.swift selectionCircleOn / Off, at the native 17pt row size.
  return <svg width="17" height="17" viewBox="0 0 100 100" aria-hidden="true" focusable="false">
    {selected ? <><circle cx="50" cy="50" r="44" fill="white" stroke="currentColor" strokeWidth={.35 * 100 / 17}/>
      <circle cx="50" cy="50" r="39" fill="#458ff4"/><path d="M20.5 52L25 47.5L40.5 63L75 28.5L79.5 33L40.5 72Z" fill="white"/></>
      : <circle cx="50" cy="50" r="39" fill="none" stroke="currentColor" strokeWidth="8.5"/>}
  </svg>;
}

export function ReaderTocEditor({ doc, toc, page, excerpts, scopeKey, standalone = false, busy, error, panelID, labelledBy, go, showFolds, foldControls, onInsert, onReset, onApply, onReorganizeChapter, onToggleChapterFold, onImportChapter, onImportAll, onOpenTocDialog, onDirtyChange }: ReaderTocEditorProps) {
  const t = useText(), list = useRef<HTMLDivElement>(null), input = useRef<HTMLInputElement>(null), menuButton = useRef<HTMLButtonElement>(null);
  const [query, setQuery] = useState(""), [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [editing, setEditing] = useState(false), [selected, setSelected] = useState<Set<string>>(new Set());
  const [selectionBase, setSelectionBase] = useState<Base | null>(null), [draft, setDraft] = useState<Draft | null>(null);
  const [menu, setMenu] = useState<Menu | null>(null), [resetConfirmation, setResetConfirmation] = useState(false);
  const [pending, setPending] = useState(false), [failure, setFailure] = useState("");
  const owned = useRef(scopeKey), alive = useRef(false), operation = useRef(0), inFlight = useRef(false);
  useLayoutEffect(() => {
    owned.current = scopeKey; alive.current = true; inFlight.current = false;
    setQuery(""); setCollapsed(new Set()); setEditing(false); setSelected(new Set()); setSelectionBase(null);
    setDraft(null); setMenu(null); setResetConfirmation(false); setPending(false); setFailure("");
    return () => { alive.current = false; operation.current++; };
  }, [scopeKey]);
  const rows = useMemo(() => flattenReaderToc(toc.items), [toc.items]);
  const rowIDs = useMemo(() => new Set(rows.map(row => row.item.id)), [rows]);
  const excerptCounts = useMemo(() => readerTocExcerptCounts(rows, excerpts, doc.id, doc.pageCount), [rows, excerpts, doc.id, doc.pageCount]);
  const signature = useMemo(() => JSON.stringify(toc.items), [toc.items]);
  const base = useMemo<Base>(() => ({ items: toc.items, signature }), [toc.items, signature]);
  const ready = toc.status === "ready", blocked = busy || pending, writable = doc.format === "pdf" && ready && !blocked;
  const activeBase = draft?.kind === "rename" ? draft.base : selectionBase;
  const changed = ready && !!activeBase && activeBase.signature !== signature;
  const roots = useMemo(() => selectedReaderTocRoots(toc.items, selected), [toc.items, selected]);
  const selectedMissing = selected.size > 0 && [...selected].some(id => !rowIDs.has(id));
  const allSelected = rows.length > 0 && selected.size === rows.length && !selectedMissing;
  const visible = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    let collapsedDepth: number | null = null;
    return rows.filter(row => {
      if (needle) return row.item.title.toLocaleLowerCase().includes(needle);
      if (collapsedDepth !== null && row.depth > collapsedDepth) return false;
      collapsedDepth = collapsed.has(row.item.id) ? row.depth : null;
      return true;
    });
  }, [rows, query, collapsed]);
  const active = useMemo(() => toc.jumpToHeading ? toc.headingID ?? rows[0]?.item.id :
    activeReaderTocID(toc.items, page, new Set(visible.map(row => row.item.id))), [toc.items, toc.jumpToHeading, toc.headingID, rows, page, visible]);
  const navigate = (item: TocItem) => toc.jumpToHeading ? toc.jumpToHeading(item) : go(item.pageIndex);
  const draftKind = draft?.kind, renameID = draft?.kind === "rename" ? draft.id : null;
  const draftDirty = draft !== null && (draft.kind === "insert" ? draft.title.trim().length > 0 : draft.title !== draft.originalTitle);
  const confirmDiscardDraft = async () => {
    if (!draftDirty) return true;
    const msg = t("当前目录项标题有未保存的编辑，继续将会放弃修改。确定继续？", "This chapter title has unsaved edits. Continuing will discard them. Continue?");
    if (isTauri()) return confirmDialog(msg, { title: t("放弃未保存的目录编辑", "Discard unsaved TOC edit"), kind: "warning", okLabel: t("放弃", "Discard"), cancelLabel: t("取消", "Cancel") });
    return window.confirm(msg);
  };
  useEffect(() => {
    onDirtyChange?.(draftDirty);
    return () => { onDirtyChange?.(false); };
  }, [draftDirty, onDirtyChange]);
  useEffect(() => { if (draftKind) input.current?.focus({ preventScroll: true }); }, [draftKind, renameID]);
  useActiveReaderRow(list, editing || draftKind ? null : active ?? null, 0);
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    list.current?.addEventListener("scroll", close);
    const element = list.current;
    return () => element?.removeEventListener("scroll", close);
  }, [menu]);

  async function run(action: () => Promise<boolean>, success?: () => void) {
    if (blocked || inFlight.current) return;
    const owner = scopeKey, id = ++operation.current;
    const current = () => alive.current && owned.current === owner && operation.current === id;
    inFlight.current = true; setPending(true); setFailure("");
    try { if (await action() && current()) success?.(); }
    catch (reason) { if (current()) setFailure(reason instanceof Error ? reason.message : String(reason)); }
    finally { if (current()) { inFlight.current = false; setPending(false); } }
  }
  const clearSelection = () => { setSelected(new Set()); setSelectionBase(null); };
  function toggle(id: string) {
    if (!writable || changed) return;
    const next = toggleReaderTocSelection(toc.items, selected, id);
    setSelected(next); setSelectionBase(next.size ? selectionBase ?? base : null);
  }
  function rename(row: ReaderTocRow, expected: Base) {
    if (!writable) return;
    void confirmDiscardDraft().then(ok => {
      if (!ok || !alive.current) return;
      setEditing(false); clearSelection(); setResetConfirmation(false);
      setDraft({ kind: "rename", id: row.item.id, title: row.item.title, originalTitle: row.item.title, base: expected });
    });
  }
  function apply(kind: "indent" | "outdent" | "delete", ids: string[], expected: Base) {
    if (!writable || !ids.length) return;
    void run(() => onApply({ kind, ids }, expected.items), clearSelection);
  }
  function submit() {
    if (!draft || !draft.title.trim() || !writable || changed) return;
    const value = draft;
    void run(() => value.kind === "rename"
      ? onApply({ kind: "rename", id: value.id, title: value.title.trim() }, value.base.items)
      : onInsert(value.title.trim(), page), () => setDraft(null));
  }
  function reviewLatest() {
    if (!ready || blocked) return;
    if (draft?.kind === "rename") {
      if (!rowIDs.has(draft.id)) { setFailure(t("此目录项已移除，标题输入已保留。请取消后选择另一项。", "This chapter was removed. Your title is preserved; cancel and choose another chapter.")); return; }
      setDraft({ ...draft, base });
    }
    if (selectionBase) {
      const existing = new Set([...selected].filter(id => rowIDs.has(id)));
      let next = new Set<string>();
      for (const root of selectedReaderTocRoots(toc.items, existing)) next = toggleReaderTocSelection(toc.items, next, root.item.id);
      setSelected(next); setSelectionBase(next.size ? base : null);
    }
    setFailure("");
  }
  function openRowMenu(row: ReaderTocRow, anchor: DOMRect) { if (!blocked) setMenu({ kind: "row", anchor, row, base }); }
  function chapterAction(action: ReaderTocEditorProps["onReorganizeChapter"], row: ReaderTocRow, expected: Base) {
    if (!action || !writable || expected.signature !== signature) return;
    void run(() => action(row.item.id, expected.items));
  }
  const chapterFolded = menu?.kind === "row" && !!doc.pdfReadingFolds?.some(fold => fold.chapterID === menu.row.item.id);
  const menuItems: ActionItem[] = menu?.kind === "toc" ? [
    { title: t("展开全部章节", "Expand all chapters"), disabled: !ready || blocked || !collapsed.size, run: () => setCollapsed(new Set()) },
    { title: t("收起全部章节", "Collapse all chapters"), disabled: !ready || blocked || !rows.length, run: () => setCollapsed(new Set(rows.filter(row => row.item.children?.length).map(row => row.item.id))) },
    { title: t("重新读取文档目录", "Reload document contents"), separatorBefore: true, disabled: blocked || toc.status === "loading", run: toc.retry },
    ...(doc.format === "pdf" ? [{ title: t("还原原始目录…", "Restore original contents…"), destructive: true, disabled: !writable, run: () => setResetConfirmation(true) }] : []),
  ] : menu?.kind === "row" ? [
    { title: t("跳转到第 " + (menu.row.item.pageIndex + 1) + (doc.format === "epub" ? " 章" : " 页"), "Go to " + (doc.format === "epub" ? "chapter " : "page ") + (menu.row.item.pageIndex + 1)), run: () => navigate(menu.row.item) },
    ...(doc.format === "pdf" ? [
      ...(onReorganizeChapter ? [{ title: t("加入重组清单", "Add chapter to reorganization"), separatorBefore: true,
        disabled: !writable || menu.base.signature !== signature, run: () => chapterAction(onReorganizeChapter, menu.row, menu.base) }] : []),
      ...(onToggleChapterFold ? [{ title: chapterFolded ? t("取消本章折叠", "Remove chapter fold") : t("折叠本章", "Fold this chapter"), destructive: chapterFolded,
        disabled: !writable || menu.base.signature !== signature, run: () => chapterAction(onToggleChapterFold, menu.row, menu.base) }] : []),
    ] : []),
    ...(!standalone && onImportChapter ? [{ title: t("将此章节转为脑图卡片", "Create a mind map card from this chapter"),
      separatorBefore: doc.format === "pdf", disabled: !ready || blocked || menu.base.signature !== signature,
      run: () => { void run(() => onImportChapter(menu.row.item.id, menu.base.items)); } }] : []),
    ...(doc.format === "pdf" ? [
      { title: t("重命名目录项", "Rename chapter"), separatorBefore: true, disabled: !writable, run: () => rename(menu.row, menu.base) },
      { title: t("增加缩进", "Indent"), disabled: !writable || menu.row.siblingIndex === 0, run: () => apply("indent", [menu.row.item.id], menu.base) },
      { title: t("减少缩进", "Outdent"), disabled: !writable || menu.row.depth === 0, run: () => apply("outdent", [menu.row.item.id], menu.base) },
      { title: t("删除目录项及子目录", "Delete chapter and descendants"), destructive: true, disabled: !writable, run: () => apply("delete", [menu.row.item.id], menu.base) },
    ] : []),
  ] : [];
  const toggleEditing = () => {
    void confirmDiscardDraft().then(ok => {
      if (!ok || !alive.current) return;
      setEditing(value => !value); clearSelection(); setDraft(null); setMenu(null); setResetConfirmation(false);
    });
  };
  const canBatch = writable && !changed && !selectedMissing && roots.length > 0;
  return <div id={panelID} className="ar-toc-editor" role="tabpanel" data-nav-tab="0" aria-labelledby={labelledBy} aria-label={labelledBy ? undefined : t("目录", "Contents")} data-toc-editing={editing} data-toc-menu-open={menu ? "" : undefined} data-standalone={standalone} aria-busy={pending}>
    <div className="ar-nav-search">
      <div className="ar-toc-search-line"><label><ReaderGlyph kind="search" size={12}/><input type="search" disabled={!ready} aria-label={t("搜索章节标题", "Search chapter titles")} placeholder={t("搜索章节标题", "Search chapter titles")} value={query} onChange={event => setQuery(event.target.value)}/></label>
        {doc.format === "pdf" && <button type="button" className="ar-toc-add" disabled={!writable} aria-expanded={draft !== null} aria-label={draft ? t("关闭目录编辑", "Close chapter editing") : t("在当前页新增目录项", "Add chapter at this page")} title={draft ? t("关闭目录编辑", "Close chapter editing") : t("在当前页 (P." + (page + 1) + ") 新增目录项", "Add chapter at page " + (page + 1))} onClick={() => {
          void confirmDiscardDraft().then(ok => {
            if (!ok || !alive.current) return;
            setEditing(false); clearSelection(); setResetConfirmation(false); setDraft(draft ? null : { kind: "insert", title: "" });
          });
        }}><ReaderGlyph kind={draft ? "close" : "plus"} size={12}/></button>}
      </div>
      {draft && <form className="ar-toc-title-form" onSubmit={event => { event.preventDefault(); submit(); }} onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) { if (event.key === "Enter") event.preventDefault(); return; }
        if (event.key === "Escape" && !blocked) {
          event.preventDefault(); event.stopPropagation();
          void confirmDiscardDraft().then(ok => { if (ok && alive.current) setDraft(null); });
        }
      }}><input ref={input} disabled={blocked} aria-label={t("章节标题", "Chapter title")} placeholder={draft.kind === "rename" ? t("输入新的章节标题…", "Enter a new chapter title…") : t("输入 P." + (page + 1) + " 章节标题…", "Enter a chapter title for page " + (page + 1) + "…")} value={draft.title} onChange={event => setDraft({ ...draft, title: event.target.value })}/>
        <button type="submit" disabled={!writable || changed || !draft.title.trim()}>{draft.kind === "rename" ? t("保存", "Save") : t("添加", "Add")}</button></form>}
    </div>
    {(error || failure || changed) && <div className="ar-toc-edit-feedback" role="alert">
      {(error || failure) && <p>{failure || error}</p>}
      {changed && <><p>{t("目录已更新。输入和选择已保留，请核对当前目录后继续。", "Contents changed. Your input and selection are preserved; review the current chapters before continuing.")}</p>
        <div><button type="button" disabled={blocked} onClick={toc.retry}>{t("重新读取", "Reload")}</button>
          <button type="button" disabled={blocked || !ready} onClick={reviewLatest}>{t("已核对，保留编辑继续", "Reviewed; keep editing")}</button></div></>}
    </div>}
    <div ref={list} className="ar-nav-list">
      {(toc.status === "idle" || toc.status === "loading") && <div className="ar-nav-empty" role="status"><ReaderGlyph kind="contents" size={24}/><p>{t("正在读取目录…", "Loading contents…")}</p></div>}
      {toc.status === "error" && <div className="ar-nav-empty" role="alert"><ReaderGlyph kind="contents" size={24}/><p>{t("未能读取目录", "Could not load contents")}</p><p>{toc.error}</p><button type="button" onClick={toc.retry}>{t("重试", "Retry")}</button></div>}
      {ready && visible.map((row, index) => {
        const { item, depth } = row;
        const count = excerptCounts.get(item.id) ?? 0;
        return <div key={item.id} className="ar-toc-row" data-active={active === item.id} style={{ paddingLeft: 6 + Math.min(12, depth) * 13 }} onContextMenu={event => {
          event.preventDefault(); event.currentTarget.querySelector<HTMLButtonElement>(".ar-toc-target")?.focus({ preventScroll: true }); openRowMenu(row, new DOMRect(event.clientX, event.clientY, 0, 0));
        }}>
          {editing && <button type="button" className="ar-toc-select" disabled={!writable || changed} aria-label={t("选择 " + item.title + " 及子目录", "Select " + item.title + " and descendants")} aria-pressed={selected.has(item.id)} data-control-id={"reader.drawer.toc.select." + item.id} onClick={() => toggle(item.id)}><SelectionCircle selected={selected.has(item.id)}/></button>}
          {item.children?.length && !query.trim() ? <button className="ar-toc-disclosure" type="button" aria-label={(collapsed.has(item.id) ? t("展开 ", "Expand ") : t("收起 ", "Collapse ")) + item.title} aria-expanded={!collapsed.has(item.id)} onClick={() => setCollapsed(previous => { const value = new Set(previous); if (value.has(item.id)) value.delete(item.id); else value.add(item.id); return value; })}>{collapsed.has(item.id) ? <ChevronRight size={10}/> : <ChevronDown size={10}/>}</button> : <span className="ar-toc-disclosure"/>}
          <button className="ar-toc-target" type="button" disabled={editing && (!writable || changed)} aria-current={active === item.id ? "location" : undefined} aria-pressed={editing ? selected.has(item.id) : undefined} aria-label={item.title + "，" + t("第 ", "page ") + (item.pageIndex + 1) + (doc.format === "epub" ? t(" 章", "") : t(" 页", ""))} title={item.title} data-toc-index={index} data-control-id={"reader.drawer.toc.item." + item.id} onClick={() => editing ? toggle(item.id) : navigate(item)} onKeyDown={event => {
            if (event.key === "ContextMenu" || event.shiftKey && event.key === "F10") { event.preventDefault(); event.stopPropagation(); openRowMenu(row, event.currentTarget.getBoundingClientRect()); }
          }}><span>{item.title}{count > 0 && <em>{count}{t(" 张卡片", " cards")}</em>}</span><small>{item.pageIndex + 1}</small></button>
        </div>;
      })}
      {ready && !visible.length && <div className="ar-nav-empty"><ReaderGlyph kind="contents" size={24}/><p>{query ? t("没有匹配的章节", "No matching chapters") : t("这份文档没有目录", "This document has no table of contents")}</p></div>}
    </div>
    <footer className="ar-nav-footer">
      {doc.format === "pdf" && <><button type="button" data-control-id="reader.drawer.toc.edit" disabled={!writable} onClick={toggleEditing}>{editing ? t("完成", "Done") : t("编辑", "Edit")}</button>{foldControls ?? <button type="button" disabled={blocked} onClick={showFolds}>{t("折叠", "Folds")}</button>}</>}
      <span>{ready ? <>{standalone ? t("共 ", "") : ""}{visible.length}{t(" 节", " chapters")}</> : toc.status === "error" ? "—" : "…"}</span>
      <button ref={menuButton} type="button" className="ar-toc-menu-trigger" data-control-id="reader.drawer.toc.actions" aria-label={t("目录操作", "Contents actions")} aria-haspopup="menu" aria-expanded={menu?.kind === "toc"} disabled={!ready || blocked} onClick={event => setMenu(menu?.kind === "toc" ? null : { kind: "toc", anchor: event.currentTarget.getBoundingClientRect() })}>{t("目录", "Contents")}<ChevronDown size={9.5}/></button>
      {((!standalone && onImportAll) || onOpenTocDialog) && <button type="button" className="ar-toc-import" data-control-id="reader.drawer.toc.import"
        title={t("目录一键生成脑图", "Generate mind map from contents")} aria-label={t("目录一键生成脑图", "Generate mind map from contents")}
        disabled={!ready || blocked} onClick={() => {
          if (onOpenTocDialog) { onOpenTocDialog(); return; }
          if (onImportAll) void run(() => onImportAll(base.items));
        }}><ReaderGlyph kind="mindMapTree" size={11}/>{t("入脑图", "To map")}</button>}
    </footer>
    {editing && <div className="ar-toc-batch" role="group" aria-label={t("目录批量编辑", "Batch chapter editing")}>
      <button type="button" disabled={!writable || changed} data-control-id="reader.drawer.toc.selectAll" onClick={() => { const next = allSelected ? new Set<string>() : new Set(rows.map(row => row.item.id)); setSelected(next); setSelectionBase(next.size ? base : null); }}>{allSelected ? t("取消全选", "Deselect all") : t("全选", "Select all")}</button>
      <span>{t("已选 ", "Selected ")}{selected.size}</span>
      <button type="button" disabled={!canBatch || roots.some(row => row.siblingIndex === 0)} aria-label={t("增加所选目录缩进", "Indent selected chapters")} data-control-id="reader.drawer.toc.indent" onClick={() => apply("indent", [...selected], selectionBase ?? base)}>{t("缩进", "Indent")}</button>
      <button type="button" disabled={!canBatch || roots.some(row => row.depth === 0)} aria-label={t("减少所选目录缩进", "Outdent selected chapters")} data-control-id="reader.drawer.toc.outdent" onClick={() => apply("outdent", [...selected], selectionBase ?? base)}>{t("反缩进", "Outdent")}</button>
      <button type="button" className="ar-toc-delete" disabled={!canBatch} aria-label={t("删除所选目录及子目录", "Delete selected chapters and descendants")} data-control-id="reader.drawer.toc.delete" onClick={() => apply("delete", [...selected], selectionBase ?? base)}><ReaderGlyph kind="trash" size={13}/></button>
    </div>}
    {resetConfirmation && <div className="ar-toc-reset-confirm" role="group" aria-label={t("还原原始目录", "Restore original contents")} onKeyDown={event => {
      if (event.key === "Escape" && !event.nativeEvent.isComposing && !blocked) { event.preventDefault(); event.stopPropagation(); setResetConfirmation(false); menuButton.current?.focus(); }
    }}><span>{t("还原原始目录？", "Restore original contents?")}</span><button type="button" autoFocus disabled={blocked} onClick={() => { setResetConfirmation(false); menuButton.current?.focus(); }}>{t("取消", "Cancel")}</button>
      <button type="button" className="ar-toc-reset-action" disabled={!writable} onClick={() => void run(onReset, () => { setResetConfirmation(false); setCollapsed(new Set()); setDraft(null); clearSelection(); menuButton.current?.focus(); })}>{t("还原", "Restore")}</button></div>}
    {menu && <ActionMenu surface="reader-toc-actions" anchor={menu.anchor} trigger={menu.kind === "toc" ? menuButton : null} items={menuItems} container={list.current?.closest<HTMLDialogElement>("dialog[open]") ?? document.body} close={() => setMenu(null)}/>}
  </div>;
}
