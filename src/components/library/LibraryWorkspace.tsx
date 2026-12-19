import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { ChevronDown, ChevronLeft, ChevronRight, ClipboardList, RotateCw, Settings, Star, Tag, X } from "lucide-react";
import { isTauri } from "@tauri-apps/api/core";
import { confirm as confirmDialog, open } from "@tauri-apps/plugin-dialog";
import { saveStudyAs } from "../../api/studyExport";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { api, type LibraryReviewSummary, type LibraryStudyPreview } from "../../api/tauri";
import { isNativeDocumentDragActive, isStagedNativeDragPath, resolveOwnNativeDomDrop, resolveOwnNativeDragDrop, subscribeNativeDragEnd } from "../../store/nativeFileDrag";
import { useAexusFields, useAexusStore } from "../../store/useAexusStore";
import { hasInputFocus, hasModalFocus } from "../../store/desktopCommands";
import { useText } from "../../store/i18n";
import { useLiveCommands } from "../../store/liveCommands";
import { librarySelectionKind, prepareLibrarySnapshot, selectLibraryCard } from "./librarySnapshots";
import { finishPresentation } from "../../store/presentationAck";
import type { PresentationRequest } from "../../types/presentation";
import type { AexusDocument, DocumentFormat, Flashcard, LibraryCategory, StudySet } from "../../types/aexus";
import { THEME_OPTIONS } from "../../types/aexus";
import { ThemePopover } from "../common/ThemePopover";
import type { PackageOwner } from "./LibraryPackageExport";
import { ActionMenu, type LibraryAction } from "./LibraryControls";
import { LibraryFilterPopover, type FilterGroup } from "./LibraryFilterPopover";
import { LibrarySidebar, categoryDescendants, libraryCategories, type LibSection } from "./LibrarySidebar";
import { ShelfItem, DocumentShelfItem, FolderCover, formatName, invalidateDocumentCovers } from "./ShelfItem";
import { DeckCover, StudyShelfItem, StudyPreviewBatch } from "./ShelfPreviews";
import { LibrarySheet, trashSelection, type Entry, type SheetRequest } from "./LibrarySheet";
import { BackupLibrary } from "./LibraryUtilities";
import { VersionLibrary } from "./VersionLibrary";
import { waitForReaderWrites } from "../reader/readerPersistence";
import { LibraryEmpty } from "./LibraryEmpty";
import { LibraryGlyph } from "./LibraryGlyph";
import { ReaderGlyph } from "../common/ReaderGlyph";
import { ShelfTableCells, ShelfTableHeader } from "./StudyShelfTable";
import { replaceLibrarySelection, updateLibrarySelection, type LibrarySelection } from "./librarySelection";
import { libraryPackageExtensions as packageExtensions, libraryDocumentExtensions as documentExtensions } from "./libraryDocumentImport";
import "./library.css";

const DocumentPdfExport=lazy(()=>import("../common/DocumentPdfExport").then(module=>({default:module.DocumentPdfExport})));
const LibraryPackageExport=lazy(()=>import("./LibraryPackageExport").then(module=>({default:module.LibraryPackageExport})));

const naturalOrder = new Intl.Collator(undefined,{numeric:true});
const directStudyFormats = ["xmind","md","opml","svg","apkg"] as const;
type StudyExportFormat = typeof directStudyFormats[number] | "png" | "opkg" | "pdf";
type MenuState = { nonce: number; anchor: DOMRect; items: LibraryAction[]; surface?: string; trigger?: HTMLElement | null };

function sheetSurface(sheet: SheetRequest | null): string | null {
  if (!sheet) return null;
  switch (sheet.type) {
    case "folder": return "library-new-folder";
    case "study": return "library-new-studyset";
    case "move": return "library-move";
    case "rename": return sheet.entry.kind === "folder" ? "library-rename-folder" : null;
    case "info": return sheet.entry.kind === "document" ? "library-document-info" : "library-studyset-info";
    default: return null;
  }
}
function matchesContext(request: PresentationRequest, sheet: SheetRequest | null, folder: string | null): boolean {
  const { surface, folderID, documentID, studySetID } = request;
  if (surface === "library-sort" || surface === "library-filter") return (!folderID || folderID === folder) && !documentID && !studySetID;
  if (surface === "appearance") return !folderID && !documentID && !studySetID;
  if (!sheet || sheetSurface(sheet) !== surface) return !folderID && !documentID && !studySetID;
  if (sheet.type === "folder") return !studySetID && !documentID && (!folderID || folderID === sheet.parent);
  if (sheet.type === "study") return !studySetID && (!folderID || folderID === sheet.parent) && (!documentID || sheet.documents.includes(documentID));
  const entries = "entries" in sheet ? sheet.entries : "entry" in sheet ? [sheet.entry] : [];
  return (!folderID || entries.some(e => e.kind === "folder" && e.id === folderID)) &&
    (!documentID || entries.some(e => e.kind === "document" && e.id === documentID)) &&
    (!studySetID || entries.some(e => e.kind === "study" && e.id === studySetID));
}

type Format = "all" | DocumentFormat;
type Scope = "all" | "pinned" | "recent" | "uncategorized";
type ReadStatus = "all" | "unread" | "reading" | "completed" | "linked" | "bookmarked";

export function LibraryWorkspace() {
  const t = useText();
  const { route, documents, folders, studySets, stats, platform, activeFolderId, activeTag, backupNeedsReload } =
    useAexusFields("route","documents","folders","studySets","stats","platform","activeFolderId","activeTag","backupNeedsReload");
  const { setRoute, setActiveFolderId, setActiveTag, setShowShortcuts, setShowOmniSearch, refreshLibrary, showToast } = useAexusStore.getState();
  const section = route.kind === "library" ? route.section : "documents";
  const trash = section==="trash";
  const utility = section==="versions" || section==="backup";
  const lastShelf = useRef<LibSection>("documents");
  useEffect(()=>{ if (!utility) lastShelf.current=section; },[section,utility]);
  const [snapshotRequest,setSnapshotRequest] = useState("");
  const libraryRoot = useRef<HTMLDivElement>(null);
  const [sidebar,setSidebar] = useState(true);
  const [showTags,setShowTags] = useState(true);
  const [menu,setMenu] = useState<MenuState | null>(null);
  const menuNonce = useRef(0);
  const closeMenu = useCallback(() => setMenu(null),[]);
  const [sheet,setSheet] = useState<SheetRequest | null>(null);
  const [appearance,setAppearance] = useState(false);
  const [packageOwner, setPackageOwner] = useState<PackageOwner | null>(null);
  const [pdfOwner, setPdfOwner] = useState<PackageOwner | null>(null);
  const [coverRevision, setCoverRevision] = useState(0);
  const [requestedSurface, setRequestedSurface] = useState<PresentationRequest | null>(null);
  const pendingRequest = useRef<PresentationRequest | null>(null);
  const [query,setQuery] = useState("");
  const [find,setFind] = useState(false);
  const [format,setFormat] = useState<Format>("all");
  const [scope,setScope] = useState<Scope>("all");
  const [readStatus,setReadStatus] = useState<ReadStatus>("all");
  const [sort,setSort] = useState<"recent"|"created"|"name"|"updated"|"progress"|"size"|"pages">("recent");
  const [ascending,setAscending] = useState(false);
  const view = useAexusStore(s => s.libraryView);
  const setView = (libraryView: typeof view) => useAexusStore.setState({libraryView});
  const [select,setSelect] = useState(false);
  const [selection,setSelection] = useState<LibrarySelection>(() => replaceLibrarySelection([]));
  const selected = selection.ids;
  const [dragging,setDragging] = useState(false);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  const [reviewSummaries,setReviewSummaries] = useState<LibraryReviewSummary[] | null>(null);
  const [reviewReload,setReviewReload] = useState(0);
  const busyRef=useRef(false);
  const headMenu=useRef<HTMLButtonElement>(null);
  const filterButton=useRef<HTMLButtonElement>(null);
  const composingSearch = useRef(false);
  const focusedItem = useRef<string | null>(null);
  const search=useRef<HTMLInputElement>(null);
  const activeDocs=useMemo(() => documents.filter(d => !d.isTrashed),[documents]);
  const activeStudies=useMemo(() => studySets.filter(s => !s.isTrashed),[studySets]);
  const docsById = useMemo(() => new Map(activeDocs.map(doc => [doc.id,doc])), [activeDocs]);
  const studiesById = useMemo(() => new Map(activeStudies.map(study => [study.id,study])), [activeStudies]);
  const foldersById = useMemo(() => new Map(folders.map(f => [f.id,f])), [folders]);
  const previewBatch = useMemo(() => new StudyPreviewBatch(view==="grid"), [studySets,stats,view]);
  const decks = useMemo(() => {
    const grouped = new Map<string,{preview:Flashcard[]; total:number; due:number; fresh:number; nextDueAt:number|null}>();
    for (const summary of reviewSummaries ?? []) {
      grouped.set(summary.studySetId, {
        preview: summary.preview,
        total: summary.total,
        due: summary.due,
        fresh: summary.fresh,
        nextDueAt: summary.nextDueAt,
      });
    }
    return grouped;
  }, [reviewSummaries]);
  const nextReviewDeadline = useMemo(() => {
    let next = Infinity;
    for (const summary of reviewSummaries ?? []) {
      if (summary.nextDueAt != null && summary.nextDueAt < next) next = summary.nextDueAt;
    }
    return next;
  }, [reviewSummaries]);
  const [categories,setCategories] = useState<LibraryCategory[]>([]);
  const [catalogStatus,setCatalogStatus] = useState<"loading"|"ready"|"failed">("loading");
  useEffect(()=>{
    let live=true;
    setCatalogStatus("loading");
    void api.listLibraryCategories().then(list=>{if(live){setCategories(list);setCatalogStatus("ready");}}).catch(error=>{if(live){setError(String(error));setCatalogStatus("failed");}});
    return ()=>{live=false;};
  },[stats]);
  const categoryTree=useMemo(()=>libraryCategories(categories,stats?.tagCounts ?? {}),[categories,stats?.tagCounts]);
  const activeCategoryScope=useMemo(()=>activeTag ? categoryDescendants(activeTag,categoryTree.children) : null,[activeTag,categoryTree]);
  const upperQuery=query.trim().toLocaleLowerCase();
  const match = useCallback((value:string) => !upperQuery || value.toLocaleLowerCase().includes(upperQuery), [upperQuery]);
  const sections: Record<LibSection,string>={ documents:t("文档","Documents"), studySets:t("学习集","Study sets"), review:t("复习","Review"), versions:t("版本库","Version history"), backup:t("备份与恢复","Backup and restore"), trash:t("回收站","Trash") };
  const folder = activeFolderId ? foldersById.get(activeFolderId) : undefined;
  const title = scope==="recent" && !folder && !activeTag ? t("最近打开","Recently opened") : sections[section];
  const scopeNames: Record<Scope,string>={all:t("全部","All"),pinned:t("收藏","Starred"),recent:t("最近","Recent"),uncategorized:t("未分类","Uncategorized")};
  const readStatusNames: Record<ReadStatus,string>={all:t("全部状态","All status"),unread:t("未读","Unread"),reading:t("阅读中","In progress"),completed:t("已读完","Completed"),linked:t("已关联学习集","In a study set"),bookmarked:t("含书签","Bookmarked")};
  const allTrashedEntries = useMemo(()=>trash ? [
    ...studySets.filter(s=>s.isTrashed).map(s=>({kind:"study" as const,id:s.id})),
    ...documents.filter(d=>d.isTrashed).map(d=>({kind:"document" as const,id:d.id})),
  ] : [],[trash,studySets,documents]);
  const folderScope = useMemo(() => {
    if (!activeFolderId) return null;
    const children = new Map<string,string[]>();
    for (const folder of folders) {
      if (!folder.parentID) continue;
      const group = children.get(folder.parentID);
      if (group) group.push(folder.id);
      else children.set(folder.parentID,[folder.id]);
    }
    const scope = new Set<string>([activeFolderId]);
    for (const id of scope) for (const child of children.get(id) ?? []) scope.add(child);
    return scope;
  }, [folders, activeFolderId]);
  const linkedDocs = useMemo(() => new Set(readStatus === "linked" ? activeStudies.flatMap(study => study.documentIDs) : []), [activeStudies, readStatus]);
  const visibleDocs = useMemo(() => !trash && section !== "documents" ? [] : (trash?documents:activeDocs).filter(doc => {
    if (trash) return doc.isTrashed && (match(doc.title) || match(doc.filePath) || doc.tags.some(match));
    if (folderScope && (!doc.folderID || !folderScope.has(doc.folderID))) return false;
    if (activeCategoryScope && !doc.tags.some(tag=>activeCategoryScope.has(tag))) return false;
    if (format !== "all" && doc.format !== format) return false;
    if (!match(doc.title) && !match(doc.filePath) && !doc.tags.some(match)) return false;
    if (scope === "pinned" && !doc.isPinned) return false;
    if (scope === "recent" && (doc.lastOpenedAt ?? doc.updatedAt) < Date.now() - 7 * 86400000) return false;
    if (scope === "uncategorized" && doc.tags.length > 0) return false;
    switch (readStatus) {
      case "unread": return doc.readingProgress <= 0.01;
      case "reading": return doc.readingProgress > 0.01 && doc.readingProgress < 0.98;
      case "completed": return doc.readingProgress >= 0.98;
      case "bookmarked": return doc.bookmarks.length > 0;
      case "linked": return linkedDocs.has(doc.id);
      default: return true;
    }
  }).sort((a, b) => {
    if (!trash && a.isPinned !== b.isPinned) return Number(b.isPinned) - Number(a.isPinned);
    let cmp: number;
    switch (sort) {
      case "name": cmp = naturalOrder.compare(b.title,a.title); break;
      case "created": cmp = b.createdAt - a.createdAt; break;
      case "updated": cmp = b.updatedAt - a.updatedAt; break;
      case "pages": cmp = b.pageCount - a.pageCount; break;
      case "size": cmp = b.fileSize - a.fileSize; break;
      case "progress": cmp = b.readingProgress - a.readingProgress; break;
      case "recent": cmp = (b.lastOpenedAt ?? b.updatedAt) - (a.lastOpenedAt ?? a.updatedAt); break;
    }
    return (ascending ? -cmp : cmp) || a.id.localeCompare(b.id);
  }), [section,trash,documents,activeDocs,folderScope,activeCategoryScope,format,match,scope,readStatus,sort,ascending,linkedDocs]);
  const subfolders = useMemo(() => {
    if (activeTag || scope !== "all" || readStatus !== "all" || (section !== "studySets" && (section !== "documents" || format !== "all"))) return [];
    return folders.filter(f=>(f.parentID ?? null)===(activeFolderId ?? null) && match(f.name))
      .sort((a,b)=>a.sortOrder-b.sortOrder || naturalOrder.compare(a.name,b.name));
  }, [activeTag,scope,readStatus,section,format,folders,activeFolderId,match]);
  const filteredStudies=useMemo(() => !trash && section!=="studySets" && section!=="review" ? [] : (trash?studySets:activeStudies).filter(s => {
    if (trash) return s.isTrashed && (match(s.title) || s.tags.some(match));
    if (folderScope && (!s.folderID || !folderScope.has(s.folderID))) return false;
    if (activeCategoryScope && !s.tags.some(tag=>activeCategoryScope.has(tag))) return false;
    if (!match(s.title) && !s.tags.some(match) && !s.documentIDs.some(id => {
      const d = docsById.get(id);
      return d && match(d.title);
    })) return false;
    if (scope === "pinned") return s.isPinned;
    if (scope === "uncategorized") return !s.tags.length;
    if (scope === "recent") return s.updatedAt >= Date.now() - 7 * 86400000;
    return true;
  }),[trash,studySets,activeStudies,match,activeCategoryScope,folderScope,scope,section,docsById]);
  const shelfTable=trash || (section==="studySets" || section==="documents") && view==="rows";
  const folderCounts=useMemo(()=>{
    const counts=new Map<string,number>();
    if(!shelfTable || !subfolders.length) return counts;
    const direct=new Map<string,number>();
    for(const record of section==="documents"?activeDocs:activeStudies) if(record.folderID) direct.set(record.folderID,(direct.get(record.folderID) ?? 0)+1);
    for(const [folder,count] of direct) {
      const seen=new Set<string>();
      for(let id:string|undefined|null=folder;id && !seen.has(id);id=foldersById.get(id)?.parentID) {
        seen.add(id);counts.set(id,(counts.get(id) ?? 0)+count);
      }
    }
    return counts;
  },[shelfTable,subfolders,foldersById,activeStudies,activeDocs,section]);
  const linkedByStudy=useMemo(()=>{
    const result=new Map<string,AexusDocument[]>();
    if(trash || section==="studySets" || section==="review") for(const study of filteredStudies)
      result.set(study.id,study.documentIDs.map(id=>docsById.get(id)).filter((doc):doc is AexusDocument=>doc!==undefined));
    return result;
  },[section,filteredStudies,docsById]);
  const rankByCounts=(trash || section==="studySets" || section==="review") && (sort==="pages" || sort==="progress");
  const rankStudyPool=useMemo(()=>trash ? studySets.filter(s=>s.isTrashed) : activeStudies,[trash,studySets,activeStudies]);
  const [ranks,setRanks]=useState<{scope:StudySet[];revision:typeof stats;items:Record<string,LibraryStudyPreview>}>();
  useEffect(()=>{
    if(!rankByCounts || !rankStudyPool.length) return;
    let current=true;
    void api.libraryStudyPreviews(rankStudyPool.map(study=>study.id),false)
      .then(items=>{if(current)setRanks({scope:rankStudyPool,revision:stats,items});})
      .catch(error=>{if(current)setError(String(error));});
    return ()=>{current=false;};
  },[rankByCounts,rankStudyPool,stats]);
  const rankItems=ranks?.scope===rankStudyPool && ranks.revision===stats ? ranks.items : undefined;
  const visibleStudies=useMemo(()=>{
    const sizes=new Map<string,number>();
    if(sort==="size") for(const [id,docs] of linkedByStudy) sizes.set(id,docs.reduce((sum,doc)=>sum+doc.fileSize,0));
    function value(study:StudySet) {
      if(sort==="size") return sizes.get(study.id) ?? 0;
      if(sort==="pages") return rankItems?.[study.id]?.nodeCount;
      if(sort==="progress") return rankItems?.[study.id]?.dueCount;
      return sort==="created" ? study.createdAt : study.updatedAt;
    }
    return filteredStudies.slice().sort((a,b)=>{
      if(!trash && a.isPinned!==b.isPinned) return Number(b.isPinned)-Number(a.isPinned);
      const av=value(a), bv=value(b);
      const cmp=sort==="name" ? naturalOrder.compare(b.title,a.title) :
        av===undefined || bv===undefined ? b.updatedAt-a.updatedAt : bv-av;
      return (ascending ? -cmp : cmp) || a.id.localeCompare(b.id);
    });
  },[trash,filteredStudies,linkedByStudy,sort,ascending,rankItems]);
  const backupDirtyRef = useRef(false);
  const backupConfirmingRef = useRef(false);
  const discardBackupRef = useRef<(() => void) | null>(null);
  const onBackupDirtyChange = useCallback((dirty: boolean) => { backupDirtyRef.current = dirty; }, []);
  function confirmLeaveBackup(onProceed: () => void) {
    if (section !== "backup" || !backupDirtyRef.current) { onProceed(); return; }
    if (backupConfirmingRef.current) return;
    backupConfirmingRef.current = true;
    const msg = t("本机备份计划有未保存的修改，离开将会放弃这些更改。确定放弃吗？", "You have unsaved backup schedule changes. Leaving will discard them. Discard changes?");
    const prompt = isTauri()
      ? confirmDialog(msg, { title: t("放弃未保存的备份计划", "Discard unsaved schedule"), kind: "warning", okLabel: t("放弃", "Discard"), cancelLabel: t("取消", "Cancel") })
      : Promise.resolve(window.confirm(msg));
    void prompt.then(ok => {
      if (ok) {
        discardBackupRef.current?.();
        backupDirtyRef.current = false;
        useAexusStore.getState().setBackupScheduleUnsaved(false);
        onProceed();
      }
    }).finally(() => { backupConfirmingRef.current = false; });
  }
  function navigate(to:LibSection,id:string|null=null,tag?:string,nextScope:Scope="all") {
    const commit = () => {
      if(tag) setActiveTag(tag); else setActiveFolderId(id);
      setMenu(null); setRoute({kind:"library",section:to}); setQuery(""); setFind(false); setScope(nextScope); setReadStatus("all"); setFormat("all"); selectOne([]); setSelect(false); setError("");
    };
    if (to !== "backup") { confirmLeaveBackup(commit); return; }
    commit();
  }
  useEffect(() => {
    selectOne([]); setSelect(false); setError("");
    // Changes made inside the popover refine the current search.
    if (menu?.surface !== "library-filter") { setQuery(""); setFind(false); }
  }, [section,activeFolderId,activeTag]);
  useEffect(() => {
    if (find) search.current?.focus();
    else {
      composingSearch.current = false;
      if (search.current) search.current.value = "";
    }
  },[find]);
  useEffect(() => {
    if(section!=="review") return;
    let current=true;
    void api.listLibraryReviewSummaries(Date.now()).then(list=>{if(current)setReviewSummaries(list);}).catch(e=>{if(current){setReviewSummaries([]);setError(String(e));}});
    return ()=>{current=false;};
  },[section,reviewReload]);
  useEffect(() => {
    if (section !== "review") return;
    let timer = 0;
    const triggerRefresh = () => setReviewReload(value => value + 1);
    const schedule = () => {
      window.clearTimeout(timer);
      if (!Number.isFinite(nextReviewDeadline)) return;
      const delay = nextReviewDeadline - Date.now();
      if (delay <= 0) { triggerRefresh(); return; }
      timer = window.setTimeout(triggerRefresh, Math.min(2147483647, delay + 50));
    };
    const onWake = () => {
      if (document.visibilityState === "hidden") return;
      if (Number.isFinite(nextReviewDeadline) && Date.now() >= nextReviewDeadline) triggerRefresh();
      else schedule();
    };
    schedule();
    window.addEventListener("focus", onWake);
    document.addEventListener("visibilitychange", onWake);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", onWake);
      document.removeEventListener("visibilitychange", onWake);
    };
  }, [section, nextReviewDeadline]);
  async function perform(job:()=>Promise<unknown>) {
    if(busyRef.current)return;
    busyRef.current=true;setBusy(true);setError("");
    try {await job();} catch(e) {setError(String(e));}
    finally {busyRef.current=false;setBusy(false);}
  }
  async function importPaths(paths: string[], dest: string | null, forcePackage = false, tagAtImport: string | null = activeTag) {
    const startState = useAexusStore.getState();
    const startRoute = startState.route;
    const startFolder = startState.activeFolderId;
    const startTag = startState.activeTag;
    const failures: string[] = [];
    const changedCovers = new Set<string>();
    let importedCount = 0;
    let openAfter: { kind:"document" | "study"; id:string } | undefined;
    for (const path of paths) {
      const name = path.replace(/[\\\\/]+$/, "").split(/[\\\\/]/).pop() ?? "";
      const extension = name.split(".").pop()?.toLowerCase() ?? "";
      try {
        if (forcePackage || packageExtensions.includes(extension) || !documentExtensions.includes(extension)) {
          const imported = await api.importNotebookFile(path);
          importedCount++;
          if (imported.kind === "document") changedCovers.add(imported.value.id);
          else for (const id of imported.value.documentIDs) changedCovers.add(id);
          if (dest && imported.value.folderID !== dest) {
            try {
              if (imported.kind === "document") await api.updateDocument({ ...imported.value, folderID:dest });
              else await api.updateStudySet({ ...imported.value, folderID:dest });
            } catch (cause) {
              failures.push(name + " · " + t("已导入，但移动到目标文件夹失败：", "Imported, but could not move it to the selected folder: ") + String(cause));
              continue;
            }
          }
          if (tagAtImport) {
            try { await api.applyLibraryCategoryAssignments(imported.kind, [imported.value.id], { [tagAtImport]: true }); }
            catch (cause) { failures.push(name + " · " + String(cause)); }
          }
          if (paths.length === 1) openAfter = { kind:imported.kind, id:imported.value.id };
        } else {
          const importedDoc = await api.importDocument(path, dest);
          importedCount++;
          if (tagAtImport) {
            try { await api.applyLibraryCategoryAssignments("document", [importedDoc.id], { [tagAtImport]: true }); }
            catch (cause) { failures.push(name + " · " + String(cause)); }
          }
        }
      } catch (cause) { failures.push(name + " · " + String(cause)); }
    }
    if (importedCount) {
      if (changedCovers.size) {
        invalidateDocumentCovers(changedCovers);
        setCoverRevision(value => value + 1);
      }
      await refreshLibrary();
      showToast(t("已导入 ", "Imported ") + importedCount);
    }
    if (failures.length) setError(failures.join("\n"));
    else if (openAfter) {
      // Match Swift LibraryDragDropAndExporter.swift:313: only auto-open imported package if still in the same library navigation context.
      const nowState = useAexusStore.getState();
      const sameContext =
        nowState.route.kind === startRoute.kind &&
        (nowState.route.kind !== "library" || startRoute.kind !== "library" || nowState.route.section === startRoute.section) &&
        nowState.activeFolderId === startFolder &&
        nowState.activeTag === startTag;
      if (sameContext) openEntry(openAfter);
    }
  }

  function importFiles(mode: "all" | "packages" | "directory" = "all") {
    const capturedFolder = activeFolderId;
    const capturedTag = activeTag;
    void perform(async () => {
      const picked = mode === "directory"
        ? await open({ title:t("选择笔记包目录", "Choose notebook package folders"), directory:true, multiple:true, canCreateDirectories:false })
        : await open({
            multiple:true,
            title:mode === "packages" ? t("选择笔记包文件","Choose notebook package files") : t("导入文档或笔记包","Import documents or notebook packages"),
            filters:[{ name:t("支持的文件","Supported files"), extensions:mode === "packages" ? packageExtensions : [...documentExtensions, ...packageExtensions] }]
          });
      if (picked) await importPaths(Array.isArray(picked) ? picked : [picked], capturedFolder, mode !== "all", capturedTag);
    });
  }
  function packageImportMenu(anchor: DOMRect) {
    show(anchor, [
      action(t("选择笔记包文件…","Choose notebook package files…"), () => importFiles("packages")),
      action(t("选择笔记包目录…","Choose notebook package folders…"), () => importFiles("directory")),
    ]);
  }
  const dropTag=useRef(activeTag);
  dropTag.current=activeTag;
  const dropHandler=useRef((paths:string[],dest:string|null,tag:string|null)=>{});
  dropHandler.current=(paths,dest,tag)=>{
    if(busyRef.current){showToast(t("正在处理其他操作，请稍后再拖入文件","Another operation is in progress; drop files again shortly"));return;}
    void perform(()=>importPaths(paths,dest,false,tag));
  };
  const dropFolder=useRef(activeFolderId);
  dropFolder.current=activeFolderId;
  const dropAllowedRef = useRef(true);
  dropAllowedRef.current = !backupNeedsReload && section !== "backup" && section !== "versions" && section !== "trash";
  const nativeShelfEditRef = useRef<(ids: string[], change: { folderID: string | null } | { isTrashed: true }) => void>(() => {});
  const nativeHoverTargetRef = useRef<HTMLElement | null>(null);
  const clearNativeDropHover = useCallback(() => {
    if (nativeHoverTargetRef.current) {
      nativeHoverTargetRef.current.classList.remove("al-drop-target");
      nativeHoverTargetRef.current = null;
    }
  }, []);
  const updateNativeDropHoverAtCss = useCallback((clientX: number, clientY: number) => {
    const target = document.elementFromPoint(clientX, clientY);
    const dropEl = target?.closest<HTMLElement>(
      '[data-library-folder]:not(.al-scroll), [data-control-id="reader.sidebar.row.documents"], [data-library-root], [data-control-id="reader.sidebar.row.trash"]',
    ) ?? null;
    if (dropEl !== nativeHoverTargetRef.current) {
      clearNativeDropHover();
      if (dropEl) { dropEl.classList.add("al-drop-target"); nativeHoverTargetRef.current = dropEl; }
    }
  }, [clearNativeDropHover]);
  const applyOwnNativeDropAtCss = useCallback((documentIds: string[], clientX: number, clientY: number) => {
    if (!documentIds.length) return;
    const target = document.elementFromPoint(clientX, clientY);
    if (target?.closest('[data-control-id="reader.sidebar.row.trash"]')) {
      nativeShelfEditRef.current(documentIds, { isTrashed: true });
      return;
    }
    const folderEl = target?.closest<HTMLElement>("[data-library-folder]:not(.al-scroll)");
    if (folderEl?.dataset.libraryFolder) {
      nativeShelfEditRef.current(documentIds, { folderID: folderEl.dataset.libraryFolder });
      return;
    }
    if (target?.closest('[data-control-id="reader.sidebar.row.documents"], [data-library-root]')) {
      nativeShelfEditRef.current(documentIds, { folderID: null });
    }
  }, []);
  useEffect(()=>{
    if (!isTauri()) return;
    let disposed=false;let release:(()=>void)|undefined;
    const stopEnd = subscribeNativeDragEnd(() => { clearNativeDropHover(); setDragging(false); });
    try {
      void getCurrentWebview().onDragDropEvent(({payload})=>{
        if(disposed)return;
        if (payload.type === "enter" || payload.type === "over") {
          const ownDrag = isNativeDocumentDragActive() ||
            (payload.type === "enter" && payload.paths.length > 0 && payload.paths.every(isStagedNativeDragPath));
          if (ownDrag) {
            setDragging(false);
            updateNativeDropHoverAtCss(payload.position.x / window.devicePixelRatio, payload.position.y / window.devicePixelRatio);
            return;
          }
          const allowed = dropAllowedRef.current && !document.querySelector("dialog[open]");
          if(!allowed){setDragging(false);return;}
          setDragging(true);
          return;
        }
        clearNativeDropHover();
        setDragging(false);
        if (payload.type === "drop") {
          const own = resolveOwnNativeDragDrop(payload.paths);
          if (own.own) {
            applyOwnNativeDropAtCss(own.documentIds, payload.position.x / window.devicePixelRatio, payload.position.y / window.devicePixelRatio);
            return;
          }
          const allowed = dropAllowedRef.current && !document.querySelector("dialog[open]");
          if(!allowed)return;
          const point=payload.position;
          const target=document.elementFromPoint(point.x/window.devicePixelRatio,point.y/window.devicePixelRatio);
          const rootDrop = target?.closest('[data-control-id="reader.sidebar.row.documents"], [data-control-id="reader.sidebar.row.studysets"], [data-library-root]');
          const dest = rootDrop ? null : target?.closest<HTMLElement>("[data-library-folder]")?.dataset.libraryFolder ?? dropFolder.current;
          dropHandler.current(payload.paths,dest,dropTag.current);
        }
      }).then(fn=>{if(disposed)fn();else release=fn;}).catch(e=>{if(!disposed)setError(String(e));});
    } catch(e){setError(String(e));}
    return ()=>{disposed=true;clearNativeDropHover();stopEnd();release?.();};
  },[applyOwnNativeDropAtCss,clearNativeDropHover,updateNativeDropHoverAtCss]);
  function openEntry(entry:Entry) {
    if(entry.kind==="folder")navigate(section==="studySets"?"studySets":"documents",entry.id);
    else if(entry.kind==="document")confirmLeaveBackup(()=>setRoute({kind:"document",documentId:entry.id}));
    else confirmLeaveBackup(()=>setRoute({kind:"study",studySetId:entry.id}));
  }
  function action(title:string, run:()=>void, controlId?:string):LibraryAction { return {title,run,controlId}; }
  function show(anchor: DOMRect, items: LibraryAction[], surface?: string, trigger?: HTMLElement | null) {
    if (trigger && menu?.trigger === trigger) { closeMenu(); return; }
    setMenu({ nonce: ++menuNonce.current, anchor, items, surface, trigger });
  }
  function toggleMenu(surface: string, anchor: DOMRect, items: LibraryAction[], trigger?: HTMLElement | null) {
    if (menu?.surface === surface) { closeMenu(); return; }
    show(anchor, items, surface, trigger);
  }
  function setSidebarVisible(visible: boolean) {
    if (!visible && menu?.surface === "library-sidebar") closeMenu();
    setSidebar(visible);
  }
  function rect(e:MouseEvent<HTMLElement>){return e.type==="contextmenu"?new DOMRect(e.clientX,e.clientY,0,0):e.currentTarget.getBoundingClientRect();}
  function triggerOf(e:MouseEvent<HTMLElement>){return e.type==="contextmenu"?null:e.currentTarget;}
  function newStudy(ids:string[]=[]){setSheet({type:"study",documents:ids,parent:activeFolderId});}
  function sortItems():LibraryAction[] {
    const docs = section === "documents";
    const names = {
      recent:docs?t("最近阅读","Last read"):t("最近更新","Last updated"),
      updated:t("修改时间","Modified"), created:t("添加时间","Date added"), name:t("名称","Name"),
      progress:docs?t("阅读进度","Reading progress"):t("待复习数量","Due cards"),
      size:docs?t("文件大小","File size"):t("关联文件大小","Linked file size"),
      pages:docs?t("页数","Pages"):t("节点数","Nodes"),
    };
    return [
      ...(Object.keys(names) as Array<keyof typeof names>).map(s=>({...action(names[s],()=>setSort(s)),checked:sort===s})),
      {...action(t("升序","Ascending"),()=>setAscending(true)),separatorBefore:true,checked:ascending},
      {...action(t("降序","Descending"),()=>setAscending(false)),checked:!ascending},
    ];
  }
  const filterTags = useMemo(() => {
    if (menu?.surface !== "library-filter") return [];
    const counts = new Map<string, number>();
    for (const record of section === "documents" ? activeDocs : activeStudies) {
      for (const tag of record.tags) if (tag) counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
    return [...counts].sort(([a,n], [b,m]) => m - n || naturalOrder.compare(a,b));
  }, [menu?.surface, section, activeDocs, activeStudies]);

  function filterGroups(): FilterGroup[] {
    const scopes: Scope[] = ["all","recent","pinned","uncategorized"];
    const groups: FilterGroup[] = [{
      kind: "scope", title: t("书库范围","Library scope"),
      choices: scopes.map(value => ({
        label: scopeNames[value], active: scope === value,
        run: () => { setScope(value); if (value !== "all" && activeFolderId) setActiveFolderId(null); }
      }))
    }];
    if (section === "documents") {
      const formats: Format[] = ["all","pdf","epub","markdown","image","media"];
      const labels: Record<Format,string> = {
        ...formatName, all: t("全部","All"), markdown: "Markdown", image: t("图片","Images"), media: t("音视频","Media")
      };
      const statuses: ReadStatus[] = ["all","unread","reading","completed","bookmarked","linked"];
      groups.push({
        kind: "format", title: t("文档格式","Document format"),
        choices: formats.map(value => ({
          label: labels[value], active: format === value, run: () => setFormat(format === value ? "all" : value)
        }))
      }, {
        kind: "status", title: t("阅读状态","Reading status"),
        choices: statuses.map(value => ({
          label: readStatusNames[value], active: readStatus === value, run: () => setReadStatus(value)
        }))
      });
    }
    groups.push({
      kind: "tags", title: t("标签过滤","Filter by tag"),
      choices: filterTags.map(([tag,count]) => ({
        label: "#" + tag, count, active: activeTag === tag, run: () => setActiveTag(activeTag === tag ? null : tag)
      }))
    });
    return groups;
  }
  function importQuickstart() {
    void perform(async()=>{
      const folderID = useAexusStore.getState().activeFolderId;
      const result = await api.importQuickstartTutorial(folderID);
      try { await refreshLibrary(); }
      catch(error) { throw new Error(t("入门实验已导入，刷新文库失败。","The tutorial was imported, but the library could not refresh.")+" "+String(error)); }
      const state = useAexusStore.getState();
      const doc = state.documents.find(record=>record.id===result.documentId && !record.isTrashed);
      const set = state.studySets.find(record=>record.id===result.studySetId && !record.isTrashed);
      if (!doc || !set || !set.documentIDs.includes(doc.id) || (doc.folderID ?? null)!==folderID || (set.folderID ?? null)!==folderID) {
        throw new Error(t("入门实验已写入，但文库暂未显示预期的关联文档。","The tutorial was imported, but its linked document is not visible in the library."));
      }
      showToast(t("已导入示例文档与引导学习集：","Imported the tutorial study set and document: ")+doc.title);
    });
  }
  function syncDeck(id:string) {
    void perform(async()=>{
      await api.syncStudyFlashcards(id);
      setReviewReload(value=>value+1);
      await refreshLibrary();
    });
  }
  function primaryMenu(anchor:DOMRect, trigger?: HTMLElement | null) {
    const targetSurface = section === "review" ? "library-review-options" : "library-creation";
    if (menu?.surface === targetSurface) { closeMenu(); return; }
    if (section === "review") {
      const current = useAexusStore.getState();
      const deck = visibleStudies.find(set => decks.get(set.id)?.due) ?? visibleStudies.find(set => decks.has(set.id));
      const algorithms = [["fsrs",t("FSRS v5 现代算法","FSRS v5")],["sm2",t("经典 SM-2 算法","Classic SM-2")]];
      const scheduler = current.settings["review.algorithm"] || "fsrs";
      show(anchor,[
        {...action(deck && decks.get(deck.id)?.due ? t("开始到期复习","Start due review") : t("打开复习卡片组","Open review deck"),()=>{
          if(deck)setRoute({kind:"review",studySetId:deck.id});
        }),disabled:!deck,heading:t("复习快捷操作","Review actions"),icon:<ReaderGlyph kind="play" size={15}/>},
        {...action(t("从学习集同步全部卡片到复习","Sync all cards from study sets"),()=>void perform(async()=>{
          for(const set of visibleStudies) await api.syncStudyFlashcards(set.id);
          setReviewReload(count=>count+1); await refreshLibrary();
        })),disabled:!visibleStudies.length,icon:<RotateCw size={14}/>},
        ...algorithms.map(([id,label],i)=>({...action(label,()=>void perform(()=>current.setSetting("review.algorithm",id))),
          checked:scheduler===id, separatorBefore:i===0, heading:i===0?t("间隔复习调度算法","Spaced repetition scheduler"):undefined})),
      ],"library-review-options",trigger);
    } else {
      const mod = platform==="macos"?"⌘":"Ctrl+";
      show(anchor,[
        {title:t("导入本地文档…","Import documents…"),run:()=>importFiles(),icon:<ReaderGlyph kind="importDoc" size={15}/>,heading:t("新建与导入","Create and import"),shortcut:mod+"O"},
        {title:t("新建笔记本…","New notebook…"),run:()=>setSheet({type:"notebook",parent:activeFolderId}),controlId:"library.createBlankNotebook",icon:<LibraryGlyph name="document" size={15}/>},
        {title:t("新建学习集…","New study set…"),run:()=>newStudy(section==="documents"?chosen:[]),icon:<LibraryGlyph name="study" size={15}/>,shortcut:mod+"N"},
        {title:t("新建文件夹…","New folder…"),run:()=>setSheet({type:"folder",parent:activeFolderId}),icon:<LibraryGlyph name="folderPlus" size={15}/>,shortcut:platform==="macos"?"⇧⌘N":"Ctrl+Shift+N"},
        {title:t("导入学习集备份…","Import backup…"),run:()=>packageImportMenu(anchor),icon:<ReaderGlyph kind="importDoc" size={15}/>,separatorBefore:true},
        {title:t("打开本地入门实验学习集","Open tutorial study set"),run:importQuickstart,icon:<ClipboardList size={15}/>,actionKey:"quickstart"},
      ],"library-creation",trigger);
    }
  }
  function themeItems(): LibraryAction[] {
    const { theme, setTheme } = useAexusStore.getState();
    return THEME_OPTIONS.map(preset=>({
      ...action(t(preset.label,preset.englishLabel),()=>void perform(()=>setTheme(preset.preset))),
      checked:preset.preset===theme,
    }));
  }
  function shellItems(): LibraryAction[] {
    return [
      action(t("新建学习集…","New study set…"),()=>confirmLeaveBackup(()=>newStudy(section==="documents" ? chosen : []))),
      action(t("导入本地文档…","Import local documents…"),()=>importFiles()),
      action(t("新建文件夹…","New folder…"),()=>confirmLeaveBackup(()=>setSheet({type:"folder",parent:activeFolderId}))),
      {...action(t("最近打开的文档","Recently opened documents"),()=>{navigate("documents",null,undefined,"recent");}),separatorBefore:true},
      action(t("新建标签…","New tag…"),()=>{setShowTags(true);setSheet({type:"newTag",parentName:null});}),
      {...action(t("显示标签栏","Show tags"),()=>setShowTags(visible=>!visible)),checked:showTags,toggle:true},
      action(sections.trash,()=>navigate("trash")),
      {title:t("界面主题","Interface theme"),children:themeItems(),separatorBefore:true},
      action(t("设置…","Settings…"),()=>setAppearance(true),"reader.library.themeButton"),
      action(t("快捷键指南","Keyboard shortcuts"),()=>{setShowOmniSearch(false);setShowShortcuts(true);}),
      {...action(t("新建空白笔记本…","New blank notebook…"),()=>confirmLeaveBackup(()=>setSheet({type:"notebook",parent:activeFolderId})),"library.menu.createBlankNotebook"),separatorBefore:true},
      action(t("打开独立脑图…","Open mind map…"),()=>confirmLeaveBackup(()=>window.dispatchEvent(new CustomEvent("aexus-open-workbook")))),
      action(t("导入笔记包文件…","Import notebook package files…"),()=>importFiles("packages")),
      action(t("导入笔记包目录…","Import notebook package folders…"),()=>importFiles("directory")),
      action(t("全局搜索","Search library"),()=>setShowOmniSearch(true)),
      action(t("界面语言：English","Language: 简体中文"),()=>void perform(()=>useAexusStore.getState().setSetting("language",t("en-US","zh-CN")))),
    ];
  }
  function exportStudy(study:StudySet, format:StudyExportFormat) {
    const owner = {kind:"study" as const,id:study.id,title:study.title};
    if (format==="pdf") {setPdfOwner(owner);return;}
    if (format==="opkg") {setPackageOwner(owner);return;}
    void perform(async () => {
      if (format!=="png") return saveStudyAs(study,format,useAexusStore.getState().theme);
      const {pngMap,saveOutput} = await import("../mindmap/LiveCodeExport");
      await saveOutput(study.title,"png",async () => {
        const {workbook}=await api.getStudyWorkbook(study.id);
        const active=workbook.metadata.activeSheetId;
        const sheet=workbook.sheets.find(row=>row.id===active || !!row.foreignID && row.foreignID===active) ?? workbook.sheets[0];
        const host=libraryRoot.current;
        if (!sheet || !host?.isConnected) throw new Error(t("没有可导出的工作表","No sheet is available to export"));
        return pngMap(sheet,host,false,workbook.resources);
      });
    });
  }
  function entityMenu(entry:Entry,anchor:DOMRect,trigger?:HTMLElement|null){
    const doc=documents.find(d=>entry.kind==="document" && d.id===entry.id);
    const study=studySets.find(s=>entry.kind==="study" && s.id===entry.id);
    const actions=[action(t("打开","Open"),()=>openEntry(entry)),action(t("重命名…","Rename…"),()=>setSheet({type:"rename",entry}))];
    if (entry.kind === "folder") {
      actions.push(
        action(t("新建子文件夹…","New subfolder…"), () => setSheet({type:"folder",parent:entry.id})),
        action(t("移到文件夹…","Move to folder…"), () => setSheet({type:"move",entries:[entry]}))
      );
    }
    else {
      actions.push(action(t("详细信息…","Details…"),()=>setSheet({type:"info",entry})), action(t("编辑标签…","Edit tags…"),()=>setSheet({type:"tags",entry})),
        action(t("移到文件夹…","Move to folder…"),()=>setSheet({type:"move",entries:[entry]})),
        action((doc ?? study)?.isPinned?t("取消置顶","Unpin"):t("置顶","Pin"),()=>editShelf([entry.id],{isPinned:!(doc ?? study)?.isPinned})));
      const owner = doc ? {kind:"document" as const,id:doc.id,title:doc.title}
        : study ? {kind:"study" as const,id:study.id,title:study.title} : null;
      if (doc) actions.push(action(t("从文档新建学习集…","Create study set from document…"), () => newStudy([doc.id])));
      if (doc && doc.format !== "media" && doc.format !== "image") {
        actions.push(action(t("从目录一键生成学习集脑图…", "Generate study mind map from contents…"), () => {
          void (async () => {
            try {
              const created = await api.createStudySet(doc.title, [doc.id], doc.folderID ?? null);
              await refreshLibrary();
              setRoute({ kind: "study", studySetId: created.id, initialDocId: doc.id, openTocImport: true });
            } catch (err) {
              showToast(String(err));
            }
          })();
        }));
      }
      if (study) actions.push(action(t("关联文档…","Attach documents…"), () => setSheet({type:"attach",entry})));
      if (owner) actions.push(action(t("导出…","Export…"), () => {
        const choices = [action(t("笔记备份包…","Notebook package…"), () => setPackageOwner(owner))];
        const hasPdf = doc?.format === "pdf" || study?.documentIDs.some(id => activeDocs.some(d => d.id === id && d.format === "pdf"));
        if (hasPdf) choices.push(action(t("导出 PDF…","Export PDF…"), () => setPdfOwner(owner)));
        if (study) {
          choices.push(...directStudyFormats.map(format=>action(format.toUpperCase(),()=>exportStudy(study,format))));
          choices.push(action(t("脑图长图 (.png)…","Mind map image (.png)…"),()=>exportStudy(study,"png")));
        }
        show(anchor, choices);
      }));
    }
    actions.push({title:entry.kind==="folder"?t("删除文件夹…","Delete folder…"):t("移到回收站…","Move to trash…"),controlId:entry.kind==="document"?"reader.library.doc.trash":entry.kind==="study"?"reader.library.studySet.trash":undefined,destructive:true,run:()=>setSheet({type:entry.kind==="folder"?"purge":"trash",entries:[entry]})});
    show(anchor,actions,undefined,trigger);
  }
  const windowEventsRef = useRef<{ nativeMenu: (event: Event) => void; surface: (event: CustomEvent<PresentationRequest>) => void }>({
    nativeMenu: () => {},
    surface: () => {},
  });
  windowEventsRef.current = {
    nativeMenu(event: Event) {
      const id=(event as CustomEvent<unknown>).detail;
      if(typeof id!=="string") return;
      if(id==="review.sync_current" || id.startsWith("export.")) {
        const state=useAexusStore.getState();
        if(!menuStudyID || state.route.kind!=="library" || state.route.section!==section ||
          state.activeFolderId!==activeFolderId || state.activeTag!==activeTag || libraryRoot.current?.dataset.menuStudyId!==menuStudyID) return;
        const study=state.studySets.find(item=>item.id===menuStudyID && !item.isTrashed);
        if(!study) return;
        if(id==="review.sync_current") syncDeck(study.id);
        else {
          const ext=id.slice(7);
          const format=ext==="mind_png"?"png":ext==="pdf"||ext==="opkg"?ext:directStudyFormats.find(value=>value===ext);
          if(format) exportStudy(study,format);
        }
        return;
      }
      if(id==="view.toggle_sidebar")setSidebarVisible(!sidebar);
      if(id==="edit.select_all" && !hasModalFocus() && !hasInputFocus() && orderedIDs.length){setSelect(true);selectOne(orderedIDs);}
      if(id==="file.new_folder")setSheet({type:"folder",parent:activeFolderId});
      if(id==="file.new_notebook")setSheet({type:"notebook",parent:activeFolderId});
      if(id==="file.new_study")newStudy();
      if(id==="file.import_docs") importFiles();
      if(id==="file.import_pkg") packageImportMenu(headMenu.current?.getBoundingClientRect() ?? new DOMRect(80,64,0,0));
    },
    surface(event: CustomEvent<PresentationRequest>) {
      const request = event.detail;
      const { surface: s, isPresented, folderID, documentID, studySetID } = request;
      if (route.kind !== "library" || (s !== "appearance" && !s.startsWith("library-"))) return;

      if (pendingRequest.current && pendingRequest.current.id !== request.id) {
        finishPresentation(pendingRequest.current, false, "A newer request replaced the library presentation.");
      }
      pendingRequest.current = request;
      setRequestedSurface(request);
      const reject = () => {
        finishPresentation(request, false, t("当前项目与面板请求不匹配", "The requested item does not match the panel."));
        pendingRequest.current = null;
        setRequestedSurface(null);
      };
      if (!isPresented) {
        if (!matchesContext(request, sheet, activeFolderId)) { reject(); return; }
        if (s === "appearance") setAppearance(false);
        if (sheetSurface(sheet) === s) setSheet(null);
        if (menu?.surface === s) setMenu(null);
        return;
      }
      setMenu(null);
      setSheet(null);
      setPackageOwner(null);
      setPdfOwner(null);
      setAppearance(s === "appearance");
      if (s === "appearance") return;

      if (s === "library-new-folder") setSheet({type:"folder",parent:folderID ?? activeFolderId});
      else if (s === "library-new-studyset") setSheet({type:"study",documents:documentID ? [documentID] : [],parent:folderID ?? activeFolderId});
      else if (s === "library-sort") show(headMenu.current?.getBoundingClientRect() ?? new DOMRect(80,64,0,0),sortItems(),s);
      else if (s === "library-filter") show(filterButton.current?.getBoundingClientRect() ?? headMenu.current?.getBoundingClientRect() ?? new DOMRect(80,86,0,0),[],s);
      else if (s === "library-move") {
        const entry:Entry | undefined = documentID ? {kind:"document",id:documentID}
          : studySetID ? {kind:"study",id:studySetID} : folderID ? {kind:"folder",id:folderID} : undefined;
        if (entry) setSheet({type:"move",entries:[entry]}); else reject();
      } else if (s === "library-rename-folder" && folderID) setSheet({type:"rename",entry:{kind:"folder",id:folderID}});
      else if (s === "library-document-info" && documentID) setSheet({type:"info",entry:{kind:"document",id:documentID}});
      else if (s === "library-studyset-info" && studySetID) setSheet({type:"info",entry:{kind:"study",id:studySetID}});
      else reject();
    },
  };
  useEffect(()=>{
    const onMenu = (event: Event) => windowEventsRef.current.nativeMenu(event);
    const onSurface = (event: CustomEvent<PresentationRequest>) => windowEventsRef.current.surface(event);
    window.addEventListener("aexus-menu-action",onMenu);window.addEventListener("aexus-presentation",onSurface);
    return ()=>{window.removeEventListener("aexus-menu-action",onMenu);window.removeEventListener("aexus-presentation",onSurface);};
  },[]);
  useEffect(() => {
    if (!requestedSurface || pendingRequest.current?.id !== requestedSurface.id) return;
    const { surface, isPresented } = requestedSurface;
    const visible = surface === "appearance" ? appearance : sheetSurface(sheet) === surface || menu?.surface === surface;
    const applied = visible === isPresented && (!isPresented || matchesContext(requestedSurface, sheet, activeFolderId));
    finishPresentation(requestedSurface, applied, applied ? undefined : t("面板状态已改变", "The library panel changed before confirmation."));
    pendingRequest.current = null;
    setRequestedSurface(null);
  }, [requestedSurface, menu, sheet, appearance, activeFolderId, t]);
  useEffect(() => () => {
    if (pendingRequest.current) finishPresentation(pendingRequest.current, false, "The library closed before confirming.");
  }, []);
  function toggleOne(id:string) {
    focusedItem.current = id;
    setSelection(previous => updateLibrarySelection(orderedIDs, previous, id, "toggle"));
  }
  function selectOne(ids:string[]) {
    focusedItem.current = ids[0] ?? null;
    setSelection(replaceLibrarySelection(ids));
  }
  function activateCard(event:MouseEvent<HTMLButtonElement>, id:string, ordered:string[], open:()=>void) {
    if (platform === "macos" && event.ctrlKey) return;
    const toggle = platform === "macos" ? event.metaKey : event.ctrlKey;
    if (event.shiftKey) {
      focusedItem.current = id;
      setSelection(previous => updateLibrarySelection(ordered, previous, id, toggle ? "additiveRange" : "range"));
    } else if (toggle || select) {
      toggleOne(id);
    } else open();
  }
  useLiveCommands(request => {
    if (request.command !== "library.select" && request.command !== "snapshot-prepare-library") return undefined;
    const root = libraryRoot.current;
    if (!root || useAexusStore.getState().route.kind !== "library") throw new Error("Library is not mounted");
    if (request.command === "library.select") {
      const kind = librarySelectionKind(request.args.kind);
      if (!kind) throw new Error("Expected document, study, or review as the library item kind");
      return selectLibraryCard(request,root,kind,request.args.id ?? "",selectOne);
    }
    return prepareLibrarySnapshot(request,root,{
      navigate, select:selectOne,
      configure:(nextView,nextSheet) => {
        setSnapshotRequest(request.id); setView(nextView); setSidebar(true); setMenu(null); setAppearance(request.args.scene === "library-settings");
        setPackageOwner(null); setPdfOwner(null); setSheet(nextSheet);
        root.querySelector(".al-scroll")?.scrollTo(0,0);
      },
    });
  });
  const selectedSet = useMemo(() => new Set(selected), [selected]);
  const orderedIDs = useMemo(()=>trash
    ? [...visibleStudies.map(s=>"study:"+s.id),...visibleDocs.map(d=>"document:"+d.id)]
    : (section==="documents"?visibleDocs:visibleStudies).map(item=>item.id),[section,trash,visibleDocs,visibleStudies]);
  const scrollPane = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const pane = scrollPane.current;
    if (!pane || trash || view !== "grid") return;
    const cardWidth = section==="studySets" || section==="review" ? 190 : 160;
    const observer = new ResizeObserver(([entry]) => {
      const usable = entry.contentRect.width;
      const columns = Math.max(1, Math.floor((usable + 44) / (cardWidth + 44)));
      const gap = cardWidth===160 && columns>1 ? Math.min(96,Math.max(44,Math.floor((usable-columns*cardWidth)/(columns-1)))) : 44;
      pane.style.setProperty("--shelf-count", String(columns));
      pane.style.setProperty("--shelf-gap", gap+"px");
    });
    observer.observe(pane);
    return () => observer.disconnect();
  }, [section,view,coverRevision]);
  function restore(entries:Entry[]) {
    void perform(async()=>{
      const count=await api.restoreTrash(trashSelection(entries));
      await refreshLibrary();
      selectOne([]);setSelect(false);
      showToast(t(`已恢复 ${count} 项`,`Restored ${count} items`));
    });
  }
  function shelfControls(entry:Entry) {
    const id=trash?entry.kind+":"+entry.id:entry.id;
    const nativeDragIds = !trash && entry.kind === "document"
      ? () => {
          const batch = selectedSet.has(entry.id) ? chosen.filter(cid => docsById.has(cid)) : [];
          return batch.length ? batch : [entry.id];
        }
      : undefined;
    return {
      itemID:id, selected:selectedSet.has(id), batchMode:trash||select, onToggle:()=>toggleOne(id),
      draggableId:trash?undefined:entry.id,
      nativeDragIds,
      onOpen:(event:MouseEvent<HTMLButtonElement>)=>activateCard(event,id,orderedIDs,()=>trash?toggleOne(id):openEntry(entry)),
      onMenu:(event:MouseEvent<HTMLElement>)=>trash?show(rect(event),[
        action(t("恢复","Restore"),()=>restore([entry])),
        {...action(t("永久删除…","Delete permanently…"),()=>setSheet({type:"purge",entries:[entry],fromTrash:true})),destructive:true},
      ],undefined,triggerOf(event)):entityMenu(entry,rect(event),triggerOf(event)),
    };
  }
  function documentCard(d:AexusDocument){
    const entry:Entry={kind:"document",id:d.id};
    const badge=d.format==="image"?"IMG":d.format==="media"?t("媒体","Media"):formatName[d.format];
    const cardCount=stats?.documentCardCounts?.[d.id];
    const pages=Math.max(1,d.pageCount)+(d.format==="epub"?t(" 章"," chapters"):t(" 页"," pages"))+
      (cardCount!==undefined && cardCount>0 ? t(` · ${cardCount} 卡`,` · ${cardCount} cards`) : "");
    const progress=(Number.isFinite(d.readingProgress)?Math.round(Math.max(0,Math.min(1,d.readingProgress))*100):0)+"%";
    const folder=foldersById.get(d.folderID ?? "")?.name;
    return <DocumentShelfItem key={d.id} doc={d} badge={badge} pageCount={!shelfTable && d.format!=="image" && d.pageCount>0?d.pageCount:undefined}
      pinned={d.isPinned} kind="document" {...shelfControls(entry)} subtitle={shelfTable?badge:folder || d.tags[0]} description={badge+" · "+pages+" · "+progress}
      rowColumns={shelfTable && <ShelfTableCells folder={folder ?? t("根目录","Root")} tags={d.tags} count={pages} review={progress}
        bytes={d.fileSize} date={d.lastOpenedAt ?? d.updatedAt}/>}
      />;
  }
  function studyCard(s:StudySet,review=false){
    const entry:Entry={kind:"study",id:s.id};
    const linked=linkedByStudy.get(s.id) ?? [];
    const common={itemID:s.id,selected:selectedSet.has(s.id),batchMode:select,onToggle:()=>toggleOne(s.id)};
    if (!review) return <StudyShelfItem key={s.id} {...shelfControls(entry)} study={s} linked={linked} folder={foldersById.get(s.folderID ?? "")?.name}
      rows={shelfTable} batch={previewBatch} summary={rankItems?.[s.id]} moreControlId={"reader.library.studySet.more."+s.id}
      />;
    const deck=decks.get(s.id), due=deck?.due ?? 0, total=deck?.total ?? 0, fresh=deck?.fresh ?? 0;
    const metrics=t(`${total} 张卡片 · ${due} 张待复习`,`${total} cards · ${due} due`);
    const start=()=>setRoute({kind:"review",studySetId:s.id});
    return <ShelfItem key={s.id} {...common} kind="review" title={s.title} moreControlId={"reader.library.reviewDeck.more."+s.id}
      openControlId={"reader.review.deck."+s.id} due={due} description={metrics+" · "+t(`${fresh} 张新卡片`,`${fresh} new`)}
      subtitle={view==="rows"?metrics:undefined} onPlay={view==="rows"?start:undefined}
      onOpen={event=>activateCard(event,s.id,orderedIDs,start)} onMenu={event=>show(rect(event),[
        action(t("开始复习","Start review"),start),action(t("同步学习集卡片","Sync study cards"),()=>syncDeck(s.id)),
        action(t("导出 Anki…","Export Anki…"),()=>exportStudy(s,"apkg"))
      ],undefined,triggerOf(event))}>
      <DeckCover cards={deck?.preview ?? []} doc={linked[0]} compact={view==="rows"}/>
    </ShelfItem>;
  }
  const viewItems=():LibraryAction[]=>[
    ...(section === "trash" ? [] : [
      {...action(t("封面网格","Cover grid"),()=>setView("grid")),checked:view==="grid"},
      {...action(t("详细列表","Detailed list"),()=>setView("rows")),checked:view==="rows"},
    ]),
    {title:t("排序","Sort"),controlId:"reader.library.sortMenu",children:sortItems(),separatorBefore:section!=="trash"},
    {title:t("界面主题","Interface theme"),controlId:"reader.library.themeButton",children:themeItems()},
    ...(section === "trash" ? [] : [
      {...action(t("新建笔记本…","New notebook…"),()=>setSheet({type:"notebook",parent:activeFolderId}),"library.menu.createBlankNotebook"),separatorBefore:true},
      action(t("新建文件夹…","New folder…"),()=>setSheet({type:"folder",parent:activeFolderId})),
      action(t("新建学习集…","New study set…"),()=>newStudy(section==="documents" ? chosen : [])),
      action(t("导入学习集备份…","Import study set backup…"),()=>importFiles("packages")),
    ]),
    {...action(t("快捷键指南","Keyboard shortcuts"),()=>setShowShortcuts(true)),separatorBefore:true},
  ];
  const shelfClass=view==="grid"?"al-grid":"al-rows";
  const filterIndicator = Boolean(format !== "all" || readStatus !== "all" || activeTag || (scope !== "all" && scope !== "recent"));
  const hasFilters = filterIndicator || scope !== "all";
  const noMatches = <LibraryEmpty kind="search" action={clearFilters}/>;
  function resetFilters() { setFormat("all"); setScope("all"); setReadStatus("all"); if (activeTag) setActiveTag(null); }
  function clearFilters() { setFind(false); setQuery(""); resetFilters(); }
  const chosen = useMemo(() => selectedSet.size ? orderedIDs.filter(id=>selectedSet.has(id)) : [], [orderedIDs,selectedSet]);
  const menuStudyID = (section==="studySets" || (section==="review" && reviewSummaries!==null)) && selected.length===1 && chosen.length===1 ? chosen[0] : undefined;
  const selectionActive = select || chosen.length > 0;
  const visibleTrash = trash ? new Set(chosen) : null;
  const selectedEntries = visibleTrash ? allTrashedEntries.filter(e=>visibleTrash.has(e.kind+":"+e.id)) : chosen.map(id => ({kind:section === "documents" ? "document" as const : "study" as const,id}));
  const toggleSelection=()=>{setSelect(!selectionActive);selectOne([]);};
  const allSelectedPinned = selectedEntries.length > 0 && selectedEntries.every(entry =>
    (entry.kind === "document" ? docsById : studiesById).get(entry.id)?.isPinned === true
  );

  // Mirror LibraryKeyboardAndSelection.swift without consuming keys from editors or dialogs.
  const shelfKeyRef = useRef<(event: KeyboardEvent) => void>(() => {});
  const shelfKeyEnabled = !(busy || sheet || menu || appearance || packageOwner || pdfOwner ||
    section === "backup" || section === "versions" || (section === "review" && reviewSummaries === null));
  shelfKeyRef.current = (event: KeyboardEvent) => {
    if (!shelfKeyEnabled) return;
    const state = useAexusStore.getState();
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.altKey ||
      state.route !== route || state.showOmniSearch || state.showShortcuts || hasInputFocus(event.target)) return;
    const mod = platform === "macos" ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
    const plain = !event.metaKey && !event.ctrlKey;
    const key = event.key.toLowerCase();
    if (mod && !event.shiftKey && key === "f") {
      event.preventDefault();
      setFind(true);
      search.current?.focus();
      return;
    }
    if (plain && !event.shiftKey && key === "escape") {
      if (selectionActive) { event.preventDefault(); setSelect(false); selectOne([]); }
      else if (find) { event.preventDefault(); setQuery(""); setFind(false); }
      return;
    }
    if (!orderedIDs.length) return;
    if (mod && !event.shiftKey && key === "a") {
      event.preventDefault();
      setSelect(true);
      selectOne(orderedIDs);
      return;
    }
    if (trash) return;
    const cursor = focusedItem.current;
    const current = cursor && selectedSet.has(cursor) && chosen.includes(cursor) ? cursor : chosen[0];
    if (plain && ["ArrowLeft","ArrowRight","ArrowUp","ArrowDown"].includes(event.key)) {
      event.preventDefault();
      const pane = scrollPane.current;
      const stride = view === "grid" ? Number(pane?.style.getPropertyValue("--shelf-count")) || 1 : 1;
      const delta = key === "arrowleft" ? -1 : key === "arrowright" ? 1 : key === "arrowup" ? -stride : stride;
      const index = current ? Math.min(orderedIDs.length - 1, Math.max(0, orderedIDs.indexOf(current) + delta)) : 0;
      const id = orderedIDs[index];
      focusedItem.current = id;
      setSelection(previous => event.shiftKey
        ? updateLibrarySelection(orderedIDs,previous,id,"range")
        : replaceLibrarySelection([id]));
      const button = pane?.querySelector<HTMLButtonElement>('.al-card-open[data-library-id="' + CSS.escape(id) + '"]');
      button?.focus({preventScroll:true});
      button?.scrollIntoView({block:"nearest",inline:"nearest"});
      return;
    }
    if (!current || event.shiftKey || event.repeat) return;
    const button = event.target instanceof Element ? event.target.closest("button") : null;
    if (plain && button && button.dataset.libraryId !== current) return;
    const entry:Entry = {kind:section === "documents" ? "document" : "study",id:current};
    if (plain && key === "enter") {
      event.preventDefault();
      if (section === "review") setRoute({kind:"review",studySetId:current});
      else openEntry(entry);
    } else if ((plain && key === " ") || (mod && key === "i")) {
      event.preventDefault();
      setSheet({type:"info",entry});
    } else if ((plain || mod) && section !== "review" && (key === "delete" || key === "backspace")) {
      event.preventDefault();
      setSheet({type:"trash",entries:selectedEntries});
    }
  };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => shelfKeyRef.current(event);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  function editShelf(ids:string[], change:{folderID:string|null} | {isTrashed:true} | {isPinned:boolean}) {
    void perform(async () => {
      // A menu may outlive the final progress write. Read the current rows once per batch.
      const selected = new Set(ids);
      try {
        if (section==="documents") {
          await Promise.all(ids.map(waitForReaderWrites));
          for (const doc of await api.listDocuments()) {
            if (selected.has(doc.id) && (!("isPinned" in change) || doc.isPinned!==change.isPinned)) await api.updateDocument({...doc,...change});
          }
        } else {
          for (const study of await api.listStudySets()) {
            if (selected.has(study.id) && (!("isPinned" in change) || study.isPinned!==change.isPinned)) await api.updateStudySet({...study,...change});
          }
        }
      } finally {
        await refreshLibrary();
      }
    });
  }
  function updateDraggedEntries(entryId:string, change:{folderID:string|null} | {isTrashed:true}) {
    if ((section !== "documents" && section !== "studySets") || !orderedIDs.includes(entryId)) return;
    editShelf(selectedSet.has(entryId) ? chosen : [entryId],change);
  }
  nativeShelfEditRef.current = (ids, change) => {
    if (section !== "documents" || !ids.length) return;
    editShelf(ids, change);
  };
  const moveEntryToFolder = (entryId:string,folderID:string|null) => updateDraggedEntries(entryId,{folderID});
  const trashEntry = (entryId:string) => updateDraggedEntries(entryId,{isTrashed:true});
  function folderTarget(folderID:string|null): React.HTMLAttributes<HTMLElement> {
    return {
      onDragOver(e) {
        if (!e.dataTransfer.types.includes("application/x-aexus-document")) return;
        e.preventDefault();
        e.currentTarget.classList.add("al-drop-target");
      },
      onDragLeave(e) {
        if (!(e.relatedTarget instanceof Node) || !e.currentTarget.contains(e.relatedTarget)) e.currentTarget.classList.remove("al-drop-target");
      },
      onDrop(e) {
        e.currentTarget.classList.remove("al-drop-target");
        const id = e.dataTransfer.getData("application/x-aexus-document");
        if (!id) return;
        e.preventDefault();
        moveEntryToFolder(id,folderID);
      },
    };
  }
  const path = [];
  for (let item = folder; item && path.length < folders.length; item = foldersById.get(item.parentID ?? "")) path.push(item);
  const itemCount = orderedIDs.length + subfolders.length;
  const searchLabel = section==="documents" ? t("搜索文档","Search documents") : section==="studySets" ? t("搜索学习集","Search study sets")
    : section==="review" ? t("搜索卡片组","Search decks") : t("搜索回收站","Search trash");
  const folderCards=subfolders.map(f=><div className="al-folder-tile" key={f.id} data-library-folder={f.id} {...folderTarget(f.id)}>
            <ShelfItem rowColumns={shelfTable && <ShelfTableCells count={t((folderCounts.get(f.id) ?? 0)+" 项",(folderCounts.get(f.id) ?? 0)+" items")} date={f.createdAt}/>}
              moreControlId={"reader.library.folder.more." + f.id} title={f.name} onOpen={()=>navigate(section==="studySets"?"studySets":"documents",f.id)} onMenu={e=>entityMenu({kind:"folder",id:f.id},rect(e),triggerOf(e))}><FolderCover/></ShelfItem></div>);

  function table(study:boolean) {
    return <section className="al-rows al-study-table">
      <ShelfTableHeader study={study} sort={sort} ascending={ascending} choose={field=>{
        if(sort===field || study && field==="updated" && sort==="recent") setAscending(!ascending);
        else {setSort(field);setAscending(field==="name");}
      }}/>
      {!trash && folderCards}{study?visibleStudies.map(s=>studyCard(s)):visibleDocs.map(documentCard)}
    </section>;
  }
  const dropFilesRef = useRef((files: readonly File[], dest: string | null, tag: string | null, hasDirs = false) => { void files; void dest; void tag; void hasDirs; });
  dropFilesRef.current = (files: readonly File[], dest: string | null, tag: string | null, hasDirs = false) => {
    if (busyRef.current) {
      showToast(t("正在处理其他操作，请稍后再拖入文件", "Another operation is in progress; drop files again shortly"));
      return;
    }
    const items = Array.from(files);
    if (!items.length) {
      if (hasDirs) showToast(t("请使用「导入笔记包目录」导入文件夹", "Use Import notebook package folders for directories"));
      return;
    }
    const CHUNK_BYTES = 2 * 1024 * 1024;
    void perform(async () => {
      let stageDir = "";
      try {
        stageDir = await api.createDropStage();
        const staged: string[] = [];
        const stageFailures: string[] = [];
        for (const [idx, file] of items.entries()) {
          const relRaw = (file as File & { webkitRelativePath?: string }).webkitRelativePath;
          const rel = relRaw || `file-${idx}/${file.name || "dropped-file"}`;
          try {
            let stagedPath = "";
            if (file.size === 0) {
              stagedPath = await api.appendDropStageChunk(stageDir, rel, new Uint8Array(0), false);
            } else {
              for (let offset = 0; offset < file.size; offset += CHUNK_BYTES) {
                const slice = file.slice(offset, Math.min(file.size, offset + CHUNK_BYTES));
                const buf = new Uint8Array(await slice.arrayBuffer());
                stagedPath = await api.appendDropStageChunk(stageDir, rel, buf, offset > 0);
              }
            }
            if (stagedPath) staged.push(stagedPath);
          } catch (cause) {
            stageFailures.push((file.name || rel) + " · " + String(cause));
          }
        }
        if (staged.length) await importPaths(staged, dest, false, tag);
        if (stageFailures.length) setError(prev => [prev, ...stageFailures].filter(Boolean).join("\n"));
        else if (hasDirs) showToast(t("已跳过拖入的文件夹，请使用「导入笔记包目录」", "Dropped folders were skipped; use Import notebook package folders"));
      } finally {
        if (stageDir) await api.cleanupStagedDrop(stageDir).catch(() => {});
      }
    });
  };
  return <div className="al-library" ref={libraryRoot} data-library-section={section} data-menu-study-id={menuStudyID} data-snapshot-request={snapshotRequest || undefined} aria-label={t("资料库","Library")}
    onDragOver={e => {
      if (platform !== "windows") return;
      if (isNativeDocumentDragActive()) {
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
        if (dragging) setDragging(false);
        updateNativeDropHoverAtCss(e.clientX, e.clientY);
        return;
      }
      if (!dropAllowedRef.current || document.querySelector("dialog[open]")) return;
      if (!e.dataTransfer.types.includes("Files") || e.dataTransfer.types.some(type => type.startsWith("application/x-aexus-"))) return;
      e.preventDefault();
      if (!dragging) setDragging(true);
    }}
    onDragLeave={e => {
      if (platform !== "windows") return;
      if (!(e.relatedTarget instanceof Node) || !e.currentTarget.contains(e.relatedTarget)) {
        clearNativeDropHover();
        setDragging(false);
      }
    }}
    onDrop={e => {
      clearNativeDropHover();
      if (dragging) setDragging(false);
      if (platform !== "windows") return;
      if (e.dataTransfer.types.some(type => type.startsWith("application/x-aexus-"))) return;
      const droppedFileNames = Array.from(e.dataTransfer.files ?? []).map(f => f.name).filter(Boolean);
      const own = resolveOwnNativeDomDrop(droppedFileNames);
      if (own.own) {
        e.preventDefault();
        applyOwnNativeDropAtCss(own.documentIds, e.clientX, e.clientY);
        return;
      }
      if (!dropAllowedRef.current || document.querySelector("dialog[open]")) return;
      const dropItems = Array.from(e.dataTransfer.items ?? []);
      let hasDirs = false;
      const realFiles: File[] = [];
      if (dropItems.length) {
        for (const item of dropItems) {
          if (item.kind !== "file") continue;
          const entry = (item as DataTransferItem & { webkitGetAsEntry?: () => { isDirectory?: boolean } | null }).webkitGetAsEntry?.();
          if (entry?.isDirectory) { hasDirs = true; continue; }
          const file = item.getAsFile();
          if (file) realFiles.push(file);
        }
      } else {
        realFiles.push(...Array.from(e.dataTransfer.files ?? []));
      }
      if (!realFiles.length && !hasDirs) return;
      e.preventDefault();
      const target = document.elementFromPoint(e.clientX, e.clientY);
      const rootDrop = target?.closest('[data-control-id="reader.sidebar.row.documents"], [data-control-id="reader.sidebar.row.studysets"], [data-library-root]');
      const dest = rootDrop ? null : target?.closest<HTMLElement>("[data-library-folder]")?.dataset.libraryFolder ?? dropFolder.current;
      dropFilesRef.current(realFiles, dest, dropTag.current, hasDirs);
    }}>
    <div id="library-sidebar" className="al-sidebar-slot" data-expanded={sidebar} inert={!sidebar || backupNeedsReload}><LibrarySidebar section={section} recentScope={scope==="recent"} categories={categoryTree} showTags={showTags} toggle={()=>setSidebarVisible(false)} nav={navigate} onOpenStudy={id=>confirmLeaveBackup(()=>setRoute({kind:"study",studySetId:id}))} onSelectRecent={()=>{navigate("studySets",null,undefined,"recent");}} newCategory={parentName=>setSheet({type:"newTag",parentName})}
      categoryMenu={(parentName,anchor)=>show(anchor,[action(t("新建子分类…","New subcategory…"),()=>setSheet({type:"newTag",parentName}))])} newFolder={()=>confirmLeaveBackup(()=>setSheet({type:"folder",parent:null}))}
      folderActions={(anchor,expand,trigger)=>toggleMenu("library-folder-actions",anchor,[
        action(t("新建文件夹…","New folder…"),()=>confirmLeaveBackup(()=>{expand();setSheet({type:"folder",parent:null});})),
        ...(activeFolderId ? [action(t("新建子文件夹…","New subfolder…"),()=>confirmLeaveBackup(()=>{expand();setSheet({type:"folder",parent:activeFolderId});}))] : []),
        action(t("导入到当前文件夹…","Import into current folder…"),()=>importFiles()),
      ],trigger)}
      menuOpen={menu?.surface === "library-sidebar"} showMenu={(anchor,trigger)=>toggleMenu("library-sidebar",anchor,shellItems(),trigger)} folderMenu={(id,pos)=>entityMenu({kind:"folder",id},pos)}
      onMove={(id,folderId)=>moveEntryToFolder(id,folderId)} onTrash={trashEntry} settingsOpen={appearance} onOpenSettings={()=>setAppearance(true)}/></div>
    <main className="al-main">
      {platform==="macos" && <div className="al-safe" data-tauri-drag-region/>}
      {!utility && <header className="al-header" data-tauri-drag-region>
        <div>{!sidebar && <><button className="al-icon" data-control-id="reader.library.expandSidebarButton" aria-controls="library-sidebar" aria-expanded={false} aria-label={t("展开侧栏","Show sidebar")} onClick={()=>setSidebarVisible(true)}><LibraryGlyph name="sidebar" size={18.5}/></button>
          <button className="al-icon" data-control-id="reader.library.headerSettingsButton" aria-haspopup="dialog" aria-expanded={appearance} aria-label={t("设置","Settings")} title={t("设置","Settings")} onClick={()=>setAppearance(true)}><Settings size={17}/></button></>}
        </div>
        {folder && (section==="documents" || section==="studySets") ? <nav className="al-path" aria-label={t("文件夹路径","Folder path")}>
          <button className="al-icon" aria-label={t("返回上一级","Parent folder")} onClick={()=>setActiveFolderId(folder.parentID ?? null)}><ChevronLeft size={13.5}/></button>
          <div>
            <button data-library-root {...folderTarget(null)} onClick={()=>setActiveFolderId(null)}>{title}</button>
            {path.reverse().map(f=><span key={f.id}><ChevronRight size={12.5}/>
              <button data-library-folder={f.id} {...folderTarget(f.id)} aria-current={f===folder?"page":undefined}
                onClick={()=>setActiveFolderId(f.id)}>{f.name}</button></span>)}
          </div>
          {itemCount>0 && <small>{itemCount}</small>}
        </nav> : <h1 data-tauri-drag-region title={t(`${title}，${itemCount} 项`,`${title}, ${itemCount} items`)}>{title}</h1>}
        <div><button className="al-icon" data-control-id="reader.library.displayOptions" ref={headMenu} aria-haspopup="menu" aria-expanded={menu?.surface === "library-display" || menu?.surface === "library-sort"} aria-label={t("显示与操作","Display and actions")} onClick={e=>toggleMenu("library-display",rect(e),viewItems(),e.currentTarget)}><LibraryGlyph name="more" size={18.5}/></button>
          <button className="al-icon" data-control-id="reader.library.help" aria-label={t("快捷键帮助","Keyboard shortcuts")} onClick={()=>setShowShortcuts(true)}><LibraryGlyph name="help" size={18.5}/></button></div>
      </header>}
      {!utility && <div className="al-actions">
        <div className="al-tools"><button data-control-id="reader.library.batchSelectButton" aria-pressed={selectionActive} onClick={toggleSelection}>{selectionActive?t("完成","Done"):t("选择","Select")}</button>
          <div className="al-find" data-expanded={find} onBlur={e=>{
            if (!query && !e.currentTarget.contains(e.relatedTarget)) setFind(false);
          }}>
            <button className="al-icon al-search-toggle" aria-label={t("搜索当前书库","Search current library")} aria-expanded={find}
              onClick={()=>{setFind(true);search.current?.focus();}}><LibraryGlyph name="search" size={18.5}/></button>
            <input data-control-id="reader.library.searchField" ref={search} aria-label={searchLabel} placeholder={searchLabel} disabled={!find}
            onCompositionStart={()=>{composingSearch.current=true;}}
            onCompositionEnd={e=>{composingSearch.current=false;setQuery(e.currentTarget.value);}}
            onChange={e=>{if(!composingSearch.current) setQuery(e.currentTarget.value);}}
            onKeyDown={e=>{
              if (e.key!=="Escape" || composingSearch.current || e.nativeEvent.isComposing || e.nativeEvent.keyCode===229) return;
              e.preventDefault();
              e.currentTarget.blur();
            }}/>
            {find && <button className="al-icon al-search-clear" aria-label={query?t("清空搜索","Clear search"):t("收起搜索","Close search")}
              onMouseDown={e=>e.preventDefault()} onClick={()=>{
                if (!query) { setFind(false); return; }
                search.current!.value="";
                setQuery("");
                search.current!.focus();
              }}><ReaderGlyph kind="close" size={10.5}/></button>}
          </div>
        </div>
        {section!=="trash" && <button className="al-center-button" data-control-id="reader.library.filterButton" ref={filterButton}
          aria-label={t("显示范围与筛选","Scope and filters")} data-filtered={filterIndicator || undefined}
          aria-haspopup="menu" aria-expanded={menu?.surface === "library-filter"}
          onClick={e=>menu?.surface === "library-filter" ? closeMenu() : show(rect(e),[],"library-filter")}>
          <span>{filterIndicator ? t("筛选","Filter") : scopeNames[scope]}<ChevronDown size={10}/></span><ReaderGlyph kind="filter" size={18.5}/>
        </button>}
        <div className="al-tools">{section!=="trash" && <button className="al-primary" data-control-id="reader.library.newButton" disabled={busy}
          aria-haspopup="menu" aria-expanded={menu?.surface === "library-review-options" || menu?.surface === "library-creation"}
          onClick={event=>primaryMenu(rect(event), event.currentTarget)}><ReaderGlyph kind={section === "review" ? "play" : "plus"} size={18.5}/>
          {section === "documents" ? t("导入","Import") : section === "review" ? t("复习","Review") : t("新建","New")}</button>}</div>
      </div>}
      {error && <div className="al-error al-alert" role="alert"><span>{error}</span><button aria-label={t("关闭","Dismiss")} onClick={()=>setError("")}><X size={15}/></button></div>}
      {busy && <p role="status" className="al-progress">{t("正在处理…","Working…")}</p>}
      {(format !== "all" || scope !== "all" || readStatus !== "all" || activeTag) && !utility && section !== "trash" && <div className="al-active-filters" role="region" aria-label={t("当前筛选条件","Active filters")}>
        {scope !== "all" && <button type="button" className="al-filter-chip" onClick={()=>setScope("all")}>{scopeNames[scope]}<X size={11}/></button>}
        {readStatus !== "all" && <button type="button" className="al-filter-chip" onClick={()=>setReadStatus("all")}>{readStatusNames[readStatus]}<X size={11}/></button>}
        {format !== "all" && <button type="button" className="al-filter-chip" onClick={()=>setFormat("all")}>{format === "image" ? t("图像","Images") : format === "media" ? t("媒体","Media") : formatName[format]}<X size={11}/></button>}
        {activeTag && <button type="button" className="al-filter-chip" onClick={()=>setActiveTag(null)}>#{activeTag}<X size={11}/></button>}
        <button type="button" className="al-filter-reset" onClick={clearFilters}>{t("清除筛选","Clear filters")}</button>
      </div>}
      {section === "trash" && <div className="al-trash-bar">
        <span>{t(`${documents.length-activeDocs.length} 个文档、${studySets.length-activeStudies.length} 个学习集`, `${allTrashedEntries.length} items in Trash`)}{query.trim() ? t(`（当前匹配 ${itemCount} 项）`, ` (${itemCount} matching)`) : ""}</span>
        <div>
          <button type="button" data-control-id="library.trash.restoreSelected" disabled={busy || !selectedEntries.length} onClick={()=>restore(selectedEntries)}>{t("恢复所选","Restore selected")}</button>
          <button type="button" className="al-danger" disabled={busy || !allTrashedEntries.length}
            title={t("右键可全部恢复","Right-click to restore all")}
            onContextMenu={e=>{e.preventDefault();show(rect(e),[action(t("全部恢复","Restore all"),()=>restore(allTrashedEntries))]);}}
            onClick={()=>setSheet({type:"purge",entries:allTrashedEntries,fromTrash:true})}>{t("清空回收站","Empty Trash")}</button>
        </div>
      </div>}
      {selectionActive && <div className="al-batch">
        <span>{t(`已选择 ${chosen.length} 项`, `${chosen.length} selected`)}</span>
        <button className="al-batch-accent" onClick={()=>selectOne(chosen.length===orderedIDs.length ? [] : orderedIDs)}>{chosen.length===orderedIDs.length && orderedIDs.length > 0 ? t("取消全选","Deselect all") : t("全选","Select all")}</button>
        <i aria-hidden="true"/>
        {trash ? <>
          <button disabled={!chosen.length} onClick={()=>restore(selectedEntries)}>{t("恢复","Restore")}</button>
          <button className="al-danger" disabled={!chosen.length} onClick={()=>setSheet({type:"purge",entries:selectedEntries,fromTrash:true})}>{t("永久删除…","Delete permanently…")}</button>
        </> : <>
        {section === "documents" && <button disabled={!chosen.length} onClick={()=>newStudy(chosen)}><ReaderGlyph kind="notebook" size={14}/>{t("创建学习集","New study set")}</button>}
        {section === "review" && <button disabled={chosen.length!==1} onClick={()=>setRoute({kind:"review",studySetId:chosen[0]})}><ReaderGlyph kind="play" size={13}/>{t("开始复习","Start review")}</button>}
        <button disabled={!chosen.length} onClick={()=>setSheet({type:"move",entries:selectedEntries})}><ReaderGlyph kind="folder" size={14}/>{t("移动","Move")}</button>
        <button disabled={!chosen.length} onClick={()=>editShelf(chosen,{isPinned:!allSelectedPinned})}><Star size={13} strokeWidth={1.6}/>{allSelectedPinned ? t("取消收藏","Unpin") : t("收藏","Pin")}</button>
        <button disabled={!chosen.length} onClick={()=>setSheet({type:"batchTags",entries:selectedEntries})}><Tag size={13} strokeWidth={1.6}/>{t("标签","Tags")}</button>
        <button disabled={!chosen.length} onClick={()=>setSheet({type:"trash",entries:selectedEntries})}><ReaderGlyph kind="trash" size={14}/>{t("移入回收站","Trash")}</button>
        <button className="al-danger" disabled={!chosen.length} onClick={()=>setSheet({type:"purge",entries:selectedEntries})}>{t("直接删除…","Delete…")}</button>
        </>}
      </div>}
      <div ref={scrollPane} className="al-scroll" data-library-view={view} data-library-folder={activeFolderId ?? undefined} data-library-tag={activeTag ?? undefined} aria-busy={busy || catalogStatus === "loading" || (section === "review" && reviewSummaries === null)} key={utility ? section : section + "-" + coverRevision}>
        {shelfTable && !trash && itemCount>0 && table(section==="studySets")}
        {!shelfTable && subfolders.length>0 && <section className="al-shelf"><h2>{t("文件夹","Folders")} · {subfolders.length}</h2><div className={shelfClass}>{folderCards}</div></section>}
        {section==="documents" && <>
          {!shelfTable && visibleDocs.length>0 && <section className="al-shelf">{!!subfolders.length && <h2>{folder?.name || (activeTag?"# "+activeTag:scopeNames[scope])} · {visibleDocs.length} {t("个文档","documents")}</h2>}<div className={shelfClass}>{visibleDocs.map(documentCard)}</div></section>}
          {!visibleDocs.length && !subfolders.length && (query || hasFilters ? noMatches :
            <LibraryEmpty kind="documents" folder={!!folder} action={()=>importFiles()} secondary={folder?undefined:importQuickstart}/>)}
        </>}
        {section==="studySets" && (visibleStudies.length>0 ? !shelfTable && <section className="al-shelf">
          {!!subfolders.length && <h2>{folder?.name || t("全部","All")} · {visibleStudies.length} {t("个学习集","study sets")}</h2>}
          <div className={shelfClass}>{visibleStudies.map(s=>studyCard(s))}</div></section> : !subfolders.length &&
          (query || hasFilters ? noMatches : <LibraryEmpty kind="studySets" folder={!!folder} action={()=>newStudy()} secondary={folder?undefined:()=>importFiles("packages")}/>))}
        {section==="review" && (reviewSummaries===null ? <p role="status">{t("正在读取卡片…","Loading cards…")}</p> : visibleStudies.length>0 ?
          <section className="al-shelf" aria-label={t("学习集卡片组","Study decks")}><div className={shelfClass}>{visibleStudies.map(s=>studyCard(s,true))}</div></section> :
          query || hasFilters ? noMatches : <LibraryEmpty kind="review" action={()=>navigate("studySets")}/>)}
        {section==="versions" && <VersionLibrary t={t} sidebarCollapsed={!sidebar} onExpandSidebar={()=>setSidebarVisible(true)} goBack={()=>navigate(lastShelf.current)}/>}
        {section==="backup" && <BackupLibrary t={t} sidebarCollapsed={!sidebar} onExpandSidebar={()=>setSidebarVisible(true)} onDirtyChange={onBackupDirtyChange} discardRef={discardBackupRef} goBack={()=>navigate(lastShelf.current)}/>}
        {trash && (itemCount ? <>
          {!!visibleStudies.length && <section className="al-shelf"><h2>{t("已删除的学习集","Deleted study sets")} · {visibleStudies.length}</h2>{table(true)}</section>}
          {!!visibleDocs.length && <section className="al-shelf"><h2>{t("已删除的文档","Deleted documents")} · {visibleDocs.length}</h2>{table(false)}</section>}
        </> : query ? noMatches : <LibraryEmpty kind="trash" action={()=>navigate("documents")}/>)}
      </div>
    </main>
    {menu?.surface === "library-filter"
      ? <LibraryFilterPopover anchor={menu.anchor} trigger={filterButton} groups={filterGroups()} reset={hasFilters ? resetFilters : undefined} close={closeMenu}/>
      : menu && <ActionMenu key={menu.nonce} {...menu} close={closeMenu}/>}

    {sheet && <LibrarySheet key={JSON.stringify(sheet)} request={sheet} close={()=>setSheet(null)} completed={()=>{setSheet(null);setSelect(false);selectOne([]);}}/>}
    <Suspense fallback={null}>{packageOwner && <LibraryPackageExport owner={packageOwner} onClose={() => setPackageOwner(null)}/>}
    {pdfOwner && <DocumentPdfExport title={pdfOwner.title} documentId={pdfOwner.kind === "document" ? pdfOwner.id : undefined}
      studySetId={pdfOwner.kind === "study" ? pdfOwner.id : undefined} onClose={() => setPdfOwner(null)}/>}</Suspense>
    {appearance && <ThemePopover anchor="left" libraryOptions={{showTags, onToggleTags:()=>setShowTags(v=>!v), onOpenBackup:()=>{setAppearance(false);navigate("backup");}}} onClose={()=>setAppearance(false)}/>}
    {dragging && <div className="al-drop" role="status">{t("松开以导入文档","Drop to import documents")}</div>}
  </div>;
}
