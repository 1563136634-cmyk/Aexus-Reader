import { useEffect, useRef, useState } from "react";
import { BookOpen, Check, FileText, FolderOpen, Image, Play, Search, Upload, X } from "lucide-react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { isTauri } from "@tauri-apps/api/core";
import { confirm as confirmDialog } from "@tauri-apps/plugin-dialog";
import { api } from "../../api/tauri";
import { invalidateEpubAssetCache } from "../../api/epubAssetCache";
import { waitForReaderWrites } from "./readerPersistence";
import { canUseNativeContextMenu, showNativeContextMenu } from "../../api/nativeContextMenu";
import { canLeaveReader, markNotebookDeleted } from "../../store/useNotebookSession";
import { handleNativeDocumentPointerDown, wasNativeDragClickSuppressed } from "../../store/nativeFileDrag";
import { useAexusStore } from "../../store/useAexusStore";
import type { AexusDocument, CategoryFolder } from "../../types/aexus";

export function DocumentIcon({ doc }: { doc: AexusDocument }) {
  const [failed, setFailed] = useState<string | null>(null);
  const path = doc.coverImagePath;
  const canLoad = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
  if (path && failed !== path && canLoad) {
    return <img className="doc-cover-icon" src={convertFileSrc(path)} alt="" draggable={false} onError={() => setFailed(path)} />;
  }
  const Icon = doc.format === "epub" ? BookOpen : doc.format === "media" ? Play : doc.format === "image" ? Image : FileText;
  return <Icon size={16} aria-hidden="true" />;
}

interface Props {
  kind: "sidebar" | "picker";
  docs: AexusDocument[];
  folders: CategoryFolder[];
  current: string;
  openIds: string[];
  importing: boolean;
  onOpen: (id: string) => void;
  onCloseTab?: (id: string) => void | Promise<void>;
  onImport: () => void;
  onClose: () => void;
  translate: (zh: string, en: string) => string;
}

export function DocumentBrowser({ kind, docs, folders, current, openIds, importing, onOpen, onCloseTab, onImport, onClose, translate: t }: Props) {
  const [query, setQuery] = useState("");
  const [folder, setFolder] = useState("");
  const [scope, setScope] = useState<"all" | "open">("all");
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = dialog.current;
    if (kind === "picker") el?.showModal();
    return () => el?.close();
  }, [kind]);
  const parents = new Map(folders.map(f => [f.id, f.parentID]));
  const visible = docs.filter(doc => {
    if (kind === "sidebar" && scope === "open" && !openIds.includes(doc.id)) return false;
    if (!doc.title.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())) return false;
    if (!folder) return true;
    let ancestor = doc.folderID;
    const seen = new Set<string>();
    while (ancestor && !seen.has(ancestor)) {
      if (ancestor === folder) return true;
      seen.add(ancestor);
      ancestor = parents.get(ancestor);
    }
    return false;
  });
  const picker = kind === "picker";
  const searchLabel = picker ? t("搜索文档","Search documents") : t("搜索文档名称","Search document titles");
  const title = picker ? t("打开文档", "Open document") : t("文档库", "Document library");
  const openDocContextMenu = (doc: AexusDocument) => {
    if (!canUseNativeContextMenu()) return;
    const isOpen = openIds.includes(doc.id);
    const mac = useAexusStore.getState().platform === "macos";
    void showNativeContextMenu([
      { kind: "item", id: "open", label: t("打开文档", "Open Document") },
      ...(isOpen && onCloseTab ? [{ kind: "item" as const, id: "close-tab", label: t("关闭标签页", "Close Tab") }] : []),
      { kind: "item", id: "reveal", label: mac ? t("在访达中显示原文件", "Reveal in Finder") : t("在文件资源管理器中显示原文件", "Reveal in File Explorer") },
      { kind: "separator" },
      { kind: "item", id: "trash", label: t("移入回收站", "Move to Trash") },
      { kind: "item", id: "delete", label: t("直接删除…", "Delete Permanently…") },
    ], null).then(res => {
      if (!res.handled || !res.selectedId) return;
      const st = useAexusStore.getState();
      if (res.selectedId === "open") onOpen(doc.id);
      else if (res.selectedId === "close-tab") onCloseTab?.(doc.id);
      else if (res.selectedId === "reveal") void api.revealDocumentSource(doc.id).catch(err => st.showToast(String(err)));
      else if (res.selectedId === "trash") {
        if (doc.id === current && !canLeaveReader()) return;
        const performTrash = async () => {
          window.dispatchEvent(new Event("aexus-flush-position"));
          await waitForReaderWrites(doc.id).catch(() => {});
          await api.deleteDocument(doc.id);
          window.dispatchEvent(new CustomEvent("aexus-drop-position", { detail: { documentID: doc.id } }));
          if (doc.id === current) markNotebookDeleted("document", doc.id);
          invalidateEpubAssetCache(doc.id);
          if (isOpen) await onCloseTab?.(doc.id);
          await st.refreshLibrary();
        };
        void performTrash().catch(err => st.showToast(String(err)));
      } else if (res.selectedId === "delete") {
        if (doc.id === current && !canLeaveReader()) return;
        const msg = t(`确定永久删除「${doc.title}」吗？此操作无法撤销。`, `Permanently delete "${doc.title}"? This cannot be undone.`);
        void (isTauri() ? confirmDialog(msg, { title: t("永久删除文档", "Delete Document"), kind: "warning", okLabel: t("删除", "Delete"), cancelLabel: t("取消", "Cancel") }) : Promise.resolve(window.confirm(msg)))
          .then(async ok => {
            if (!ok) return;
            if (doc.id === current && !canLeaveReader()) return;
            window.dispatchEvent(new Event("aexus-flush-position"));
            await waitForReaderWrites(doc.id).catch(() => {});
            await api.deleteDocument(doc.id, true);
            window.dispatchEvent(new CustomEvent("aexus-drop-position", { detail: { documentID: doc.id } }));
            if (doc.id === current) markNotebookDeleted("document", doc.id);
            invalidateEpubAssetCache(doc.id);
            if (isOpen) await onCloseTab?.(doc.id);
            await st.refreshLibrary();
          })
          .catch(err => st.showToast(String(err)));
      }
    });
  };
  const content = <>
    <header><strong>{title}</strong><button type="button" className="doc-icon" aria-label={t("关闭", "Close")} onClick={onClose}><X size={15} /></button></header>
    {kind === "sidebar" && <div className="study-segments" style={{ margin: "0 10px 6px" }} role="tablist">
      <button type="button" role="tab" aria-pressed={scope === "all"} onClick={() => setScope("all")}>{t("全部", "All")} {docs.length}</button>
      <button type="button" role="tab" aria-pressed={scope === "open"} onClick={() => setScope("open")}>{t("已打开", "Open")} {openIds.length}</button>
    </div>}
    <div className="doc-browser-controls">
      <label><Search size={14} /><input autoFocus={kind === "picker"} type="search" value={query}
        aria-label={searchLabel} placeholder={searchLabel}
        onChange={e => setQuery(e.target.value)} onKeyDown={e => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229 && visible[0]) onOpen(visible[0].id);
        }} /></label>
      {!picker && folders.length > 0 && <label><FolderOpen size={14} /><select aria-label={t("文档文件夹", "Document folder")} value={folder} onChange={e => setFolder(e.target.value)}>
        <option value="">{t("全部文件夹", "All folders")}</option>
        {folders.map(f => <option key={f.id} value={f.id}>{f.name}</option>)}
      </select></label>}
    </div>
    <div className="doc-browser-list">{visible.map(doc => <button key={doc.id} type="button" onClick={() => { if (wasNativeDragClickSuppressed()) return; onOpen(doc.id); }}
      onPointerDown={e => handleNativeDocumentPointerDown(e, () => [doc.id], picker ? { onNativeStart: onClose } : undefined)}
      onContextMenu={e => { e.preventDefault(); openDocContextMenu(doc); }}
      className={doc.id === current ? "selected" : ""} aria-current={doc.id === current ? "page" : undefined}>
      <DocumentIcon doc={doc} />
      <span><strong title={doc.title}>{doc.title}</strong>{!picker&&<small>{doc.format.toUpperCase()}{doc.format !== "media" && doc.pageCount > 0 && (" · " + doc.pageCount + " " + (doc.format === "epub" ? t("章", "chapters") : t("页", "pages")))}{openIds.includes(doc.id) && " · " + t("已打开", "Open")}</small>}</span>
      {(picker?openIds.includes(doc.id):doc.id===current)&&<Check size={12} color="var(--accent)"/>}
    </button>)}{!visible.length && <p>{t("没有匹配的文档", "No matching documents")}</p>}</div>
    <footer><button type="button" disabled={importing} onClick={()=>{if(picker)onClose();onImport();}}><Upload size={14} />{importing ? t("正在导入…", "Importing…") : t("从文件导入…", "Import files…")}</button></footer>
  </>;
  return picker
    ? <dialog ref={dialog} aria-label={title} className="doc-browser doc-picker" onCancel={e => { e.preventDefault(); onClose(); }}>{content}</dialog>
    : <aside aria-label={title} className="doc-browser doc-sidebar">{content}</aside>;
}
