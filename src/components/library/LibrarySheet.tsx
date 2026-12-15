import { useState, type FormEvent } from "react";
import { api } from "../../api/tauri";
import { invalidateEpubAssetCache } from "../../api/epubAssetCache";
import { useAexusFields, useAexusStore } from "../../store/useAexusStore";
import { useText } from "../../store/i18n";
import type { StudyDocumentSelectionChange } from "../../types/studyActions";
import { LibraryTagEditor } from "./LibraryTagEditor";
import { LibraryDialog } from "./LibraryControls";
import { LibraryDocumentInfo } from "./LibraryDocumentInfo";
import { LibraryCreateFolder } from "./LibraryCreateFolder";
import { LibraryRename } from "./LibraryRename";
import { LibraryMove } from "./LibraryMove";
import { LibraryBlankNotebook } from "./LibraryBlankNotebook";
import { LibraryCreateStudy } from "./LibraryCreateStudy";
import { LibraryAttachDocuments } from "./LibraryAttachDocuments";

export type Entry = { kind: "document" | "study" | "folder"; id: string };
export type SheetRequest =
  | { type: "folder"; parent: string | null }
  | { type: "newTag"; parentName: string | null }
  | { type: "batchTags"; entries: Entry[] }
  | { type: "study"; documents: string[]; parent: string | null }
  | { type: "notebook"; parent: string | null }
  | { type: "rename"; entry: Entry }
  | { type: "info"; entry: Entry }
  | { type: "tags"; entry: Entry }
  | { type: "attach"; entry: Entry }
  | { type: "move"; entries: Entry[] }
  | { type: "trash" | "purge"; entries: Entry[]; fromTrash?: boolean };

export function trashSelection(entries:Entry[]) {
  return {
    documentIds:entries.filter(e=>e.kind==="document").map(e=>e.id),
    studySetIds:entries.filter(e=>e.kind==="study").map(e=>e.id),
  };
}

function saveStudyDocumentChoices(studyID: string, choices: Record<string, boolean>) {
  const remaining = new Map(Object.entries(choices));
  const changes: StudyDocumentSelectionChange[] = [];
  for (const document of useAexusStore.getState().documents) {
    const selected = remaining.get(document.id);
    if (document.isTrashed || selected === undefined) continue;
    changes.push({ documentId: document.id, selected });
    remaining.delete(document.id);
  }
  // A document removed while this sheet was open can still have an explicit unlink intent.
  for (const [documentId, selected] of remaining) if (!selected) changes.push({ documentId, selected });
  return api.applyStudyDocumentSelection(studyID, changes);
}

export function LibrarySheet({ request, close, completed }: { request: SheetRequest; close: () => void; completed: () => void }) {
  if (request.type === "tags" || request.type === "batchTags") {
    const entries = "entries" in request ? request.entries : [request.entry];
    return <LibraryTagEditor entries={entries} signature={JSON.stringify(request)} close={close} completed={completed}/>;
  }
  if (request.type === "info" && request.entry.kind === "document") {
    return <LibraryDocumentInfo documentID={request.entry.id} signature={JSON.stringify(request)} close={close}/>;
  }
  if (request.type === "folder") {
    return <LibraryCreateFolder parentID={request.parent} signature={JSON.stringify(request)} close={close} completed={completed}/>;
  }
  if (request.type === "rename") {
    return <LibraryRename entry={request.entry} signature={JSON.stringify(request)} close={close} completed={completed}/>;
  }
  if (request.type === "move") {
    return <LibraryMove entries={request.entries} signature={JSON.stringify(request)} close={close} completed={completed}/>;
  }
  if (request.type === "study") {
    return <LibraryCreateStudy initialDocumentIDs={request.documents} parentID={request.parent} signature={JSON.stringify(request)}
      close={close} completed={completed} create={api.createStudySetConfigured}/>;
  }
  if (request.type === "attach") {
    return <LibraryAttachDocuments studySetID={request.entry.id} signature={JSON.stringify(request)}
      close={close} completed={completed} save={saveStudyDocumentChoices}/>;
  }
  if (request.type === "notebook") {
    return <LibraryBlankNotebook parentID={request.parent} signature={JSON.stringify(request)} close={close}
      onCreated={document => {
        const state = useAexusStore.getState();
        completed();
        if (state.route.kind === "library") state.setRoute({kind:"document",documentId:document.id});
      }}/>;
  }
  return <LibraryForm request={request} close={close} completed={completed}/>;
}

function LibraryForm({ request, close, completed }: {
  request: Exclude<SheetRequest,{type:"folder" | "batchTags" | "rename" | "move" | "notebook" | "study" | "attach" | "tags"}>; close:()=>void; completed:()=>void;
}) {
  const t = useText();
  const { folders, documents, studySets, refreshLibrary } = useAexusFields("folders", "documents", "studySets", "refreshLibrary");
  const entry = "entry" in request ? request.entry : undefined;
  const entity = entry?.kind === "document" ? documents.find(x => x.id === entry.id) : entry?.kind === "study" ? studySets.find(x => x.id === entry.id) : undefined;
  const folder = entry?.kind === "folder" ? folders.find(x => x.id === entry.id) : undefined;
  const study = entry?.kind === "study" ? studySets.find(x => x.id === entry.id) : undefined;
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const titles: Record<typeof request.type,string> = {newTag: request.type === "newTag" && request.parentName ? t("新建子分类","New subcategory") : t("新建分类","New category"), info:t("详细信息","Details"), trash:t("移到回收站？","Move to trash?"), purge:t("永久删除？","Delete permanently?")};
  const title = titles[request.type];
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true); setError("");
    try {
      if (request.type === "newTag") await api.createLibraryCategory(name.trim(),request.parentName);
      if ("entries" in request) {
        if (request.type === "purge" && request.fromTrash) {
          // Match Swift AexusDatabase.swift:1642 & LibraryStoreExtensions.swift:653:
          // verify is_trashed inside the write transaction and continue past individual virtual-PDF reference failures.
          const res = await api.emptyTrash(trashSelection(request.entries));
          for (const id of res.deletedDocumentIds) invalidateEpubAssetCache(id);
          await refreshLibrary();
          if (res.failedCount > 0) {
            const deletedCount = res.deletedDocumentIds.length + res.deletedStudySetIds.length;
            setError(t(
              `已删除 ${deletedCount} 个项目，${res.failedCount} 个未能删除：${res.firstFailure ?? "请稍后重试"}`,
              `Deleted ${deletedCount} items; ${res.failedCount} could not be deleted: ${res.firstFailure ?? "please try again"}`,
            ));
            return;
          }
          completed();
          return;
        } else {
          for (const e of request.entries) {
            if (e.kind === "folder") await api.deleteFolder(e.id);
            else if (e.kind === "document") {
              await api.deleteDocument(e.id, request.type === "purge");
              if (request.type === "purge") invalidateEpubAssetCache(e.id);
            }
            else await api.deleteStudySet(e.id, request.type === "purge");
          }
        }
      }
      await refreshLibrary(); completed();
    } catch (err) { setError(String(err)); try { await refreshLibrary(); } catch { /* The operation error remains visible. */ } }
    finally { setBusy(false); }
  }
  const needsName = request.type === "newTag";
  return <LibraryDialog title={title} close={close} locked={busy}><form data-control-id={request.type === "newTag" ? "library.category.create" : undefined} data-library-sheet={JSON.stringify(request)} onSubmit={submit}>
    {request.type === "newTag" && <p>{request.parentName ? t("所属分类","Parent category")+" · "+request.parentName : t("分类根目录","Category root")}</p>}
    {needsName && <label>{t("名称","Name")}<input data-control-id="library.category.create.name" autoFocus required value={name} onChange={e => setName(e.target.value)} onKeyDown={e => { if (e.key === "Enter" && (e.nativeEvent.isComposing || e.keyCode === 229)) e.preventDefault(); }}/></label>}
    {request.type==="purge" && <p>{request.entries.every(e=>e.kind==="folder")
      ? t("其中的文档、学习集和子文件夹将移至上一级。","Documents, study sets and subfolders will move to the parent folder.")
      : t("永久删除后无法从回收站恢复。","Permanently deleted items cannot be recovered from Trash.")}</p>}
    {(request.type === "purge" || request.type === "trash") && <p className="al-affected-items">{request.entries.map(e => e.kind === "folder" ? folders.find(f => f.id === e.id)?.name : (e.kind === "document" ? documents : studySets).find(x => x.id === e.id)?.title).filter(Boolean).join("、")}</p>}
    {request.type === "info" && <div className="al-info">
      <h3>{entity?.title ?? folder?.name}</h3>
      {study && study.documentIDs.length > 0 && <div>{study.documentIDs.map(id => <p key={id}>{documents.find(d => d.id === id)?.title ?? t("已移除的关联文档","Removed linked document")}</p>)}</div>}
      {entity && <>{entity.tags.length > 0 && <p>{entity.tags.map(tag => "#" + tag).join("  ")}</p>}<p>{t("修改于","Modified")} {new Date(entity.updatedAt).toLocaleString()}</p></>}
    </div>}
    {error && <p role="alert" className="al-error">{error}</p>}
    <footer><button type="button" onClick={close} disabled={busy}>{request.type === "info" ? t("完成","Done") : t("取消","Cancel")}</button>
    {request.type !== "info" && <button className={request.type === "purge" ? "al-danger-btn" : "al-primary"} disabled={busy || (needsName && !name.trim())}>{request.type === "purge" ? (busy ? t("正在删除…","Deleting…") : t("永久删除","Delete permanently")) : (busy ? t("正在保存…","Saving…") : t("确认","Confirm"))}</button>}</footer>
  </form></LibraryDialog>;
}
