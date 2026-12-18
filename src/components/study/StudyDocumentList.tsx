import { useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { Check, ChevronDown, ChevronUp, X } from "lucide-react";
import { useText } from "../../store/i18n";
import { handleNativeDocumentPointerDown, wasNativeDragClickSuppressed } from "../../store/nativeFileDrag";
import { useAexusStore } from "../../store/useAexusStore";
import type { AexusDocument, StudySet } from "../../types/aexus";
import { isDarkTheme } from "../../types/themePresets";
import { DocumentCover } from "../library/ShelfItem";
import { ReaderGlyph } from "../common/ReaderGlyph";
import { Popup } from "./StudyControls";
import "./StudyDocumentList.css";

const dragType = "application/x-aexus-study-tab";

export function StudyDocumentList({ anchor, trigger, study, documents, activeID, closedIDs, onSelect, onOpenAll, onReorder, onSettings, close }: {
  anchor: DOMRect | null; trigger?: HTMLElement | null; study: StudySet; documents: AexusDocument[];
  activeID: string; closedIDs: string[]; onSelect: (id: string) => void; onOpenAll: () => void;
  onReorder: (ids: string[]) => Promise<void>; onSettings: () => void; close: () => void;
}) {
  const t = useText(), theme = useAexusStore(s => s.theme);
  const [query, setQuery] = useState(""), [managing, setManaging] = useState(false);
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const filtered = documents.filter(d => d.title.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const select = (id: string) => { onSelect(id); close(); };
  async function reorder(id: string, target: number) {
    if (busy) return;
    const ids = documents.map(d => d.id), from = ids.indexOf(id);
    if (from < 0 || target < 0 || target >= ids.length || from === target) return;
    ids.splice(from, 1); ids.splice(target, 0, id);
    setBusy(true); setError("");
    try { await onReorder(ids); }
    catch (reason) { setError(String(reason)); }
    finally { setBusy(false); }
  }
  return <Popup anchor={anchor} trigger={trigger} close={close} label={t("学习集文档", "Study set documents")} className="study-document-popup">
    <div className="study-document-list" data-dark={isDarkTheme(theme)}>
      <header><strong title={study.title}>{t("学习集：", "Study set: ")}{study.title}</strong>
        <button type="button" aria-pressed={managing} onClick={() => setManaging(v => !v)}>{managing ? t("完成", "Done") : t("管理", "Manage")}</button></header>
      <form className="study-document-search" onSubmit={event => {event.preventDefault(); if (filtered[0]) select(filtered[0].id);}}>
        <ReaderGlyph kind="search" size={13}/><input autoFocus type="search" value={query} onChange={e => setQuery(e.target.value)}
          onKeyDown={e => {if (e.key === "Enter" && (e.nativeEvent.isComposing || e.keyCode === 229)) e.preventDefault();}}
          aria-label={t("搜索学习集文档", "Search study set documents")} placeholder={t("搜索学习集文档", "Search study set documents")}/>
        {!!query && <button type="button" onClick={() => setQuery("")} aria-label={t("清除文档搜索", "Clear document search")}><X size={10}/></button>}
      </form>
      <div className="study-document-rows" style={{ height: Math.min(288, Math.max(1, filtered.length) * 36) }}>
        {!filtered.length && <p>{query.trim() ? t("没有找到匹配文档", "No matching documents") : t("学习集暂未关联文档", "No documents in this study set")}</p>}
        {filtered.map(document => {
          const index = documents.findIndex(d => d.id === document.id), active = document.id === activeID;
          const nativeRowDrag = isTauri() && !managing && !busy;
          return <div key={document.id} className="study-document-row" data-active={active} data-document-id={document.id} draggable={nativeRowDrag ? false : !busy}
            onPointerDown={nativeRowDrag ? e => handleNativeDocumentPointerDown(e, () => [document.id], { onNativeStart: close }) : undefined}
            onDragStart={nativeRowDrag ? undefined : e => {e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData(dragType, document.id);}}
            onDragOver={e => {if (!busy && e.dataTransfer.types.includes(dragType)) {e.preventDefault();e.dataTransfer.dropEffect = "move";}}}
            onDrop={e => {const id = e.dataTransfer.getData(dragType); if (id) {e.preventDefault(); void reorder(id, index);}}}>
            <button type="button" className="study-document-select" aria-current={active ? "page" : undefined} title={document.title} onClick={() => { if (wasNativeDragClickSuppressed()) return; select(document.id); }}>
              <span className="study-document-cover" aria-hidden="true"><DocumentCover doc={document}/></span>
              <span className="study-document-title">{document.title}</span>
              {closedIDs.includes(document.id) && <small className="study-document-closed">{t("已关闭", "Closed")}</small>}
              <small aria-label={Math.max(1, document.pageCount) + " " + (document.format === "epub" ? t("章", "chapters") : t("页", "pages"))}>{Math.max(1, document.pageCount)}</small>
              <Check size={13} className="study-document-check" style={{ opacity: active ? 1 : 0 }}/>
            </button>
            {managing && <div className="study-document-order">
              <button type="button" disabled={busy || index === 0} aria-label={t("前移文档", "Move document earlier")} title={t("前移文档", "Move document earlier")} onClick={() => void reorder(document.id, index - 1)}><ChevronUp size={12}/></button>
              <button type="button" disabled={busy || index === documents.length - 1} aria-label={t("后移文档", "Move document later")} title={t("后移文档", "Move document later")} onClick={() => void reorder(document.id, index + 1)}><ChevronDown size={12}/></button>
            </div>}
          </div>;
        })}
      </div>
      {error && <p role="alert">{error}</p>}
      <footer><button type="button" disabled={!closedIDs.length} onClick={onOpenAll}>{t("打开全部标签页", "Open all tabs")}</button>
        <button type="button" disabled={!activeID} aria-label={t("阅读设置", "Reader settings")} title={t("阅读设置", "Reader settings")} onClick={() => {close(); onSettings();}}><ReaderGlyph kind="gear" size={13}/></button></footer>
    </div>
  </Popup>;
}
