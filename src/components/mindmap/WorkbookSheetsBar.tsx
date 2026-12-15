import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { DragEvent, KeyboardEvent } from "react";
import { Check, ChevronDown, PanelsTopLeft, Plus } from "lucide-react";
import { useText } from "../../store/i18n";
import { canUseNativeContextMenu, showNativeContextMenu, type NativeMenuSpec } from "../../api/nativeContextMenu";
import type { Sheet, Workbook } from "../../types/aexus";
import "./WorkbookSheetsBar.css";

export interface WorkbookSheetsBarProps {
  book: Workbook;
  activeSheetId: string;
  topicCount: number;
  wordCount: number;
  listOpen: boolean;
  onListOpen(open: boolean): void;
  onSelect(sheet: Sheet): void | Promise<void>;
  onAdd(): void | Promise<void>;
  commitInput(): boolean | Promise<boolean>;
  applyPlan(before: Workbook, after: Workbook, activeSheetId: string): boolean | Promise<boolean>;
  onError(message: string): void;
}

const sheetDrag = "application/x-aexus-workbook-sheet";
const localized: Record<string, string> = {"Mixed structures":"混合结构", "Welcome":"欢迎", "Main Map":"主导图"};

export function WorkbookSheetsBar(props: WorkbookSheetsBarProps) {
  const t = useText();
  const latest = useRef(props);
  latest.current = props;
  const strip = useRef<HTMLDivElement>(null), footer = useRef<HTMLElement>(null);
  const popover = useRef<HTMLElement>(null), opener = useRef<HTMLElement | null>(null);
  const drag = useRef<{book: Workbook; id: string} | null>(null);
  const [target, setTarget] = useState<{id: string; left: number} | null>(null);
  const [dropId, setDropId] = useState("");
  const [renaming, setRenaming] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const edit = useRef<{id: string; title: string} | null>(null);
  const composing = useRef(false);
  const orderedIds = JSON.stringify(props.book.sheets.map(s => s.id));
  const name = (s: Sheet) => s.title ? t(localized[s.title] ?? s.title, s.title) : t("未命名工作表","Untitled Sheet");

  useLayoutEffect(() => {
    const el = strip.current;
    const active = el?.querySelector<HTMLElement>("[data-sheet-active=true]");
    if (!el || !active) return;
    const rect = active.getBoundingClientRect(), frame = el.getBoundingClientRect();
    el.scrollLeft += rect.left - frame.left + (rect.width - frame.width) / 2;
  }, [orderedIds, props.activeSheetId]);

  useEffect(() => {
    if (!props.listOpen) { setTarget(null); return; }
    const first = popover.current?.querySelector<HTMLButtonElement>("button[aria-current=true],button");
    first?.focus({preventScroll:true});
    const onOutside = (event: PointerEvent) => {
      const node = event.target;
      if (!(node instanceof Node)) return;
      if (popover.current?.contains(node) || footer.current?.contains(node)) return;
      latest.current.onListOpen(false);
      setTarget(null);
    };
    document.addEventListener("pointerdown", onOutside, true);
    return () => document.removeEventListener("pointerdown", onOutside, true);
  }, [props.listOpen, target?.id]);

  useEffect(() => {
    if (renaming && !latest.current.book.sheets.some(s => s.id === renaming)) {
      edit.current = null;
      composing.current = false;
      setRenaming(null);
    }
  }, [renaming, orderedIds]);

  function report(error: unknown) {
    latest.current.onError(error instanceof Error ? error.message : String(error));
  }
  function act(action: () => void | Promise<void>) {
    void Promise.resolve().then(action).catch(report);
  }
  function close(restore = false) {
    latest.current.onListOpen(false);
    setTarget(null);
    if (restore) opener.current?.focus({preventScroll:true});
  }
  async function apply(before: Workbook, sheets: Sheet[], current: string) {
    const active = sheets.find(s => s.id === current);
    if (!active || latest.current.book !== before) throw new Error(t("工作簿已更改，请重试。","The workbook changed. Try again."));
    const metadata = current === latest.current.activeSheetId ? before.metadata :
      {...before.metadata, activeSheetId:active.foreignID ?? active.id};
    if (!await latest.current.applyPlan(before, {...before, sheets, metadata}, current)) {
      throw new Error(t("工作簿已更改，请重试。","The workbook changed. Try again."));
    }
  }
  async function prepare() {
    const element = footer.current;
    if (composing.current || !element || !await latest.current.commitInput()) return false;
    return element === footer.current && element.isConnected;
  }
  async function selectSheet(id: string) {
    close();
    if (!await prepare()) return;
    const p = latest.current, s = p.book.sheets.find(item => item.id === id);
    if (s && s.id !== p.activeSheetId) await p.onSelect(s);
  }
  async function add() {
    close();
    if (await prepare()) await latest.current.onAdd();
  }
  async function startRename(id: string) {
    close();
    if (!await prepare()) return;
    const s = latest.current.book.sheets.find(item => item.id === id);
    if (!s) return;
    edit.current = {id, title:s.title};
    composing.current = false;
    setDraft(s.title);
    setRenaming(id);
  }
  function finishRename(value: string, cancel = false) {
    const owner = edit.current;
    if (!owner || composing.current) return;
    edit.current = null;
    setRenaming(null);
    const title = value.trim();
    if (cancel || !title || owner.title === title) return;
    const p = latest.current, before = p.book;
    if (before.sheets.find(s => s.id === owner.id)?.title !== owner.title) {
      report(t("工作表名称已更改，请重试。","The sheet name changed. Try again."));
      return;
    }
    void apply(before, before.sheets.map(s => s.id === owner.id ? {...s,title} : s), p.activeSheetId).catch(report);
  }
  async function remove(id: string) {
    close();
    if (!await prepare()) return;
    const p = latest.current, before = p.book;
    const i = before.sheets.findIndex(s => s.id === id);
    if (i < 0 || before.sheets.length < 2) return;
    const sheets = before.sheets.filter(s => s.id !== id);
    const active = p.activeSheetId === id ? sheets[Math.min(i, sheets.length - 1)].id : p.activeSheetId;
    await apply(before, sheets, active);
  }
  async function move(id: string, destination: string, origin?: Workbook) {
    close();
    if (!await prepare()) return;
    const p = latest.current, before = p.book;
    if (origin && before !== origin) throw new Error(t("工作簿在拖动期间已更改。","The workbook changed during the drag."));
    const sheets = [...before.sheets], from = sheets.findIndex(s => s.id === id), to = sheets.findIndex(s => s.id === destination);
    if (from < 0 || to < 0 || from === to) return;
    sheets.splice(to, 0, sheets.splice(from, 1)[0]);
    await apply(before, sheets, p.activeSheetId);
  }
  function acceptDrop(event: DragEvent, id: string) {
    const source = drag.current;
    if (!source || source.id === id || !event.dataTransfer.types.includes(sheetDrag)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    if (event.type === "dragover") { setDropId(id); return; }
    drag.current = null;
    setDropId("");
    if (event.dataTransfer.getData(sheetDrag) === source.id) act(() => move(source.id, id, source.book));
  }
  function showActions(s: Sheet, anchor: HTMLElement, fromContextMenu = false) {
    const host = footer.current?.parentElement;
    if (!host) return;
    opener.current = anchor;
    if (canUseNativeContextMenu()) {
      const sheetList = latest.current.book.sheets;
      const idx = sheetList.findIndex(item => item.id === s.id);
      const specs: NativeMenuSpec[] = [
        { kind: "item", id: "rename", label: t("重命名", "Rename"), enabled: true },
        { kind: "separator" },
        { kind: "item", id: "left", label: t("向左移动", "Move Left"), enabled: idx > 0 },
        { kind: "item", id: "right", label: t("向右移动", "Move Right"), enabled: idx >= 0 && idx < sheetList.length - 1 },
        { kind: "separator" },
        { kind: "item", id: "delete", label: t("删除工作表", "Delete Sheet"), enabled: sheetList.length >= 2 },
      ];
      const rect = anchor.getBoundingClientRect();
      const at = fromContextMenu ? null : { x: rect.left, y: rect.top };
      void showNativeContextMenu(specs, at).then(result => {
        if (!result.handled) {
          const left = Math.max(4, Math.min(host.clientWidth - 200, rect.left - host.getBoundingClientRect().left));
          setTarget({ id: s.id, left });
          props.onListOpen(true);
          return;
        }
        if (result.selectedId === "rename") act(() => startRename(s.id));
        else if (result.selectedId === "left" && idx > 0) act(() => move(s.id, sheetList[idx - 1].id));
        else if (result.selectedId === "right" && idx >= 0 && idx < sheetList.length - 1) act(() => move(s.id, sheetList[idx + 1].id));
        else if (result.selectedId === "delete") act(() => remove(s.id));
      });
      return;
    }
    const left = Math.max(4, Math.min(host.clientWidth - 200, anchor.getBoundingClientRect().left - host.getBoundingClientRect().left));
    setTarget({id:s.id,left});
    props.onListOpen(true);
  }
  function menuKeys(e: KeyboardEvent<HTMLElement>) {
    if (e.key === "Escape") {e.preventDefault();e.stopPropagation();close(true);return;}
    if (!["ArrowDown","ArrowUp","Home","End"].includes(e.key)) return;
    const buttons = [...e.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
    if (!buttons.length) return;
    e.preventDefault();e.stopPropagation();
    const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next = e.key === "Home" ? 0 : e.key === "End" ? buttons.length - 1 :
      (i + (e.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
    buttons[next].focus();
  }
  const sheets = props.book.sheets;
  const i = sheets.findIndex(s => s.id === (target?.id ?? props.activeSheetId)), current = sheets[i];
  return <>
    {props.listOpen && <>
      <div className="mm-dismiss" onClick={() => close(true)}/>
      <section ref={popover} className="mm-menu mm-sheet-menu wsb-menu" role="menu" aria-label={t("工作表","Sheets")}
        style={target ? {left:target.left} : undefined} onKeyDown={menuKeys}>
        {!target && <><header>{t("工作表","Sheets")}</header><div className="wsb-list">
          {sheets.map(s => <button key={s.id} role="menuitemradio" aria-checked={s.id === props.activeSheetId}
            aria-current={s.id === props.activeSheetId} onClick={() => act(() => selectSheet(s.id))}>
            <PanelsTopLeft size={14}/><span>{name(s)}</span>{s.id === props.activeSheetId && <Check size={13}/>}</button>)}
        </div><hr/><button role="menuitem" onClick={() => act(add)}>{t("新建工作表","New sheet")}</button></>}
        {current && <>
          <button role="menuitem" onClick={() => act(() => startRename(current.id))}>{t("重命名","Rename")}</button>
          {target && <><button role="menuitem" disabled={i === 0} onClick={() => act(() => move(current.id,sheets[i-1].id))}>{t("向左移动","Move Left")}</button>
            <button role="menuitem" disabled={i === sheets.length - 1} onClick={() => act(() => move(current.id,sheets[i+1].id))}>{t("向右移动","Move Right")}</button></>}
          <hr/><button role="menuitem" disabled={sheets.length < 2} onClick={() => act(() => remove(current.id))}>{t("删除工作表","Delete Sheet")}</button>
        </>}
      </section>
    </>}
    <footer className="mm-sheetbar wsb-bar" ref={footer} aria-label={t("工作表","Sheets")}>
      <button type="button" className="wsb-icon" data-sheet-action="list" aria-label={t("工作表列表","Sheet list")} title={t("工作表","Sheets")}
        aria-expanded={props.listOpen && !target} aria-haspopup="menu" onClick={e => {opener.current=e.currentTarget;setTarget(null);props.onListOpen(!props.listOpen || !!target);}}>
        <PanelsTopLeft size={15}/></button>
      <span className="wsb-divider" aria-hidden="true"/>
      <div className="wsb-strip" ref={strip} data-many={sheets.length > 3}>
        {sheets.map(s => <span key={s.id} className="wsb-tab" data-sheet-id={s.id} data-sheet-active={s.id === props.activeSheetId}
          data-over={s.id === dropId} data-edit={s.id === renaming} onDragOver={e => acceptDrop(e,s.id)}
          onDragLeave={e => {if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropId("");}} onDrop={e => acceptDrop(e,s.id)}>
          {renaming === s.id ? <input autoFocus aria-label={t("工作表名称","Sheet name")} value={draft}
            onChange={e => setDraft(e.target.value)} onFocus={e => e.currentTarget.select()} onCompositionStart={() => {composing.current=true;}}
            onCompositionEnd={e => {composing.current=false;if (document.activeElement !== e.currentTarget) finishRename(e.currentTarget.value);}}
            onBlur={e => finishRename(e.currentTarget.value)} onKeyDown={e => {
              if (e.nativeEvent.isComposing || composing.current || e.nativeEvent.keyCode === 229) {e.stopPropagation();return;}
              if (e.key === "Enter" || e.key === "Escape") {e.preventDefault();e.stopPropagation();finishRename(e.currentTarget.value,e.key === "Escape");}
            }}/> : <>
            <button type="button" className="wsb-name" title={name(s)} aria-label={name(s)} aria-current={s.id === props.activeSheetId}
              draggable onDragStart={e => {drag.current={book:props.book,id:s.id};e.dataTransfer.effectAllowed="move";e.dataTransfer.setData(sheetDrag,s.id);}}
              onDragEnd={() => {drag.current=null;setDropId("");}} onClick={() => {if (s.id !== props.activeSheetId) act(() => selectSheet(s.id));}}
              onDoubleClick={() => act(() => startRename(s.id))}
              onContextMenu={e => {e.preventDefault();showActions(s,e.currentTarget,true);}}>{name(s)}</button>
            <button type="button" className="wsb-chevron" aria-label={t(name(s)+" 的操作","Actions for "+name(s))}
              aria-haspopup="menu" aria-expanded={props.listOpen && target?.id === s.id} title={t("工作表操作","Sheet actions")}
              onClick={e => showActions(s,e.currentTarget)}><ChevronDown size={10}/></button>
          </>}
        </span>)}
      </div>
      <button type="button" className="wsb-icon" data-sheet-action="add" aria-label={t("新建工作表","New sheet")}
        title={t("新建空白工作表","New Blank Sheet")} onClick={() => act(add)}><Plus size={15}/></button>
      <small>{props.topicCount} {t("个主题",props.topicCount === 1 ? "topic" : "topics")} · {props.wordCount} {t("字",props.wordCount === 1 ? "word" : "words")}</small>
    </footer>
  </>;
}
