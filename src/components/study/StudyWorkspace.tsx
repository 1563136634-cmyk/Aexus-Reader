import { canLeaveReader, leaveNotebookFor, useNotebookSession } from "../../store/useNotebookSession";
import { flushReaderPositions } from "../reader/readerPersistence";
import { pendingStudyCard } from "./StudyCardModel";
import { StudyDocumentList } from "./StudyDocumentList";
import { StudyNavigatorSidebar } from "./StudyNavigatorSidebar";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { saveStudyAs } from "../../api/studyExport";
import { handleNativeDocumentPointerDown, wasNativeDragClickSuppressed } from "../../store/nativeFileDrag";
import { ReaderGlyph } from "../common/ReaderGlyph";
import { shortcutKeyLabel } from "../common/ShortcutCatalog";
import { ReaderPopoverMenu, splitGlyphFor, StudyQuickManagePopover, StudySplitLayoutPopover, type PopoverMenuSection } from "./StudyPopoverPanels";
import { DocumentTabPreview, StudyDocumentStrip } from "./StudyDocumentStrip";
import { StudyPageJump } from "./StudyPageJump";
import { api } from "../../api/tauri";
import { canUseNativeContextMenu, showNativeContextMenu, type NativeMenuSpec } from "../../api/nativeContextMenu";
import { useText } from "../../store/i18n";
import { finishPresentation } from "../../store/presentationAck";
import { dispatchLiveCommand, useLiveCommands } from "../../store/liveCommands";
import { guardLiveDeparture } from "../../store/liveReaderActions";
import { hasInputFocus } from "../../store/desktopCommands";
import { adoptCommittedStudy, useAexusStore, useAexusFields } from "../../store/useAexusStore";
import type { AexusDocument, Excerpt, ReaderToolMode, SplitOrientation, StudySet, StudyViewMode, Topic } from "../../types/aexus";
import { HIGHLIGHT_PALETTE } from "../../types/aexus";
import { ThemePopover } from "../common/ThemePopover";
import { MindMapWorkspace, type MindMapWorkspaceHandle } from "../mindmap/MindMapWorkspace";
import { studySession } from "../mindmap/WorkbookSession";
import { LibraryPackageExport } from "../library/LibraryPackageExport";
import { pngMap, saveOutput } from "../mindmap/LiveCodeExport";
import { DocumentPdfExport } from "../reader/DocumentPdfExport";
import { DocumentReaderPane, supportedReaderTools } from "../reader/DocumentReaderPane";
import { StudyResearchDrawer, runResearchBrowser } from "./StudyResearchDrawer";

import { chooseStudyReference, StudyComparison } from "./StudyComparison";
import { reloadPersistedLayout } from "./studyLayoutReload";
import { orderedTabs, useStudyControls } from "./studyLiveControls";
import { useStudyQuickActions, type StudyQuickActionReceipt } from "./studyQuickActions";
import { useStudyReaderToc } from "./studyReaderToc";
import { useStudyCardTitleEditing } from "./studyCardTitleEditing";
import { useReaderOrganizer } from "../reader/useReaderOrganizer";
import { useStudyExcerptPicker } from "./useStudyExcerptPicker";
import { StudyExcerptPicker } from "./StudyExcerptPicker";
import { useRecordedStudyHost } from "./useRecordedStudyHost";
import { useReaderResearchCommand } from "../reader/readerResearchCommand";
import { StudyCards } from "./StudyCards";
import { useStudyColorRevision } from "./useStudyColorRevision";
import { Control, modes, orientations, Popup, readerMenuTools, toolsForReader, updateStudy } from "./StudyControls";
import { StudyReaderGlyph } from "./StudyReaderGlyph";
import { StudySplitDivider, dividerThickness, type StudySplitDrag } from "./StudySplitDivider";
import { indexStudySources, type SourceLocation } from "./studySourceLocations";
import { TocToMindMapDialog } from "./TocToMindMapDialog";
import type { StudyTocImportRequest } from "../mindmap/StudyTocImportPlan";
import "./StudyWorkspace.css";

interface Props { studySetId: string; initialDocId?: string; initialPage?: number; openTocImport?: boolean }
type Menu = "link" | "layout" | "more" | "documents" | "attach" | "excerpts" | "study" | "auto" | "sources" | "lasso";

type LinkMode = "both" | "docToMap" | "mapToDoc" | "none";
type UIRequest = { id?:string; surface:string; isPresented:boolean; studySetID?:string; documentID?:string; nodeID?:string; folderID?:string };
type Jump = Pick<SourceLocation, "rects" | "mediaRange"> & { pageIndex: number; excerptId?: string; nonce: number; documentId: string };

function StudyAttachPanel({ documents, linked, onAttach }: {
  documents: AexusDocument[];
  linked: string[];
  onAttach: (id: string) => void;
}) {
  const t = useText();
  const [query, setQuery] = useState("");
  const candidates = useMemo(() => {
    const mounted = new Set(linked);
    return documents.filter(d => !d.isTrashed && !mounted.has(d.id));
  }, [documents, linked]);
  const trimmed = query.trim().toLocaleLowerCase();
  const rows = candidates.filter(d => !trimmed || d.title.toLocaleLowerCase().includes(trimmed));
  return <div className="sp-attach">
    <div className="sp-attach-header">
      <strong>{t("管理学习集关联的文档", "Attach Documents to Study Set")}</strong>
    </div>
    <label className="sp-attach-search">
      <ReaderGlyph kind="search" size={13}/>
      <input autoFocus type="search" aria-label={t("筛选文档", "Filter documents")} placeholder={t("搜索未关联文档…", "Search available documents…")} value={query} onChange={e => setQuery(e.target.value)}/>
    </label>
    <div className="sp-attach-list">
      {rows.length ? rows.map(d => <button key={d.id} type="button" className="sp-attach-row" title={d.title} onClick={() => onAttach(d.id)}>
        <ReaderGlyph kind={d.format === "epub" ? "notebook" : "singleDocument"} size={15}/>
        <span className="sp-attach-text">
          <b>{d.title}</b>
          <small>{d.format.toUpperCase()} · {Math.max(1, d.pageCount || 1)} {d.format === "epub" ? t("章", "ch.") : t("页", "pp.")}</small>
        </span>
        <span className="sp-attach-plus"><ReaderGlyph kind="plus" size={13}/></span>
      </button>) : <div className="sp-attach-empty">
        <ReaderGlyph kind="documentList" size={22}/>
        <p>{t("没有可关联的文档", "No available documents to attach")}</p>
      </div>}
    </div>
  </div>;
}

export function StudyWorkspace(props: Props) {
  const t = useText();
  const study = useAexusStore(s => s.studySets.find(item => item.id === props.studySetId));
  if (!study) return <div className="study-empty">{t("找不到该学习集", "Study set unavailable")}</div>;
  return <Study key={study.id} {...props} study={study}/>;
}

function Study({ study, initialDocId, initialPage, openTocImport }: Props & { study: StudySet }) {
  const t = useText();
  const route = useAexusStore(state => state.route);
  const { documents, studySets, folders, settings, setSetting, refreshLibrary, platform, setShowOmniSearch, showToast, setShowShortcuts, theme } = useAexusFields("documents", "studySets", "folders", "settings", "setSetting", "refreshLibrary", "platform", "setShowOmniSearch", "showToast", "setShowShortcuts", "theme");
  const mind = useRef<MindMapWorkspaceHandle>(null);
  const moreTrigger=useRef<HTMLButtonElement>(null);
  const [historyState,setHistoryState]=useState({canUndo:false,canRedo:false});
  const onHistoryChanged=useCallback((canUndo:boolean,canRedo:boolean)=>setHistoryState({canUndo,canRedo}),[]);
  const stage = useRef<HTMLDivElement>(null);
  const importReaderToc=useStudyReaderToc(study.id,stage,mind);
  const beginCardTitleEdit=useStudyCardTitleEditing(study.id,stage,mind);
  const drag = useRef<StudySplitDrag | null>(null);
  const seq = useRef(0);
  const locatingFromDoc = useRef(false);
  const selectingSourceNode = useRef(false);
  const [deferred,setDeferred] = useState<UIRequest|null>(null);
  const libraryDocs = useMemo(() => new Map(documents.filter(d => !d.isTrashed).map(d => [d.id,d])), [documents]);
  const linkedDocs = useMemo(() => study.documentIDs.map(id => libraryDocs.get(id)).filter((d): d is AexusDocument => !!d), [study.documentIDs, libraryDocs]);
  const validDocument = (id: string | null | undefined) => id != null && libraryDocs.has(id);
  const [docId, setDocId] = useState(() => [initialDocId, study.activeDocumentID, linkedDocs[0]?.id].find((id): id is string => typeof id === "string" && validDocument(id)) ?? "");
  const [hidden, setHidden] = useState<string[]>([]);
  const [referenceID, setReferenceID] = useState<string|null>(null);
  const doc = libraryDocs.get(docId);
  const tabs = useMemo(() => {
    const closed = new Set(hidden);
    const visible = linkedDocs.filter(d => !closed.has(d.id));
    if (doc && !closed.has(doc.id) && !linkedDocs.includes(doc)) visible.push(doc);
    return visible;
  }, [doc, linkedDocs, hidden]);
  const [manualPulse,setManualPulse]=useState<Jump|null>(null);
  const [pageJump,setPageJump]=useState<{anchor:DOMRect|null;trigger:HTMLElement|null}|null>(null);
  const [navigatorRequest,setNavigatorRequest]=useState<{documentID:string;isPresented:boolean}|null>(null);
  const [jump, setJump] = useState<Jump | null>(initialPage === undefined || (initialDocId && initialDocId !== docId) ? null : { documentId: docId, pageIndex: initialPage, nonce: 0 });
  const [orientation, setOrientation] = useState<SplitOrientation>(study.splitOrientation || "leftMapRightDoc");
  const [ratio, setRatio] = useState(study.splitRatio > 0 && study.splitRatio < 1 ? study.splitRatio : .54);
  const [view, setView] = useState<StudyViewMode>(study.viewMode === "reviewMode" ? "splitDocAndMindMap" : study.viewMode);
  const prefersOutline = useRef(false);
  useLayoutEffect(() => {
    if (view !== "docOnly") prefersOutline.current = view === "outlineOnly" || view === "splitDocAndOutline";
  }, [view]);
  const tool = (settings["reader.tool-mode"] ?? settings["reader.tool_mode"] ?? "selectText") as ReaderToolMode;
  const setTool = (mode: ReaderToolMode) => setSetting("reader.tool-mode",mode).catch(reason => showToast(String(reason)));
  const allowedTools = doc ? supportedReaderTools(doc.format) : [];
  const currentTool = allowedTools.includes(tool) ? tool : (allowedTools.includes("selectText") ? "selectText" : "hand");
  const [color, setColor] = useState(1);
  const storedLink = settings["study.link-mode"] ?? settings["study.link_mode"];
  const link: LinkMode = storedLink === "documentToMap" ? "docToMap" : storedLink === "mapToDocument" ? "mapToDoc" : storedLink === "none" ? "none" : "both";
  const setLink = (mode: LinkMode) => setSetting("study.link-mode",mode === "docToMap" ? "documentToMap" : mode === "mapToDoc" ? "mapToDocument" : mode).catch(reason => showToast(String(reason)));
  const autoAdd = study.autoAddToMindMap;
  const asChild = study.autoInsertAsChild;
  const [topicTitle,setTopicTitle] = useState("");
  const [minimumMapWidth, setMinimumMapWidth] = useState(0);
  const [hasSelectedTopic, setHasSelectedTopic] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [selectedTopic, setSelectedTopic] = useState<Topic | null>(null);
  const [sheetIndex, setSheetIndex] = useState(0);
  const [nav, showNav] = useState(settings["reader.library-visible"] === "true");
  const immersive = settings["reader.immersive"] === "true" && !!doc;
  const [researchRequest,setResearchRequest] = useState<{id:string;text:string}|null>(null);
  const [research, showResearch] = useState(settings["reader.inspector-visible"] === "true");
  const hasDoc = immersive || (view !== "mindMapOnly" && view !== "outlineOnly");
  const organizer = useReaderOrganizer({host:stage, source:doc, tabs, study:study.id, available:hasDoc && !immersive});
  const applyRecordedStudy = useCallback((receipt: StudySet) => {
    const id = receipt.activeDocumentID ?? "";
    setDocId(id);
    if (id) setHidden(ids => ids.filter(item => item !== id));
    setReferenceID(old => old === id || old && !receipt.documentIDs.includes(old) ? null : old);
    setJump(null); setManualPulse(null);
    setOrientation(receipt.splitOrientation); setRatio(receipt.splitRatio);
    setView(receipt.viewMode === "reviewMode" ? "splitDocAndMindMap" : receipt.viewMode);
  }, []);
  const [researchRevision, setResearchRevision] = useState(0);
  const loadExcerptsRef = useRef<() => Promise<boolean>>(() => Promise.resolve(false));
  const onHistoryAdopted = useCallback(() => {
    void loadExcerptsRef.current();
    setResearchRevision(v => v + 1);
  }, []);
  const { captureRecordedStudyHost, noteIntent, beginPending, studyChangePending } = useRecordedStudyHost(study.id, stage, drag, applyRecordedStudy, onHistoryAdopted);
  useLayoutEffect(() => { noteIntent(); }, [noteIntent, organizer.expanded, immersive]);
  async function trackIntent<T,>(work: () => Promise<T>): Promise<T> {
    const finish = beginPending();
    try { return await work(); } finally { finish(); }
  }
  const setImmersive = (on: boolean) => {
    if (on === immersive) return Promise.resolve(false);
    if (!canLeaveReader()) return Promise.resolve(false);
    return trackIntent(() => setSetting("reader.immersive", String(on)));
  };
  useReaderResearchCommand({studySetID:study.id,documentID:doc?.id??null,
    getHost:()=>organizer.expanded?null:stage.current?.closest<HTMLElement>(".study-shell")??null,onEnabled:()=>showResearch(true)});
  const showTabs = organizer.expanded || (settings["reader.shows-tabs"] ?? settings["reader.shows_tabs"]) !== "false";
  useLayoutEffect(() => {
    if (!showTabs || !hasDoc || immersive) return;
    const tab = stage.current?.querySelector<HTMLElement>(".study-doc-tabs .study-tab.selected");
    const strip = tab?.parentElement;
    if (!tab || !strip || strip.scrollWidth <= strip.clientWidth) return;
    const rect = tab.getBoundingClientRect(), bounds = strip.getBoundingClientRect();
    strip.scrollLeft += rect.left + rect.width / 2 - bounds.left - bounds.width / 2;
  }, [docId, showTabs, hasDoc, immersive, organizer.expanded]);
  const setShowTabs = (visible: boolean) => setSetting("reader.shows-tabs",String(visible)).catch(reason => showToast(String(reason)));
  const [cards, showCards] = useState(false);
  const [cardTarget, setCardTarget] = useState<string>();
  const [cardRequest,setCardRequest] = useState<string>();
  const [feedback,setFeedback] = useState<{ id:string; surface:string; open:boolean } | null>(null);
  const feedbackRef = useRef<typeof feedback>(null);
  const [exportPanel, setExportPanel] = useState<"pdf"|"package"|null>(null);
  const [themeOpen, setThemeOpen] = useState(false);
  const [menu, setMenu] = useState<{kind:Menu; anchor:DOMRect|null;trigger?:HTMLElement|null} | null>(null);
  const [sourceChoices, setSourceChoices] = useState<SourceLocation[]>([]);
  const titleDraft = useRef(study.title);
  const excerptIntent = useRef(0);
  const picker = useStudyExcerptPicker(study.id, stage);
  const { excerpts, excerptsLoaded, exError, exLoading, loadExcerpts, excerptFilter } = picker;
  loadExcerptsRef.current = loadExcerpts;
  const [sideTab, setSideTab] = useState<"documents" | "excerpts">("documents");
  const horizontal = orientation.startsWith("left");
  const mapFirst = orientation === "leftMapRightDoc" || orientation === "topMapBottomDoc";
  const hasMap = !organizer.expanded && !immersive && view !== "docOnly";

  const report = (error: unknown) => showToast(String(error));
  const ownsStudy = (documentID?:string) => {
    const route=useAexusStore.getState().route, host=stage.current;
    if (!host?.isConnected || route.kind!=="study" || route.studySetId!==study.id) return false;
    return !documentID || host.querySelector<HTMLElement>('.study-doc .ar-reader[data-reader-role="primary"]')?.dataset.readerDocumentId===documentID;
  };
  const closeMenu = useCallback(() => setMenu(null), []);
  const openMenu = (kind: Menu, element?: HTMLElement | null) => {
    const anchor = element?.getBoundingClientRect() ?? null;
    setMenu(prev => prev?.kind === kind && prev.trigger===element ? null : {kind, anchor,trigger:element});
    if (kind === "study") titleDraft.current = study.title;
  };
  const committedExcerpts=useMemo(()=>new Map(excerpts.map(row=>[row.id,row])),[excerpts]);
  const readColors=useCallback(()=>loadExcerpts(true),[loadExcerpts]);
  const colorCommit=useStudyColorRevision(study.id,readColors);
  useLayoutEffect(() => {
    if (route.kind !== "study" || route.studySetId !== study.id || !initialDocId || !validDocument(initialDocId)) return;
    if (!activate(initialDocId, false)) return;
    if (initialPage !== undefined) setJump({ documentId: initialDocId, pageIndex: initialPage, nonce: ++seq.current });
  }, [route, initialDocId, initialPage]);

  const persist = async (patch: Partial<StudySet> | ((current: StudySet) => Partial<StudySet>)) => trackIntent(async () => {
    const db = useAexusStore.getState().dbPath;
    const receipt = await updateStudy(study.id, current => {
      if (useAexusStore.getState().dbPath !== db) throw new Error("The study database changed");
      return typeof patch === "function" ? patch(current) : patch;
    });
    // update_study_set returns the committed row. Avoid refetching every document,
    // folder and library statistic after each tab, split or toolbar change.
    if (useAexusStore.getState().dbPath === db && !adoptCommittedStudy(receipt, db)) await refreshLibrary();
  });
  const commitStudy = async () => {
    if (mind.current) return mind.current.flush();
    // A document-only study may never have mounted a map.
    const session = studySession(study.id);
    const snapshot = session.snapshot();
    return !snapshot.book && !snapshot.dirty && !snapshot.conflict && !snapshot.blocked || session.flush();
  };
  useNotebookSession("study",study.id,async idle => {
    const draft = pendingStudyCard(study.id);
    if (draft !== undefined) {
      if (!idle) {
        if (immersive) await setSetting("reader.immersive","false");
        if (useAexusStore.getState().route!==route) return false;
        if (!cards || cardTarget!==draft) {
          setCardRequest(undefined);
          setCardTarget(draft);
          showCards(true);
        }
      }
      return false;
    }
    await flushReaderPositions();
    return await commitStudy() && pendingStudyCard(study.id) === undefined;
  });
  const flush = async () => {
    const ok = await commitStudy();
    if (!ok) showToast(t("请先处理脑图中未保存的更改", "Resolve the unsaved map changes first"));
    return ok;
  };
  const routeAway = (destination: Parameters<typeof leaveNotebookFor>[0]) => leaveNotebookFor(destination, route);
  const readerEditPending = (reference = false) => {
    const pane = reference ? ".study-reference" : ".study-primary";
    const pending = stage.current?.querySelector(pane + ' [data-reader-pending-edit="true"]');
    if (pending) showToast(t("请先完成当前阅读编辑", "Finish the current reader edit first"));
    return !!pending;
  };
  const activate = (id: string, saveChoice = true) => {
    if (!validDocument(id)) return false;
    const switching = id !== docId;
    if (switching && (readerEditPending() || (id === referenceID && readerEditPending(true)))) return false;
    excerptIntent.current++;
    noteIntent();
    if (switching) {
      // Jumps belong to the current visit. Reopening a tab restores its last page.
      setJump(null); setManualPulse(null); setPageJump(null);
      if (id === referenceID) setReferenceID(study.documentIDs.includes(docId) ? docId : null);
    }
    setHidden(ids => ids.includes(id) ? ids.filter(item => item !== id) : ids);
    setDocId(id);
    // A → B → A can finish before B's first write is reflected in React.
    if (saveChoice && study.documentIDs.includes(id) && (switching || id !== study.activeDocumentID)) {
      void persist(current => {
        if (!current.documentIDs.includes(id)) throw new Error(t("原文已移除", "The source document is unavailable"));
        return { activeDocumentID: id };
      }).catch(report);
    }
    return true;
  };
  const selectReference=(id:string|null)=>{
    if (id===referenceID) return;
    if (stage.current?.querySelector('.study-reference [data-reader-pending-edit="true"]')) {
      showToast(t("请先保存或关闭对照文档中的编辑","Finish the edit in the reference document first"));return;
    }
    noteIntent(); setReferenceID(id);
  };
  const comparisonMode=view==="outlineOnly"?"splitDocAndOutline":view==="mindMapOnly" || view==="reviewMode"?"splitDocAndMindMap":view;
  const toggleComparison=async(ownsAction:()=>boolean=()=>true)=>{
    if(!ownsAction())return undefined;
    closeMenu();
    if (referenceID) { selectReference(null);return null; }
    const ref=doc && study.documentIDs.includes(doc.id) ? chooseStudyReference(study,linkedDocs,doc.id) : null;
    if (!ref) throw new Error(t("请先关联另一篇文档以开启双文对照","Attach a second document to compare"));
    if (comparisonMode!==view && !(await setMode(comparisonMode,ownsAction)))return undefined;
    if(!ownsAction())return undefined;
    const latest=useAexusStore.getState();
    if(!latest.studySets.some(item=>item.id===study.id && !item.isTrashed && item.documentIDs.includes(ref.id)) ||
        !latest.documents.some(item=>item.id===ref.id && !item.isTrashed))throw new Error(t("对照文档已不可用","The reference document is no longer available"));
    selectReference(ref.id);
    return ref.id;
  };
  const moveTabs = async (order: string[]) => {
    await persist(current => {
      if (!order.every(id => current.documentIDs.includes(id))) throw new Error(t("只能重排当前学习集的标签","Only this study set's open tabs can be reordered"));
      const visible = new Set(order);
      let index=0;
      return {documentIDs:current.documentIDs.map(id => visible.has(id) ? order[index++] : id)};
    });
  };
  const goTo = (id: string, pageIndex: number, excerptId?: string, source?: SourceLocation) => {
    if (!validDocument(id)) { showToast(t("原文已移除", "The source document is unavailable")); return false; }
    if (!activate(id)) return false;
    if (organizer.expanded) organizer.close();
    if (!hasDoc) { const mode = view === "outlineOnly" ? "splitDocAndOutline" : "splitDocAndMindMap"; setView(mode); void persist({viewMode: mode}).catch(report); }
    const ex = excerptId ? committedExcerpts.get(excerptId) : undefined;
    const exact = ex && ex.documentID === id && ex.pageIndex === pageIndex ? ex : undefined;
    const format = libraryDocs.get(id)?.format;
    const reflow = excerptId && (format === "epub" || format === "markdown");
    setJump({documentId: id, pageIndex: Math.max(0, pageIndex), excerptId, nonce: ++seq.current,
      rects: reflow ? undefined : exact?.rects.length ? exact.rects : source?.rects,
      mediaRange: exact?.mediaRange ?? source?.mediaRange});
    return true;
  };
  const sourcesFor = useMemo(() => indexStudySources(excerpts), [excerpts]);
  const onJump = (id: string, topic: Topic, anchor?: DOMRect) => {
    const list = sourcesFor(id,topic);
    if (list.length > 1) { setSourceChoices(list); setMenu({kind:"sources",anchor:anchor ?? document.activeElement?.getBoundingClientRect() ?? null}); }
    else if (list[0]) goTo(list[0].doc,list[0].page,list[0].ex,list[0]);
    else showToast(t("该主题没有原文位置", "This topic has no source location"));
  };
  const onSelected = (id: string | null, topic: Topic | null, origin?: "recorded" | "projection") => {
    setSelected(id);
    setSelectedTopic(topic);
    setTopicTitle(topic?.title ?? "");
    setSheetIndex(mind.current?.selection().sheetIndex ?? 0);
    if (origin === "recorded" || origin === "projection") return;
    if (!locatingFromDoc.current && (link === "both" || link === "mapToDoc") && hasDoc && topic && id) {
      const src = sourcesFor(id,topic).find(item => validDocument(item.doc));
      if (src) goTo(src.doc,src.page,src.ex,src);
    }
  };
  const setMode = async (mode: StudyViewMode, ownsAction:()=>boolean=()=>true, split?:Pick<StudySet,"splitOrientation"|"splitRatio">) => trackIntent(async () => {
    if (organizer.expanded || !ownsAction()) return false;
    closeMenu();
    if (mode === "reviewMode") return routeAway({kind:"review",studySetId:study.id});
    if (immersive && mode !== "docOnly") {
      if (!await setImmersive(false) || !ownsAction()) return false;
    }
    if (!(await flush()) || !ownsAction()) return false;
    const outline = mode === "outlineOnly" || mode === "splitDocAndOutline";
    if (mode !== "docOnly") {
      const editor=mind.current;
      if(!editor)throw new Error(t("学习集脑图尚未就绪","The study workbook is not ready"));
      if(!await editor.setMode(outline ? "outline" : "map"))return false;
      if (!ownsAction()) return false;
    }
    setView(mode);
    if(split){setOrientation(split.splitOrientation);setRatio(split.splitRatio);}
    await persist(()=>{
      if(!ownsAction())throw new Error("The study layout action expired before it could be saved");
      return {viewMode:mode,...split};
    });
    return ownsAction();
  });
  const quickState:StudyQuickActionReceipt={studySetID:study.id,workspaceMode:view,splitOrientation:orientation,splitRatio:ratio,referenceDocumentID:referenceID};
  useStudyQuickActions({
    stage,state:quickState,primaryDocumentID:doc?.id??null,
    hasPendingEdit:()=>organizer.expanded || !!drag.current || selectingSourceNode.current || locatingFromDoc.current || (menu?.kind==="study" && titleDraft.current!==study.title),
    apply:async(action,ensureOwner)=>{
      const ownsAction=()=>{ensureOwner();return true;};
      if(action==="biDocCompare"){
        const next=await toggleComparison(ownsAction);
        if(next===undefined)throw new Error("The comparison action was not applied");
        return {...quickState,workspaceMode:referenceID ? view : comparisonMode,referenceDocumentID:next};
      }
      const mode=action==="splitDocMap"?"splitDocAndMindMap":"splitDocAndOutline";
      const split=action==="splitDocMap"?{splitOrientation:"leftMapRightDoc" as const,splitRatio:.54}:undefined;
      if(!(await setMode(mode,ownsAction,split)))throw new Error("The study layout was not applied");
      return {...quickState,...split,workspaceMode:mode};
    },
  });
  const toggleResearch = async () => {
    const next=immersive || !research;
    closeMenu();
    if (immersive && !await setImmersive(false)) return;
    if (ownsStudy()) showResearch(next);
  };
  const toggleRecallMask = async () => {
    const enabled=useAexusStore.getState().settings["excerpt.recall-mask"]!=="true";
    const ok = await setSetting("excerpt.recall-mask",String(enabled));
    if (ok) showToast(enabled ? t("已开启荧光笔遮挡回忆模式","Recall mask enabled") : t("已关闭荧光笔遮挡回忆模式","Recall mask disabled"));
  };
  const requestNavigator = async () => {
    if (!doc) return;
    const reader=stage.current?.querySelector<HTMLElement>('.study-doc .ar-reader[data-reader-role="primary"]');
    const isPresented=immersive || !hasDoc || reader?.dataset.navigatorEnabled!=="true";
    if (immersive && !await setImmersive(false)) return;
    if ((view==="outlineOnly" || view==="mindMapOnly") &&
      !await setMode(view==="outlineOnly"?"splitDocAndOutline":"splitDocAndMindMap")) return;
    if (ownsStudy(doc.id)) setNavigatorRequest({documentID:doc.id,isPresented});
  };
  useEffect(()=>{
    if (!navigatorRequest) return;
    if (navigatorRequest.documentID!==doc?.id || immersive || !hasDoc) {setNavigatorRequest(null);return;}
    let frame:number;
    const present=()=>{
      if (!ownsStudy(navigatorRequest.documentID)) {setNavigatorRequest(null);return;}
      const reader=stage.current?.querySelector<HTMLElement>('.study-doc .ar-reader[data-reader-role="primary"]');
      if (!reader?.offsetWidth || !reader.offsetHeight) {frame=requestAnimationFrame(present);return;}
      window.dispatchEvent(new CustomEvent("aexus-reader-navigator",{detail:navigatorRequest}));
      setNavigatorRequest(null);
    };
    frame=requestAnimationFrame(present);
    return ()=>cancelAnimationFrame(frame);
  },[navigatorRequest,doc?.id,immersive,hasDoc,study.id]);
  useEffect(() => {
    if (study.viewMode === "outlineOnly" || study.viewMode === "splitDocAndOutline") void mind.current?.setMode("outline").catch(report);
  }, []);
  const setSplit = async (o: SplitOrientation) => {
    if (organizer.expanded) return;
    const nextRatio = o === orientation ? ratio : orientations.find(item => item[0] === o)![3];
    const mode = view === "outlineOnly" || view === "splitDocAndOutline" ? "splitDocAndOutline" : "splitDocAndMindMap";
    await setMode(mode, () => true, { splitOrientation: o, splitRatio: nextRatio });
  };
  const swap = () => void setSplit(orientation === "leftMapRightDoc" ? "leftDocRightMap" : orientation === "leftDocRightMap" ? "leftMapRightDoc" : orientation === "topMapBottomDoc" ? "topDocBottomMap" : "topMapBottomDoc").catch(report);
  const saveRatio = (value: number) => {
    if(horizontal&&minimumMapWidth)setMinimumMapWidth(0);
    if (Math.abs(value - ratio) <= .000001) return;
    setRatio(value);
    void persist({splitRatio:value}).catch(report);
  };
  const exportStudy = async (format: string) => {
    closeMenu();
    if (!(await flush())) return;
    if (format === "pdf" || format === "opkg") {
      setExportPanel(format === "pdf" ? "pdf" : "package");
      return;
    }
    if (format === "png" || format === "svg") {
      const host = stage.current;
      const { workbook } = await api.getStudyWorkbook(study.id);
      const active = workbook.metadata.activeSheetId;
      const selectedSheet = mind.current?.selection().sheetIndex;
      const sheet = (selectedSheet !== undefined ? workbook.sheets[selectedSheet] : undefined)
        ?? workbook.sheets.find(item => item.id === active || (item.foreignID && item.foreignID === active))
        ?? workbook.sheets[0];
      if (!sheet || !host?.isConnected) throw new Error(t("没有可导出的工作表","No sheet is available to export"));
      await saveOutput(sheet.title || study.title,format,() => format === "png"
        ? pngMap(sheet,host,false,workbook.resources)
        : api.encodeMindmapFile(workbook,sheet.id,"svg",false));
      return;
    }
    await saveStudyAs(study,format,theme);
  };
  const attachDocument = async (id: string) => {
    if (readerEditPending()) return;
    const intent = ++excerptIntent.current;
    await persist(current => ({
      documentIDs: [...new Set([...current.documentIDs, id])],
      ...(intent === excerptIntent.current ? {activeDocumentID:id} : {}),
    }));
    if (intent === excerptIntent.current && ownsStudy() && activate(id, false)) closeMenu();
  };
  const focusFromDoc = (id: string) => {
    const previous=locatingFromDoc.current;
    locatingFromDoc.current=true;
    try { mind.current?.selectTopic(id); }
    finally { locatingFromDoc.current=previous; }
  };
  useLiveCommands(req=>{
    if (req.command!=="study.select-source-node") return;
    return (async()=>{
      const nodeID=req.nodeID, ownerStage=stage.current, ownerRoute=useAexusStore.getState().route;
      const map=ownerStage?.querySelector<HTMLElement>(".study-map .mm-workspace");
      if (req.studySetID!==study.id || !nodeID?.trim() || nodeID!==req.args.nodeID || Object.keys(req.args).length!==1 ||
          req.documentID!=null || req.folderID!=null) throw new Error("Source selection requires this study and one canonical node ID");
      const ensureOwner=()=>{
        const state=useAexusStore.getState();
        if (req.signal?.aborted || state.route!==ownerRoute || ownerRoute.kind!=="study" || ownerRoute.studySetId!==study.id ||
            !state.studySets.some(item=>item.id===study.id && !item.isTrashed) || !ownerStage?.isConnected || stage.current!==ownerStage ||
            !map?.isConnected || ownerStage.querySelector(".study-map .mm-workspace")!==map || !map.offsetWidth || !map.offsetHeight)
          throw new Error("Source selection expired or the study changed");
      };
      ensureOwner();guardLiveDeparture(req,ownerRoute);
      if (selectingSourceNode.current || locatingFromDoc.current) throw new Error("A source node selection is already in progress");
      selectingSourceNode.current=true;
      const previous=locatingFromDoc.current;
      try {
        const source=await dispatchLiveCommand({...req,command:"mind.source-locations"});
        ensureOwner();guardLiveDeparture(req,ownerRoute);
        if (source.studySetID!==study.id || source.nodeID!==nodeID) throw new Error("The canonical source node is no longer available");
        // Keep ordinary mind.select linkage intact; explicit source navigation owns the reader jump.
        locatingFromDoc.current=true;
        const result=await dispatchLiveCommand({...req,command:"mind.select"});
        ensureOwner();
        if (result.studySetID!==study.id || !Array.isArray(result.selectedNodeIDs) || result.selectedNodeIDs.length!==1 ||
            result.selectedNodeIDs[0]!==nodeID || result.focusedNodeID!==nodeID) throw new Error("The source node was not selected");
        return {...result,nodeID};
      } finally {
        locatingFromDoc.current=previous;
        selectingSourceNode.current=false;
      }
    })();
  });
  const navigateFromDoc = async (documentID:string,id:string,edit=false,ownsSelection?:()=>boolean) => {
    const ownsReader=()=>(ownsSelection?.()??true) && ownsStudy() && Array.from(stage.current?.querySelectorAll<HTMLElement>(".study-doc .ar-reader")??[])
      .some(reader=>reader.dataset.readerDocumentId===documentID && reader.getClientRects().length>0);
    if (!ownsReader()) return;
    if (immersive) {
      if (!await setImmersive(false)) return;
      if (!ownsReader()) return;
    }
    if (view==="docOnly" && !await setMode("splitDocAndMindMap",ownsReader)) return;
    if (!ownsReader()) return;
    if (!mind.current) throw new Error(t("学习集脑图尚未就绪","The study workbook is not ready"));
    focusFromDoc(id);
    if (edit) window.dispatchEvent(new CustomEvent("aexus-presentation",{detail:{surface:"card-editor",studySetID:study.id,nodeID:id,isPresented:true}}));
  };
  const [tocDialogDocId, setTocDialogDocId] = useState<string | null>(null);
  const autoOpenedTocImport = useRef(false);
  const tocEligibleDocs = useMemo(
    () => linkedDocs.filter(d => d.format !== "media" && d.format !== "image"),
    [linkedDocs],
  );
  const openTocImportDialog = useCallback((preferredDocId?: string | null) => {
    const pick = (preferredDocId && tocEligibleDocs.some(d => d.id === preferredDocId) ? preferredDocId : null)
      ?? (doc && doc.format !== "media" && doc.format !== "image" ? doc.id : null)
      ?? tocEligibleDocs[0]?.id
      ?? null;
    if (!pick) {
      showToast(t("请先关联 PDF、EPUB 或 Markdown 文档", "Attach a PDF, EPUB, or Markdown document first"));
      return;
    }
    setMenu(null);
    setTocDialogDocId(pick);
  }, [doc, showToast, t, tocEligibleDocs]);
  useEffect(() => {
    if (!openTocImport || autoOpenedTocImport.current || !tocEligibleDocs.length) return;
    autoOpenedTocImport.current = true;
    const preferred = (initialDocId && tocEligibleDocs.some(d => d.id === initialDocId) ? initialDocId : null) ?? tocEligibleDocs[0].id;
    setTocDialogDocId(preferred);
  }, [initialDocId, openTocImport, tocEligibleDocs]);
  const handleDialogTocImport = async (request: Extract<StudyTocImportRequest, { mode: "all" }>): Promise<number> => {
    const target = mind.current;
    if (!target) throw new Error(t("学习集脑图尚未就绪，请稍后再试", "Mind map is not ready yet"));
    if (!hasMap && view === "docOnly") {
      await setMode("splitDocAndMindMap");
    }
    const receipt = await target.importTOC(request, { ownsSource: () => ownsStudy() });
    showToast(t(
      `已从目录生成 ${receipt.createdCount} 个脑图节点（点击章节可直达原页，⌘Z 可撤销）`,
      `Created ${receipt.createdCount} mind map nodes from contents (click any chapter to jump to page)`,
    ));
    return receipt.createdCount;
  };
  const readerMapBindings = {
    onImportTOC:importReaderToc,autoAddToMindMap:autoAdd,
    beforeCreateExcerpt:async()=>!mind.current && !autoAdd || await flush(),
    getFocusedTopicId:()=>mind.current?.selection()?.topicId??null,
    getInsertionTarget:()=>{const target=mind.current?.selection();return {sheetIndex:target?.sheetIndex??sheetIndex,topicId:asChild?target?.topicId??null:null};},
    targetParentTopicId:asChild?selected:null,sheetIndex,
  };
  const refreshReaderExcerpts = async () => {
    const [,,reloaded]=await Promise.all([loadExcerpts(),refreshLibrary(),mind.current?.reload()]);
    if (reloaded===false) throw new Error(t("未能刷新学习集脑图","The study workbook could not be refreshed"));
  };
  function captureExcerptIntent() {
    const request = ++excerptIntent.current, host = stage.current;
    const graph = host?.querySelector(".study-map .mm-workspace");
    return () => request===excerptIntent.current && picker.ownsPicker() && !!host?.isConnected &&
      host===stage.current && !!graph?.isConnected && host.querySelector(".study-map .mm-workspace")===graph;
  }
  async function revealExcerptMap(owns:()=>boolean) {
    if (!owns() || organizer.expanded) return false;
    if (immersive && !await setImmersive(false)) return false;
    if (!owns() || view==="docOnly" && !await setMode("splitDocAndMindMap",owns)) return false;
    return owns();
  }
  const selectExcerpt = (ex: Excerpt) => {
    if (ex.studySetID!==study.id || !picker.ownsPicker()) return;
    closeMenu();
    if (!goTo(ex.documentID,ex.pageIndex,ex.id) || link==="none" || link==="mapToDoc") return;
    const owns = captureExcerptIntent();
    void revealExcerptMap(owns).then(visible => visible && mind.current?.revealExcerpt(ex,owns))
      .catch(reason => { if (owns()) report(reason); });
  };
  const action = (fn: () => void | Promise<unknown>) => { void Promise.resolve().then(fn).catch(report); };
  useStudyControls({
    reloadLayout:(req,allowMissing)=>trackIntent(async()=>{
      if (organizer.expanded) throw new Error("Close the page organizer before reloading the workspace");
      return reloadPersistedLayout(study.id,req,()=>stage.current,()=>mind.current,()=>drag.current!==null,next=>{
      setOrientation(next.splitOrientation);setRatio(next.splitRatio);setView(next.viewMode);
    },allowMissing,menu?.kind==="study" && titleDraft.current!==study.title);
    }),
    reloadExcerpts:loadExcerpts,
    prepareSource:(id,req)=>trackIntent(async()=>{
      if (organizer.expanded) throw new Error("Close the page organizer before navigating to a source");
      const currentStage = stage.current, owner = useAexusStore.getState().route;
      const intent = ++excerptIntent.current;
      const ensureOwner=()=>{
        const active=useAexusStore.getState().route;
        if (req.signal?.aborted || !currentStage?.isConnected || stage.current!==currentStage ||
            intent!==excerptIntent.current || active!==owner || active.kind!=="study" || active.studySetId!==study.id)
          throw new Error("Source request expired or the study closed");
        if (id!==doc?.id && currentStage.querySelector('[data-reader-pending-edit="true"]'))
          throw new Error("Finish the pending reader edit before opening another document");
      };
      ensureOwner();
      if (!linkedDocs.some(item=>item.id===id)) throw new Error("The document is not mounted in this study");
      const revealedMode: StudyViewMode = view === "outlineOnly" ? "splitDocAndOutline" : "splitDocAndMindMap";
      if (id!==docId || id!==study.activeDocumentID || !hasDoc) {
        await persist(stored=>{
          ensureOwner();
          if (!stored.documentIDs.includes(id)) throw new Error("The study no longer contains this document");
          return {activeDocumentID:id,...(!hasDoc?{viewMode:revealedMode}:{})};
        });
      }
      ensureOwner();
      if (!activate(id,false)) throw new Error("The source document could not be opened");
      if (!hasDoc) setView(revealedMode);
    }),
    mountedReader:id=>{
      const el=stage.current?.querySelector<HTMLElement>(".study-doc .ar-reader");
      return !!el?.querySelector<HTMLElement>('.ar-reader-scroll')?.offsetWidth && el.dataset.readerDocumentId===id && el.offsetWidth>0 && el.offsetHeight>0;
    },
    panels:{immersive,library:nav && !immersive,inspector:research && !immersive && !organizer.expanded},
    readChrome:()=>{
      const shell=stage.current?.closest(".study-shell");
      if (!shell?.isConnected) return null;
      const visible=(selector:string)=>Array.from(shell.querySelectorAll<HTMLElement>(selector)).find(el=>el.getClientRects().length>0);
      const tabList=visible(".study-doc-tabs");
      return {
        tabs:tabList ? Array.from(tabList.querySelectorAll<HTMLElement>("[data-tab-document]"),el=>el.dataset.tabDocument ?? "") : null,
        immersive:!!visible(".study-exit-immersive"),library:!!visible(".study-side"),inspector:!!visible(".study-research"),
      };
    },
    setPanel:async (key,enabled)=>{
      if (organizer.expanded) throw new Error("Close the page organizer before changing reader panels");
      if (key==="immersive") {
        if (enabled !== immersive && !await setImmersive(enabled)) throw new Error("Finish the current reader edit first");
        return;
      }
      if (enabled && immersive && !await setImmersive(false)) throw new Error("Finish the current reader edit first");
      await setSetting(key==="library"?"reader.library-visible":"reader.inspector-visible",String(enabled));
      if(key==="library") { showNav(enabled); if(enabled)setSideTab("documents"); } else showResearch(enabled);
    },
    studyID:study.id, currentDoc:doc?.id ?? null,tabIDs:tabs.map(d=>d.id),showsTabs:showTabs,
    hasDocumentPane:hasDoc && !!doc && !organizer.expanded,autoAdd,linkMode:storedLink || "both",
    setAuto:enabled=>persist({autoAddToMindMap:enabled}),
    setLink:value=>setSetting("study.link-mode",value),setTabs:enabled=>setSetting("reader.shows-tabs",String(enabled)),
    browser:req=>runResearchBrowser({...req,studySetID:study.id,documentID:req.documentID ?? doc?.id},async()=>{
      if (immersive && !await setImmersive(false)) throw new Error("Finish the current reader edit first");
      showResearch(true);
    }),
    reorder:moveTabs,openResearch:(id,text)=>{
      if (immersive) {
        void setImmersive(false).then(ok => {
          if (ok && ownsStudy()) { setResearchRequest({id,text}); showResearch(true); }
        }).catch(report);
        return;
      }
      setResearchRequest({id,text});showResearch(true);
    },
    readResearch:()=>{
      const drawer=stage.current?.parentElement?.querySelector<HTMLElement>(".study-research");
      const field=drawer?.querySelector<HTMLInputElement|HTMLTextAreaElement>(".study-research-query");
      return drawer?.offsetWidth && drawer.dataset.researchRequest && field ? {id:drawer.dataset.researchRequest,text:field.value}:null;
    },
    linkage:()=>{
      const map=mind.current?.inspect() ?? {};
      const primary=stage.current?.querySelector<HTMLElement>('.study-doc [data-reader-role="primary"]');
      const page=primary?.dataset.committedPageIndex;
      const pulse=manualPulse && (!jump || manualPulse.nonce>jump.nonce)?manualPulse:jump;
      const ex=pulse?.excerptId ? excerpts.find(x=>x.id===pulse.excerptId):null;
      return {...map,studySetID:study.id,autoAddToMindMap:autoAdd,studyLinkMode:storedLink || "both",
        activeDocumentID:doc?.id ?? null,activePageIndex:page!==undefined?Number(page):doc?.currentPage ?? null,
        excerptCount:excerpts.length,linkedExcerptCount:excerpts.filter(e=>e.linkedNodeID).length,
        lastPulseJumpDocumentID:pulse?.documentId ?? null,lastPulseJumpPageIndex:pulse?.pageIndex ?? null,
        lastPulseJumpExcerptID:pulse?.excerptId ?? null,lastPulseJumpNodeID:ex?.linkedNodeID ?? null,lastPulseJumpRect:ex?.rects[0] ?? null};
    }
  });
  const respond = (id: string, applied: boolean, error?: string) => {
    finishPresentation({id},applied,error);
  };
  useLayoutEffect(() => {
    if (!feedback) return;
    const shown = feedback.surface === "appearance" ? themeOpen : !immersive && (feedback.surface === "study-navigator" ? nav : cards);
    if (shown === feedback.open) {
      respond(feedback.id,true);
      feedbackRef.current=null;
      setFeedback(null);
    }
  }, [feedback,themeOpen,nav,cards,immersive]);
  useEffect(() => () => {
    if (feedbackRef.current) respond(feedbackRef.current.id,false,"Workspace closed");
  }, []);
  // Deliver contextual requests after the target document or hidden split is visible.
  const preparePresentationRef = useRef<(event: Event) => void>(() => {});
  preparePresentationRef.current = (event: Event) => {
    const d = (event as CustomEvent<UIRequest>).detail;
    if (!d || (d.studySetID && d.studySetID !== study.id)) return;
    if (organizer.expanded && d.isPresented && ["reader-pen-box","mindmap-style","mindmap-filter"].includes(d.surface)) {
      event.stopImmediatePropagation(); if (d.id) respond(d.id,false,"Close the page organizer first"); return;
    }
    if (d.surface === "reader-pen-box") {
      const target = d.documentID || doc?.id || linkedDocs[0]?.id;
      if (!d.isPresented && (!hasDoc || !doc || (d.documentID && d.documentID !== doc.id))) {
        event.stopImmediatePropagation(); if (d.id) respond(d.id,true); return;
      }
      if (d.isPresented && (!target || !validDocument(target))) {
        event.stopImmediatePropagation(); if (d.id) respond(d.id,false,"Source document unavailable"); return;
      }
      if (!d.isPresented || (hasDoc && doc?.id===target)) return;
      if (target && !activate(target)) {
        event.stopImmediatePropagation(); if (d.id) respond(d.id,false,"Finish the pending reader edit first"); return;
      }
    } else if (!d.isPresented || hasMap || (d.surface !== "mindmap-style" && d.surface !== "mindmap-filter")) return;
    event.stopImmediatePropagation();
    if (immersive) {
      void setImmersive(false).then(ok => {
        if (!ownsStudy()) return;
        if (!ok) {
          if (d.id) respond(d.id, false, "Finish the current reader edit before leaving immersive mode");
          return;
        }
        noteIntent(); setView("splitDocAndMindMap");
        setDeferred(d);
      }).catch(error => { if(d.id)respond(d.id,false,String(error));setDeferred(null); });
      return;
    }
    noteIntent(); setView("splitDocAndMindMap");
    setDeferred(d);
  };
  useEffect(() => {
    const prepare = (event: Event) => preparePresentationRef.current(event);
    window.addEventListener("aexus-presentation",prepare,true);
    return () => window.removeEventListener("aexus-presentation",prepare,true);
  }, []);
  useEffect(() => {
    if (!deferred) return;
    const matches = deferred.surface === "reader-pen-box" ? hasDoc && doc && (!deferred.documentID || deferred.documentID === doc.id) : hasMap;
    if (matches && !immersive) {
      setDeferred(null);
      window.dispatchEvent(new CustomEvent("aexus-presentation",{detail:deferred}));
    }
  }, [deferred,hasDoc,hasMap,doc?.id,immersive]);
  const studyWindowHandlersRef = useRef<{
    onKey: (event: KeyboardEvent) => void;
    onNative: (event: Event) => void;
    presentation: (event: Event) => void;
  }>({ onKey: () => {}, onNative: () => {}, presentation: () => {} });
  studyWindowHandlersRef.current = {
    onKey: (event: KeyboardEvent) => {
      const el=event.target instanceof Element?event.target:document.activeElement;
      const state=useAexusStore.getState();
      if(organizer.expanded || event.defaultPrevented || event.repeat || event.isComposing || event.keyCode===229 || event.getModifierState("AltGraph") ||
        menu || themeOpen || exportPanel || pageJump || tocDialogDocId || state.showOmniSearch || state.showShortcuts || !ownsStudy() ||
        hasInputFocus(el) || (el!==document.activeElement && hasInputFocus()) || el?.closest('dialog,[role="dialog"]'))return;
      const mod=platform==="macos" ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      const shiftOnly=event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey;
      const key=event.key.toLowerCase();
      const mapOwnsFocus=!!(el?.closest(".study-map") || document.activeElement?.closest(".study-map"));
      const consume=()=>{event.preventDefault();event.stopImmediatePropagation();};
      if(event.key==="Escape" && immersive && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
        consume();action(()=>setImmersive(false));return;
      }
      if(mod && !event.shiftKey && !event.altKey && (key==="0" || event.code==="Digit0")) {
        if (!immersive && view==="mindMapOnly") {
          if (mind.current?.fit()) {consume();showToast(t("已缩放适应全图","Fit the mind map to the workspace"));}
          return;
        }
        if (mapOwnsFocus || !doc) return;
        consume();action(requestNavigator);return;
      }
      if (!mapOwnsFocus && ((shiftOnly && (key==="s" || event.code==="KeyS")) ||
        (mod && event.shiftKey && !event.altKey && (key==="d" || event.code==="KeyD")))) {
        consume();action(toggleResearch);return;
      }
      if(doc && hasDoc && !immersive && doc.format!=="media" && mod && !event.shiftKey && !event.altKey && key==="g"){
        consume();
        const trigger=moreTrigger.current;setPageJump({anchor:trigger?.getBoundingClientRect()??null,trigger});return;
      }
      if (doc && ((!mapOwnsFocus && shiftOnly && (key==="z" || event.code==="KeyZ")) ||
        (mod && event.shiftKey && !event.altKey && (key==="m" || event.code==="KeyM")))) {
        consume();action(toggleRecallMask);return;
      }
      if (doc && (key==="t" || event.code==="KeyT") && !event.shiftKey && (
        platform==="macos" ? (event.ctrlKey && event.metaKey && !event.altKey) : (event.ctrlKey && event.altKey && !event.metaKey)
      )) {
        consume();action(()=>setImmersive(!immersive));return;
      }
      if (mod && event.altKey && !event.shiftKey && (key==="s" || event.code==="KeyS")) {
        consume();action(toggleComparison);return;
      }
      if (event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && /^[1-6]$/.test(event.key)) {
        consume();action(() => setMode(modes[Number(event.key)-1][0]));
      }
    },
    onNative: (event: Event) => {
      if (organizer.expanded) return;
      const id = (event as CustomEvent<string>).detail;
      if (id === "view.toggle_sidebar") {
        if (immersive) action(async () => { if (await setImmersive(false) && ownsStudy()) showNav(true); });
        else showNav(v => !v);
      }
      else if (id === "study.cycle_split") swap();
      else if (id === "study.toggle_card_inspector" && hasMap) {
        const nodeID = mind.current?.selection().topicId;
        if (nodeID) window.dispatchEvent(new CustomEvent("aexus-presentation", {detail:{surface:"card-editor",studySetID:study.id,nodeID,isPresented:!(cards && cardTarget===nodeID)}}));
      } else if (typeof id === "string" && id.startsWith("study.split.")) {
        const direction = orientations.find(([value]) => id === "study.split."+value);
        if (direction) action(() => setSplit(direction[0]));
      } else if (id === "review.sync_current") action(async () => {
        if (await flush()) showToast(t("已同步卡片数 ","Cards synced: ")+await api.syncStudyFlashcards(study.id));
      });
      else if (id === "export.mind_png") action(() => exportStudy("png"));
      else if (typeof id === "string" && /^study\.mode\.[1-6]$/.test(id)) action(() => setMode(modes[Number(id.slice(-1))-1][0]));
      else if (typeof id === "string" && id.startsWith("export.")) action(() => exportStudy(id.slice(7)));
    },
    presentation: (event: Event) => {
      const d = (event as CustomEvent<{id?:string;surface:string;isPresented:boolean;studySetID?:string;documentID?:string;nodeID?:string}>).detail;
      if (!d || (d.studySetID && d.studySetID !== study.id)) return;
      if (d.id && (d.surface === "appearance" || d.surface === "study-navigator" || (d.surface === "card-editor" && !d.isPresented))) {
        const pending=feedbackRef.current;
        if (pending && pending.id !== d.id) respond(pending.id,false,"Request superseded");
        const request = {id:d.id,surface:d.surface,open:d.isPresented};
        feedbackRef.current=request;
        setFeedback(request);
      }
      const needsExitImmersive = d.isPresented && immersive && ["study-navigator","card-editor","mindmap-style","mindmap-filter","reader-pen-box"].includes(d.surface);
      const applyPresentation = () => {
        if (d.surface === "study-navigator") showNav(d.isPresented);
        if (d.surface === "appearance") setThemeOpen(d.isPresented);
        if (d.surface === "card-editor") { setCardRequest(d.isPresented ? d.id : undefined); setCardTarget(d.nodeID); showCards(d.isPresented); if (d.nodeID) focusFromDoc(d.nodeID); }
        if (d.surface === "study-navigator" && d.documentID && d.isPresented) activate(d.documentID);
      };
      if (needsExitImmersive) {
        void setImmersive(false).then(ok => {
          if (!ownsStudy()) return;
          if (!ok) {
            if (d.id) {
              if (feedbackRef.current?.id === d.id) { feedbackRef.current = null; setFeedback(null); }
              respond(d.id, false, "Finish the current reader edit before leaving immersive mode");
            }
            return;
          }
          applyPresentation();
        }).catch(error => {
          if (d.id) {
            if (feedbackRef.current?.id === d.id) { feedbackRef.current = null; setFeedback(null); }
            respond(d.id, false, String(error));
          } else report(error);
        });
        return;
      }
      applyPresentation();
    },
  };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => studyWindowHandlersRef.current.onKey(event);
    const onNative = (event: Event) => studyWindowHandlersRef.current.onNative(event);
    const presentation = (event: Event) => studyWindowHandlersRef.current.presentation(event);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("aexus-menu-action", onNative);
    window.addEventListener("aexus-presentation", presentation);
    return () => { window.removeEventListener("keydown",onKey,true); window.removeEventListener("aexus-menu-action",onNative); window.removeEventListener("aexus-presentation",presentation); };
  }, []);
  const trigger = (kind: Menu, label: string, content: ReactNode, cls = "") =>
    <button {...(kind==="attach" ? organizer.createDrop : {})} ref={kind==="more"?moreTrigger:undefined} className={"study-control study-menu-trigger "+cls} title={label} aria-label={label} aria-expanded={menu?.kind === kind} onClick={e => openMenu(kind,e.currentTarget)}>{content}</button>;

  async function insertExcerpt(excerpt: Excerpt) {
    const owns = captureExcerptIntent();
    if (excerpt.studySetID!==study.id || !await revealExcerptMap(owns)) return;
    const linked = await mind.current?.attachExcerpt(excerpt,owns);
    if (!owns()) return;
    if (!linked) throw new Error(t("无法添加或定位该摘录，请检查脑图中的提示", "Could not add or reveal this excerpt. Check the message in the map."));
    const loaded = await loadExcerpts();
    if (!owns()) return;
    if (!loaded) showToast(t("摘录操作已完成，未能刷新列表", "Excerpt action completed. The list could not be refreshed."));
    setMenu(previous => previous === menu ? null : previous);
  }
  const closeDoc = (id: string) => {
    if (id === docId) {
      const idx = tabs.findIndex(d => d.id === id);
      if (idx < 0) return;
      const next = tabs[idx+1] ?? tabs[idx-1];
      if (!next) {
        if (readerEditPending() || readerEditPending(true)) return;
        setReferenceID(null);
        // Swift hides the reader rather than discarding the last mounted document.
        action(() => setMode(view === "splitDocAndOutline" ? "outlineOnly" : "mindMapOnly"));
        return;
      }
      if (!activate(next.id)) return;
    } else if (id === referenceID && readerEditPending(true)) return;
    noteIntent();
    // Activating the old reference may have swapped the closing document into its pane.
    setReferenceID(current => current === id ? null : current);
    setHidden(prev => [...new Set([...prev,id])]);
  };
  const openTabContextMenu = (d: AexusDocument) => {
    if (!canUseNativeContextMenu()) return;
    const isPrimary = doc?.id === d.id;
    const isRef = referenceID === d.id;
    const specs: NativeMenuSpec[] = [
      { kind: "item", id: "activate", label: t("切换为主阅读文档", "Switch to Primary Document"), enabled: !isPrimary },
      { kind: "item", id: "close", label: t("关闭标签页", "Close Tab"), enabled: true },
      { kind: "separator" },
      ...(isPrimary ? [] : [{
        kind: "item" as const,
        id: "compare",
        label: isRef ? t("关闭双文对照视图", "Close Comparison View") : t("设为双文对照文档", "Compare Side by Side"),
        enabled: true,
      }]),
      { kind: "item", id: "reveal", label: platform === "macos" ? t("在访达中显示原文件", "Reveal in Finder") : t("在文件资源管理器中显示原文件", "Show in File Explorer"), enabled: true },
      ...(d.format !== "media" && d.format !== "image" ? [{
        kind: "item" as const,
        id: "toc-to-map",
        label: t("从目录一键生成脑图框架…", "Generate Mind Map from Contents…"),
        enabled: true,
      }] : []),
      ...(study.documentIDs.includes(d.id) ? [
        { kind: "separator" as const },
        { kind: "item" as const, id: "detach", label: t("移出当前学习集（保留主库文档）", "Remove from Study Set"), enabled: true },
      ] : []),
    ];
    const intent = excerptIntent.current;
    void showNativeContextMenu(specs, null).then(result => {
      if (!result.handled || !result.selectedId || !ownsStudy() || intent !== excerptIntent.current) return;
      if (result.selectedId === "activate") activate(d.id);
      else if (result.selectedId === "close") closeDoc(d.id);
      else if (result.selectedId === "compare") selectReference(isRef ? null : d.id);
      else if (result.selectedId === "reveal") void api.revealDocumentSource(d.id).catch(report);
      else if (result.selectedId === "toc-to-map") openTocImportDialog(d.id);
      else if (result.selectedId === "detach") {
        void action(async () => {
          if ((d.id === docId && readerEditPending()) || (referenceID === d.id && readerEditPending(true))) return;
          const replacement = tabs.find(tab => tab.id !== d.id && study.documentIDs.includes(tab.id))?.id;
          let next: string | null = null;
          await persist(current => {
            const ids = current.documentIDs.filter(id => id !== d.id);
            next = replacement && ids.includes(replacement) ? replacement : ids.find(id => libraryDocs.has(id)) ?? null;
            return { documentIDs: ids, ...(d.id === docId || current.activeDocumentID === d.id ? {activeDocumentID:next} : {}) };
          });
          if (!ownsStudy()) return;
          setHidden(ids => ids.filter(id => id !== d.id));
          if (docId === d.id && intent === excerptIntent.current) {
            if (next) activate(next, false);
            else { setDocId(""); setJump(null); setManualPulse(null); setPageJump(null); }
          }
          setReferenceID(current => current === d.id ? null : current);
        });
      }
    });
  };
  const docTabs = !showTabs ? (
    <b className="study-current-title" title={doc?.title}
      onPointerDown={doc && isTauri() ? e => handleNativeDocumentPointerDown(e, () => [doc.id]) : undefined}>
      {doc?.title}
    </b>
  ) : <div className="study-doc-tabs" role="tablist">{tabs.map(d => {
    const nativeTabDrag = isTauri();
    return <div className={"study-tab"+(doc?.id===d.id?" selected":"")} key={d.id}
      onContextMenu={e => { e.preventDefault(); openTabContextMenu(d); }}>
      <button role="tab" draggable={!nativeTabDrag}
        onPointerDown={nativeTabDrag ? e => {
          const stripEl = e.currentTarget.closest<HTMLElement>(".study-doc-tabs");
          let lastOverId: string | null = null;
          handleNativeDocumentPointerDown(e, () => [d.id], {
            verticalExitBand: () => stripEl?.getBoundingClientRect() ?? null,
            onHorizontalReorder: (clientX, clientY) => {
              const over = document.elementFromPoint(clientX, clientY)?.closest<HTMLElement>("[data-tab-document]");
              const overId = over?.dataset.tabDocument;
              if (!overId || overId === d.id || overId === lastOverId) return;
              const current = stripEl
                ? Array.from(stripEl.querySelectorAll<HTMLElement>("[data-tab-document]"), el => el.dataset.tabDocument ?? "").filter(Boolean)
                : tabs.map(item => item.id);
              const from = current.indexOf(d.id), to = current.indexOf(overId);
              if (from < 0 || to < 0 || from === to) return;
              lastOverId = overId;
              action(() => moveTabs(orderedTabs(current, d.id, from < to ? { after: overId } : { before: overId })));
            },
          });
        } : undefined}
        onDragStart={nativeTabDrag ? e => e.preventDefault() : e=>{e.dataTransfer.effectAllowed="move";e.dataTransfer.setData("application/x-aexus-study-tab",d.id);}}
        onDragOver={e=>{if(!organizer.over(e,d.id)&&e.dataTransfer.types.includes("application/x-aexus-study-tab"))e.preventDefault();}}
        onDrop={e=>{if(organizer.drop(e,d.id))return;const id=e.dataTransfer.getData("application/x-aexus-study-tab");if(id && id!==d.id){e.preventDefault();const ids=tabs.map(item=>item.id);const from=ids.indexOf(id),to=ids.indexOf(d.id);action(()=>moveTabs(orderedTabs(ids,id,from>=0&&to>=0&&from<to?{after:d.id}:{before:d.id})));}}}
        data-tab-document={d.id} aria-selected={doc?.id===d.id} onClick={() => { if (wasNativeDragClickSuppressed()) return; activate(d.id); }} title={d.title}><DocumentTabPreview document={d}/><span>{d.title}</span>{referenceID === d.id && <span className="study-tab-ref-badge" title={t("双文对照文档", "Comparison document")}><ReaderGlyph kind="compare" size={12}/></span>}</button>
      <button className="study-tab-close" aria-label={t("关闭标签","Close tab")+" "+d.title} onClick={() => closeDoc(d.id)}><ReaderGlyph kind="close" size={14}/></button>
    </div>;
  })}</div>;
  const docExtras = <>{trigger("documents",t("切换文档","Switch document"),<ReaderGlyph kind="documentList" size={18}/>)}{trigger("attach",t("关联文档","Attach document"),<ReaderGlyph kind="plus" size={18}/>)}</>;
  const layoutChoice = trigger("layout",t("分栏布局","Split layout"),<ReaderGlyph kind={splitGlyphFor(orientation)} size={18.5}/>);
  const mapStyle: CSSProperties = {display:hasMap ? undefined : "none", order:mapFirst?0:2};
  const docStyle: CSSProperties = {display:hasDoc ? undefined : "none", order:mapFirst?2:0};
  const minPane = "min(220px, calc((100% - "+dividerThickness+"px) / 2))";
  const mapMin = horizontal && minimumMapWidth
    ? "max("+minPane+",min(calc(100% - "+minPane+" - "+dividerThickness+"px),var(--study-map-min,min(calc(100% - min(300px,45%) - "+dividerThickness+"px),"+Math.min(minimumMapWidth, 420)+"px))))"
    : minPane;
  const gridTrack = "minmax("+(mapFirst?mapMin:minPane)+", var(--study-first, "+ratio+"fr)) "+dividerThickness+"px minmax("+(mapFirst?minPane:mapMin)+", var(--study-second, "+(1-ratio)+"fr))";
  const exportMenuItems = ([
    ["pdf","带批注 PDF (.pdf)","Annotated PDF (.pdf)","singleDocument"],
    ["md","Markdown 笔记 (.md)","Markdown notes (.md)","singleDocument"],
    ["opml","OPML 大纲 (.opml)","OPML outline (.opml)","outline"],
    ["apkg","Anki 闪卡包 (.apkg)","Anki deck (.apkg)","notebook"],
    ["png","脑图高清长图 (.png)","Full mind map (.png)","grid"],
    ["svg","脑图矢量图 (.svg)","Vector mind map (.svg)","grid"],
    ["xmind","XMind 工作簿 (.xmind)","XMind workbook (.xmind)","mindMapTree"],
    ["opkg","开放学习集包 (.opkg)","Study package (.opkg)","copy"],
  ] as const).map(([format,zh,en,icon])=>({
    id:"export-"+format,
    title:t(zh,en),
    icon,
    onClick:()=>{ action(()=>exportStudy(format)); },
  }));
  const isOutlineActive = view === "outlineOnly" || view === "splitDocAndOutline";
  const recallMaskOn = settings["excerpt.recall-mask"] === "true";
  const autoSections: PopoverMenuSection[] = [{
    id: "auto",
    title: t("自动摘录设置", "Automatic Excerpt Settings"),
    items: [
      { id: "auto-add", title: t("摘录自动加入脑图", "Add excerpts to the map"), selected: autoAdd, toggle: true, onClick: () => action(() => persist(current => ({ autoAddToMindMap: !current.autoAddToMindMap }))) },
      { id: "auto-ocr", title: t("截图摘录自动识别文字", "Auto-OCR image excerpts"), selected: study.autoOcr, toggle: true, onClick: () => action(() => persist(current => ({ autoOcr: !current.autoOcr }))) },
      { id: "continuous-excerpt", title: t("连续框选后直接保存摘录", "Save consecutive excerpts"), selected: settings["excerpt.continuous"]==="true", toggle:true,
        onClick:()=>action(()=>setSetting("excerpt.continuous",String(settings["excerpt.continuous"]!=="true"))) },
      { id: "expand-rect", title: t("矩形选区横向扩至版心", "Expand selection to text width"), selected: settings["excerpt.auto-horizontal-expand"]==="true", toggle:true,
        onClick:()=>action(()=>setSetting("excerpt.auto-horizontal-expand",String(settings["excerpt.auto-horizontal-expand"]!=="true"))) },
    ],
  }];
  function activateTool(id:ReaderToolMode) {
    void setTool(id);
    if(!hasDoc)action(()=>setMode("splitDocAndMindMap"));
  }
  const handNote=(settings["reader.hand-double-click-note"]??settings["reader.hand_double_click_note"])==="true";
  const readerTools:PopoverMenuSection={
    id:"sub-tools",title:t("阅读工具","Reading tools"),
    items:readerMenuTools.filter(([id])=>allowedTools.includes(id)).map(([id,,zh,en])=>({
      id,title:t(zh,en),selected:currentTool===id,onClick:()=>activateTool(id),
    })),
  };
  if(doc?.format==="pdf")readerTools.items.push({
    id:"hand-double-click-note",title:t("手形双击插入扩展笔记","Double-click with the hand tool to insert a note"),
    selected:handNote,toggle:true,onClick:()=>action(()=>setSetting("reader.hand-double-click-note",String(!handNote))),
  });
  const moreSections: PopoverMenuSection[] = [
    {
      id: "view",
      title: t("视图与外观", "View & Appearance"),
      items: [
        { id: "doc-tabs", title: t("显示文档标签页", "Show document tabs"), icon: "singleDocument", selected: showTabs, toggle: true, onClick: () => setShowTabs(!showTabs) },
        { id: "history", title: t("历史版本…", "Version history…"), icon: "undo", onClick: () => action(() => routeAway({ kind: "library", section: "versions" })) },
        { id: "save-version", title: t("保存当前版本", "Save version"), icon: "bookmark", onClick: () => action(async () => { if (await flush()) { await api.saveVersion(study.id, t("学习集工作区", "Study workspace")); showToast(t("版本已保存", "Version saved")); } }) },
        { id: "split", title: t("分屏布局与文档对照…", "Split layout & comparison…"), icon: splitGlyphFor(orientation), keepOpen: true, onClick: () => setMenu(m => m ? { ...m, kind: "layout" } : null) },
        { id: "outline", title: isOutlineActive ? t("切换到脑图", "Switch to Mind Map") : t("切换到大纲", "Switch to Outline"), icon: "outline", onClick: () => action(() => setMode(view === "outlineOnly" ? "mindMapOnly" : view === "splitDocAndOutline" ? "splitDocAndMindMap" : view === "mindMapOnly" ? "outlineOnly" : "splitDocAndOutline")) },
        { id: "theme", title: t("主题与阅读外观…", "Theme & Appearance…"), icon: "appearance", onClick: () => setThemeOpen(true) },
        { id: "search", title: t("搜索学习集…", "Search workspace…"), icon: "search", shortcut: shortcutKeyLabel("Mod+K", platform === "macos"), onClick: () => setShowOmniSearch(true) },
      ],
    },
    {
      id: "study-docs",
      title: t("学习集与文档", "Study Set & Documents"),
      items: [
        { id: "rename", title: t("重命名学习集…", "Rename study set…"), icon: "pen", keepOpen: true, onClick: () => { titleDraft.current = study.title; setMenu(m => m ? { ...m, kind: "study" } : null); } },
        { id: "attach", title: t("关联文档到学习集…", "Attach documents…"), icon: "plus", keepOpen: true, onClick: () => setMenu(m => m ? { ...m, kind: "attach" } : null) },
        ...(tocEligibleDocs.length > 0 ? [{ id: "toc-to-map", title: t("从目录一键生成脑图框架…", "Generate mind map from contents…"), icon: "mindMapTree" as const, onClick: () => openTocImportDialog() }] : []),
        ...(doc ? [{ id: "compare", title: referenceID ? t("关闭双文对照", "Close comparison") : t("开启双文对照", "Compare documents"), icon: "compare" as const, shortcut: shortcutKeyLabel("Mod+Alt+S", platform === "macos"), selected: !!referenceID, onClick: () => action(toggleComparison) }] : []),
        { id: "excerpts", title: t("摘录列表…", "Excerpts…"), icon: "highlighter", keepOpen: true, onClick: () => { setMenu(m => m ? { ...m, kind: "excerpts" } : null); } },
      ],
    },
    {
      id: "tools",
      title: t("阅读与摘录工具", "Reading & Excerpt Tools"),
      items: [
        { id: "pen-box", title: t("笔盒", "Pen toolbox"), icon: "pen", onClick: () => window.dispatchEvent(new CustomEvent("aexus-presentation", { detail: { surface: "reader-pen-box", isPresented: true, studySetID: study.id, documentID: doc?.id } })) },
        { id: "tool-submenu", title: t("摘录与手写工具栏","Excerpt and ink tools"), icon:"pen", children:[readerTools,...autoSections] },
        { id: "recall-mask", title: recallMaskOn ? t("关闭回忆遮罩", "Disable recall mask") : t("开启回忆遮罩", "Enable recall mask"), icon: "recallMask", shortcut: shortcutKeyLabel("Mod+Shift+M", platform === "macos"), selected: recallMaskOn, toggle: true, onClick: () => action(toggleRecallMask) },
        { id: "auto-map", title: autoAdd ? t("摘录自动加入脑图", "Auto-add excerpts to map") : t("摘录暂不加入脑图", "Manual add to map"), icon: "addChild", selected: autoAdd, toggle: true, onClick: () => action(() => persist(current => ({ autoAddToMindMap: !current.autoAddToMindMap }))) },
        { id: "export", title: t("导出学习集", "Export study set"), icon: "copy", children: [{ id: "export-formats", title: t("导出格式", "Export format"), items: exportMenuItems }] },
      ],
    },
    {
      id: "nav",
      title: t("检视与导航", "Inspection & Navigation"),
      items: [
        { id: "nav-sidebar", title: nav ? t("收起学习集导航侧栏", "Hide study navigator") : t("显示学习集导航侧栏", "Show study navigator"), icon: "sidebar", onClick: () => showNav(!nav) },
        { id: "page-finder", title: t("书页查找与目录", "Page finder & contents"), icon: "contents", shortcut: shortcutKeyLabel("Mod+0", platform === "macos"), disabled: !doc, onClick: () => action(requestNavigator) },
        { id: "research", title: t("研究与智能词典侧栏", "Research & dictionary"), icon: "pageFinder", shortcut: shortcutKeyLabel("Mod+Shift+D", platform === "macos"), selected: research, onClick: () => action(toggleResearch) },
        ...(doc ? [{ id: "immersive", title: t("沉浸阅读", "Immersive reading"), icon: "immersive" as const, shortcut: shortcutKeyLabel(platform === "macos" ? "Ctrl+Mod+T" : "Mod+Alt+T", platform === "macos"), onClick: () => action(() => setImmersive(true)) }] : []),
        ...(doc && doc.format !== "media" ? [{ id: "page-jump", title: doc.format === "epub" ? t("跳转到指定章节…", "Go to chapter…") : t("跳转到指定页码…", "Go to page number…"), icon: "jumpSource" as const, shortcut: shortcutKeyLabel("Mod+G", platform === "macos"), onClick: () => setPageJump({ anchor: menu?.anchor ?? null, trigger: menu?.trigger ?? null }) }] : []),
        { id: "shortcuts", title: t("快捷键指南", "Keyboard shortcuts"), icon: "gear", shortcut: shortcutKeyLabel("Mod+/", platform === "macos"), onClick: () => setShowShortcuts(true) },
      ],
    },
  ];
  const linkSections: PopoverMenuSection[] = [{
    id: "link",
    title: t("视图联动", "Source Linking"),
    items: ([
      ["both", "双向联动", "Bidirectional"],
      ["docToMap", "文档 → 脑图", "Document → map"],
      ["mapToDoc", "脑图 → 文档", "Map → document"],
      ["none", "关闭联动", "Off"],
    ] as const).map(([id, zh, en]) => ({
      id,
      title: t(zh, en),
      icon: "crossLink" as const,
      selected: link === id,
      onClick: () => setLink(id),
    })),
  }];
  const lassoSections: PopoverMenuSection[] = [{
    id: "lasso-mode",
    title: t("套索摘录模式", "Lasso Excerpt Mode"),
    items: [
      {
        id: "lassoExcerpt",
        title: t("自由套索摘录", "Freehand Lasso"),
        subtitle: t("自由勾画轮廓，保留真实形状生成图形卡片", "Draw any freehand contour to create a graphic card"),
        icon: "lasso",
        selected: currentTool === "lassoExcerpt",
        onClick: () => activateTool("lassoExcerpt"),
      },
      {
        id: "rectExcerpt",
        title: t("矩形套索摘录", "Rectangle Lasso"),
        subtitle: t("拖拽矩形框选，直接生成矩形图形卡片", "Drag a rectangle to create a rectangular image card"),
        icon: <StudyReaderGlyph kind="marqueeSelect"/>,
        selected: currentTool === "rectExcerpt",
        onClick: () => activateTool("rectExcerpt"),
      },
    ],
  }];
  const otherStudies = useMemo(() => studySets.filter(s => !s.isTrashed && s.id !== study.id), [studySets, study.id]);
  return <section className="study-shell" data-organizer-expanded={organizer.expanded} data-study-set-id={study.id} data-active-document-id={doc?.id} data-reference-document-id={referenceID??undefined} data-has-selected-topic={hasMap && hasSelectedTopic} data-split-orientation={orientation} data-research-enabled={research}>
    {platform === "macos" && <div className="study-title-rail" data-tauri-drag-region/>}
    {immersive && <div className="study-immersive-pill" role="toolbar" aria-label={t("沉浸阅读悬浮栏","Immersive study controls")}>
      <button type="button" title={t("返回文库","Library")} onClick={() => action(() => routeAway({kind:"library",section:"studySets"}))}><ReaderGlyph kind="home" size={16}/></button>
      <button type="button" title={t("学习集导航","Study navigator")} aria-pressed={nav} onClick={() => action(async () => { if (await setImmersive(false)) showNav(true); })}><ReaderGlyph kind="sidebar" size={16}/></button>
      {doc && <button type="button" title={t("书页查找与目录","Page finder")} onClick={() => action(requestNavigator)}><ReaderGlyph kind="contents" size={16}/></button>}
      {doc && allowedTools.includes("selectText") && <button type="button" title={t("文本选择","Text selection")} aria-pressed={currentTool === "selectText"} onClick={() => activateTool("selectText")}><StudyReaderGlyph kind="textCursor"/></button>}
      {doc && (allowedTools.includes("lassoExcerpt") || allowedTools.includes("rectExcerpt")) && (
        <button
          type="button"
          className="study-lasso-trigger"
          title={t("套索摘录（点击切换自由套索 / 矩形套索）","Lasso excerpt (click to switch freehand / rectangle)")}
          aria-label={currentTool === "rectExcerpt" ? t("矩形套索摘录", "Rectangle lasso") : t("自由套索摘录", "Freehand lasso")}
          aria-pressed={currentTool === "lassoExcerpt" || currentTool === "rectExcerpt"}
          aria-haspopup="dialog"
          aria-expanded={menu?.kind === "lasso"}
          onClick={e => {
            if (currentTool !== "lassoExcerpt" && currentTool !== "rectExcerpt") activateTool("lassoExcerpt");
            openMenu("lasso", e.currentTarget);
          }}
        >
          {currentTool === "rectExcerpt" ? <StudyReaderGlyph kind="marqueeSelect"/> : <ReaderGlyph kind="lasso" size={16}/>}
          <StudyReaderGlyph kind="chevronDown"/>
        </button>
      )}
      <i aria-hidden="true"/>
      <button type="button" title={isOutlineActive ? t("切换到脑图","Mind Map") : t("切换到大纲","Outline")} onClick={() => action(async () => { if (await setImmersive(false)) await setMode(isOutlineActive ? "splitDocAndMindMap" : "splitDocAndOutline"); })}><ReaderGlyph kind={isOutlineActive ? "mindMapTree" : "outline"} size={16}/></button>
      <button type="button" title={t("全局搜索","Search")} onClick={() => setShowOmniSearch(true)}><ReaderGlyph kind="search" size={16}/></button>
      <i aria-hidden="true"/>
      <button type="button" className="study-exit-immersive study-exit-immersive-btn" onClick={()=>action(()=>setImmersive(false))}>{t("退出沉浸","Exit immersive")}</button>
    </div>}
    <div className="study-toolbar" style={immersive||organizer.expanded?{display:"none"}:undefined} role="toolbar" aria-label={t("学习集工具","Study tools")}>
      <span onContextMenu={e => {
        if (!canUseNativeContextMenu() || !doc) return;
        e.preventDefault();
        void showNativeContextMenu([
          { kind: "item", id: "nav", label: nav ? t("收起学习集导航", "Hide Study Navigator") : t("显示学习集导航", "Show Study Navigator") },
          { kind: "separator" },
          { kind: "item", id: "finder", label: t("书页查找与目录", "Page Finder & Contents") + " (" + shortcutKeyLabel("Mod+0", platform === "macos") + ")" },
        ], null).then(res => {
          if (!res.handled || !res.selectedId) return;
          if (res.selectedId === "nav") showNav(!nav);
          else if (res.selectedId === "finder") action(requestNavigator);
        });
      }}><Control label={t("导航","Navigator")} active={nav} onClick={() => showNav(!nav)}><ReaderGlyph kind="sidebar"/></Control></span>
      <Control label={t("文库","Library")} onClick={() => action(() => routeAway({kind:"library",section:"studySets"}))}><ReaderGlyph kind="home"/></Control>
      <Control label={t("撤销","Undo")} disabled={!historyState.canUndo} onClick={() => action(() => mind.current?.undo())}><ReaderGlyph kind="undo" size={18}/></Control>
      <Control label={t("重做","Redo")} disabled={!historyState.canRedo} onClick={() => action(() => mind.current?.redo())}><ReaderGlyph kind="redo" size={18}/></Control><i/>
      <Control controlId="study.view.document" label={t("显示文档","Show document")} active={hasDoc} onClick={() => action(() => setMode(hasDoc ? ((view === "splitDocAndOutline" || (view === "docOnly" && prefersOutline.current)) ? "outlineOnly":"mindMapOnly") : (view === "outlineOnly" ? "splitDocAndOutline":"splitDocAndMindMap")))}>{t("文档","Doc")}</Control>
      <Control controlId="study.view.map" label={t("显示脑图","Show mind map")} active={hasMap} onClick={() => action(() => setMode(hasMap ? "docOnly" : prefersOutline.current ? "splitDocAndOutline" : "splitDocAndMindMap"))}>{t("脑图","Map")}</Control>
      {trigger("link",t("双向联动","Source linking"),<StudyReaderGlyph kind="crossLink"/>,link !== "none" ? "is-active":"")}
      <i/>{!!allowedTools.length&&trigger("auto",t("自动摘录设置","Automatic excerpt settings"),<StudyReaderGlyph kind="automaticExcerpt"/>)}
      {toolsForReader.filter(([id]) => id !== "rectExcerpt" && allowedTools.includes(id)).map(([id,icon,zh,en]) =>
        id === "lassoExcerpt"
          ? <button key={id} type="button" className="study-control study-reader-tool study-menu-trigger study-lasso-trigger"
              title={t("套索摘录（点击切换自由套索 / 矩形套索）","Lasso excerpt (click to switch freehand / rectangle)")}
              aria-label={currentTool === "rectExcerpt" ? t("矩形套索摘录", "Rectangle lasso") : t(zh,en)}
              aria-pressed={currentTool==="lassoExcerpt" || currentTool==="rectExcerpt"}
              aria-haspopup="dialog" aria-expanded={menu?.kind==="lasso"} disabled={!doc}
              onClick={e => {
                if (currentTool !== "lassoExcerpt" && currentTool !== "rectExcerpt") activateTool("lassoExcerpt");
                openMenu("lasso", e.currentTarget);
              }}>{currentTool === "rectExcerpt" ? <StudyReaderGlyph kind="marqueeSelect"/> : icon}<StudyReaderGlyph kind="chevronDown"/></button>
          : <Control key={id} label={t(zh,en)} active={currentTool===id} readerTool disabled={!doc} onClick={() => activateTool(id)}>{icon}</Control>)}
      <span onContextMenu={e => {
        if (!canUseNativeContextMenu()) return;
        e.preventDefault();
        const triggerEl = e.currentTarget.querySelector("button");
        void showNativeContextMenu([
          { kind: "item", id: "rename", label: t("重命名 / 切换学习集…", "Rename / Switch Study Set…") },
          { kind: "item", id: "documents", label: t("已关联文档列表…", "Attached Documents…") },
          { kind: "item", id: "attach", label: t("关联新文档…", "Attach New Documents…") },
          { kind: "separator" },
          { kind: "item", id: "library", label: t("返回学习集库", "Back to Study Sets") },
        ], null).then(res => {
          if (!res.handled || !res.selectedId) return;
          if (res.selectedId === "rename") openMenu("study", triggerEl);
          else if (res.selectedId === "documents") openMenu("documents", triggerEl);
          else if (res.selectedId === "attach") openMenu("attach", triggerEl);
          else if (res.selectedId === "library") action(() => routeAway({ kind: "library", section: "studySets" }));
        });
      }}>{trigger("study",study.title,<><b>{study.title}</b><StudyReaderGlyph kind="chevronDown"/></>,"study-name")}</span>
      <i/><Control controlId="study.view.outline" label={t("切换大纲","Toggle outline")} active={view==="outlineOnly" || view==="splitDocAndOutline"} onClick={() => action(() => setMode(view==="outlineOnly" ? "mindMapOnly" : view==="splitDocAndOutline" ? "splitDocAndMindMap" : view==="mindMapOnly" ? "outlineOnly" : "splitDocAndOutline"))}><ReaderGlyph kind="outline"/></Control>
      <div className="study-space" data-tauri-drag-region/>
      <Control label={t("卡片","Cards")} active={cards} onClick={() => { setCardRequest(undefined); setCardTarget(selected ?? undefined); showCards(!cards); }}>{t("卡片","Cards")}</Control>
      <Control label={t("复习","Review")} onClick={() => action(() => routeAway({kind:"review",studySetId:study.id}))}>{t("复习","Review")}</Control>
      <Control label={t("研究资料","Research resources")} active={research} onClick={() => action(toggleResearch)}><ReaderGlyph kind="pageFinder"/></Control>
      {layoutChoice}
      <Control label={t("搜索","Search")} onClick={() => setShowOmniSearch(true)}><ReaderGlyph kind="search"/></Control>
      {trigger("more",t("更多","More"),<ReaderGlyph kind="ellipsis" size={18}/>)}
    </div>
    <div className="study-body">
      {nav && !immersive && <StudyNavigatorSidebar
        study={study}
        studySets={studySets}
        folders={folders}
        mountedDocs={linkedDocs}
        activeDocId={doc?.id ?? null}
        viewMode={view}
        onSelectMode={next => action(() => setMode(next))}
        onSelectDocument={id => { if (activate(id) && !hasDoc) void setMode(view === "outlineOnly" ? "splitDocAndOutline" : "splitDocAndMindMap").catch(report); }}
        onOpenStudySet={id => action(() => routeAway({ kind: "study", studySetId: id }))}
        onOpenSearch={() => setShowOmniSearch(true)}
        onAttachDocument={(anchor, triggerEl) => { setMenu({ kind: "attach", anchor, trigger: triggerEl }); }}
        onClose={() => showNav(false)}
      />}
      <div className="study-stage" ref={stage} data-study-mode={organizer.expanded?"docOnly":view} data-split-ratio={ratio} style={horizontal?{gridTemplateColumns:hasDoc && hasMap ? gridTrack : "minmax(0,1fr)",gridTemplateRows:"minmax(0,1fr)"}:{gridTemplateRows:hasDoc && hasMap ? gridTrack : "minmax(0,1fr)",gridTemplateColumns:"minmax(0,1fr)"}}>
        <div className="study-map" style={mapStyle}>
          <MindMapWorkspace ref={mind} initialMode={view === "outlineOnly" || view === "splitDocAndOutline" ? "outline" : "map"} captureRecordedStudyHost={captureRecordedStudyHost} studyChangePending={studyChangePending} excerptFilter={excerptFilter} studySetId={study.id} onHistoryChanged={onHistoryChanged} onSidePanelRequiredWidthChanged={setMinimumMapWidth} onHasSelectedTopicChanged={setHasSelectedTopic} onPickExcerpt={trigger => openMenu("excerpts", trigger ?? null)} onOpenTocImport={tocEligibleDocs.length ? () => openTocImportDialog() : undefined} tocImportDocTitle={doc && doc.format !== "media" && doc.format !== "image" ? doc.title : tocEligibleDocs[0]?.title ?? null} onSwapPanes={hasDoc&&hasMap?swap:undefined} onJumpSource={onJump} onSelectionChange={onSelected}/>
        </div>
        {hasDoc && hasMap && <StudySplitDivider key={orientation} horizontal={horizontal} drag={drag} ratio={ratio} begin={noteIntent} save={saveRatio}/>}
        <div className="study-doc" style={docStyle}>
          {doc ? <StudyComparison study={study} documents={linkedDocs} primary={doc} referenceID={referenceID} onReferenceChange={selectReference}
            tool={currentTool} color={color} committedExcerpts={committedExcerpts} committedExcerptsReady={excerptsLoaded} onToolChange={setTool} onSelectColor={setColor}
            mapBindings={readerMapBindings} onNavigateTopic={navigateFromDoc} onExcerptChanged={refreshReaderExcerpts}
            onDocumentUpdated={()=>{void refreshLibrary().catch(report);}}>
            {restoredPage => <DocumentReaderPane initialPage={restoredPage} key={doc.id} organizer={organizer} document={doc} studySetId={study.id} committedExcerpts={committedExcerpts} committedExcerptsReady={excerptsLoaded} toolMode={currentTool} onToolChange={setTool} immersive={immersive} activeColorIndex={color}
            {...readerMapBindings}
            onRequestTocImportDialog={() => openTocImportDialog(doc.id)}
            headerToolbar={actions => organizer.expanded ? <div className="study-docbar">{docTabs}{docExtras}</div> : <StudyDocumentStrip document={doc} study={study} tabs={docTabs} extra={docExtras} actions={actions}
              referenceID={referenceID} toggleComparison={()=>action(toggleComparison)} closeComparison={()=>selectReference(null)}
              onShowNotebook={(source,notebook)=>{if (activate(source)) selectReference(notebook);}}/>} onSelectColor={setColor}
            jumpRequest={jump?.documentId===doc.id ? jump : null}
            onNavigateTopic={(nodeID,edit,ownsSelection)=>navigateFromDoc(doc.id,nodeID,edit,ownsSelection)}
            onExcerptCreated={async (ex,node,ownsSelection) => {
              const ownerStage=stage.current;
              const linked=node ?? ex.linkedNodeID;
              const [,reloaded]=await Promise.all([
                loadExcerpts(),
                linked && ownerStage?.isConnected && stage.current===ownerStage && ownsStudy()
                  ? mind.current?.reload()
                  : Promise.resolve(true),
              ]);
              if (!linked || !ownerStage?.isConnected || stage.current!==ownerStage || !ownsStudy()) return;
              if (reloaded===false) throw new Error(t("未能刷新学习集脑图","The study workbook could not be refreshed"));
              if (ownsSelection?.() && ownerStage.isConnected && stage.current===ownerStage && ownsStudy()) focusFromDoc(linked);
            }}
            onExcerptChanged={refreshReaderExcerpts}
            onDocumentUpdated={() => { void refreshLibrary().catch(report); }}/>}
          </StudyComparison> : <><div className="study-docbar">{docTabs}{docExtras}</div><div className="study-empty"><ReaderGlyph kind="singleDocument" size={28}/><strong>{t("没有打开的文档","No open document")}</strong>{linkedDocs.length?trigger("documents",t("打开文档","Open document"),t("打开文档","Open document")):trigger("attach",t("关联文档","Attach document"),t("关联文档","Attach document"))}</div></>}
        </div>
      </div>
      {!immersive && research && <StudyResearchDrawer study={study} documents={documents} excerpts={excerpts} activeDocumentId={doc?.id ?? null} onJump={goTo} focusedTitle={topicTitle} focusedTopicId={selected} focusedTopic={selectedTopic} request={researchRequest} refreshKey={researchRevision} canAddToCard={!!selected} onAddDefinitionToCard={(_term, definition, sourceCardId) => {
        if (!selected || !mind.current) return;
        const trimmedDef = definition.trim();
        if (!trimmedDef) return;
        void (async () => {
          const status = await mind.current?.appendTopicNote(selected, `【词典释义】${trimmedDef}`, sourceCardId);
          if (status === "added") {
            const refreshed = await loadExcerpts();
            setResearchRevision(v => v + 1);
            if (refreshed) {
              showToast(t("已添加到卡片批注", "Added definition to card notes"));
            } else {
              showToast(t("批注已保存，未能刷新摘录", "The note was saved but excerpts could not be refreshed"));
            }
          } else if (status === "duplicate") {
            showToast(t("这条释义已在卡片批注中", "This definition is already in the card notes"));
          } else {
            showToast(t("未能添加释义到卡片批注，请先完成脑图编辑后重试", "Could not add definition to card notes; finish any active map edit and retry"));
          }
        })();
      }} onClose={()=>{showResearch(false);setResearchRequest(null);}}/>}
      {!immersive && cards && <StudyCards studyId={study.id} colorRevision={colorCommit.revision} requestId={cardRequest} target={cardTarget} close={()=>showCards(false)} goTo={goTo} flush={flush} beginCardTitleEdit={beginCardTitleEdit}/>}
    </div>
    {exportPanel==="pdf" && <DocumentPdfExport documents={linkedDocs} activeDocumentId={doc?.id ?? null} studySetId={study.id} onClose={()=>setExportPanel(null)}/>}
    {tocDialogDocId && (() => {
      const sheet = mind.current?.activeSheet() ?? null;
      const selTopic = selected && selectedTopic ? {
        id: selected,
        title: selectedTopic.title,
        isRoot: sheet?.root.id === selected,
      } : null;
      return (
        <TocToMindMapDialog
          studySetID={study.id}
          studyTitle={study.title}
          documents={tocEligibleDocs}
          initialDocumentId={tocDialogDocId}
          activeSheet={sheet}
          selectedTopic={selTopic}
          onImport={handleDialogTocImport}
          onOpenManualToc={targetId => {
            if (activate(targetId)) {
              if (!hasDoc) void setMode(view === "outlineOnly" ? "splitDocAndOutline" : "splitDocAndMindMap").catch(report);
              void action(requestNavigator);
            }
          }}
          onClose={() => setTocDialogDocId(null)}
        />
      );
    })()}
    {exportPanel==="package" && <LibraryPackageExport owner={{kind:"study",id:study.id,title:study.title}} onClose={()=>setExportPanel(null)}/>}
    {themeOpen && <ThemePopover anchor="right" onClose={()=>setThemeOpen(false)} reading={{
      documentId:doc?.id, colorIndex:color, continuousPdfSpread:true, markdownPaging:true,
      onColor:async index=>{
        setColor(index);
        const owner=mind.current;
        if (!owner) {
          if (selected) throw new Error(t("学习集脑图尚未就绪","The study workbook is not ready"));
          return;
        }
        if (!owner.inspect().selectedNodeIDs.length) return;
        const previousRead=colorCommit.lastRead.current;
        await owner.colorSelectedStudyTopics(index);
        const read=colorCommit.lastRead.current;
        if(read && read!==previousRead && !await read && mind.current===owner)
          throw new Error(t("颜色已保存，未能刷新摘录","The color was saved but excerpts could not be refreshed"));
      },
      onMapLayout:async style=>{
        const owner=mind.current;
        if (!owner)
          throw new Error(t("学习集脑图尚未就绪","The study workbook is not ready"));
        await owner.setStudyGraphLayout(style);
      },
      onSplit:setSplit, onStudyOption:(key,enabled)=>persist({[key]:enabled})
    }}/>}
    {pageJump && doc && <StudyPageJump key={doc.id} document={doc} studyID={study.id} anchor={pageJump.anchor} trigger={pageJump.trigger}
      onClose={()=>setPageJump(null)} onNavigate={(documentId,pageIndex)=>setManualPulse({documentId,pageIndex,nonce:++seq.current})}/>}
    {menu?.kind === "documents" && <StudyDocumentList anchor={menu.anchor} trigger={menu.trigger} study={study} documents={linkedDocs} activeID={docId} closedIDs={hidden}
      onSelect={id=>{if(activate(id) && !hasDoc)void setMode(view === "outlineOnly" ? "splitDocAndOutline" : "splitDocAndMindMap").catch(report);}}
      onOpenAll={()=>setHidden([])} onReorder={moveTabs} onSettings={()=>setThemeOpen(true)} close={closeMenu}/>}
    {menu?.kind==="excerpts" && <StudyExcerptPicker studyID={study.id} model={picker} documents={linkedDocs}
      anchor={menu.anchor} trigger={menu.trigger} close={closeMenu} onSelect={selectExcerpt}
      onInsert={insertExcerpt}/>}
    {menu && menu.kind !== "documents" && menu.kind !== "excerpts" && <Popup className={menu.kind === "layout" ? "sp-popover sp-split-popup" : "sp-popover"} centerOnToolbar={menu.kind === "study"} anchor={menu.anchor} trigger={menu.trigger} label={t("学习集选项","Study options")} close={closeMenu}>
      {menu.kind==="sources" && <div className="sp-sources"><strong>{t("选择原文位置","Choose a source")}</strong>{sourceChoices.map((src,index) => <button className="study-option" key={index} onClick={()=>{goTo(src.doc,src.page,src.ex,src);closeMenu();}}><span>{libraryDocs.get(src.doc)?.title ?? src.doc} · p.{src.page+1}<br/><small>{src.ex ? committedExcerpts.get(src.ex)?.text : null}</small></span></button>)}</div>}
      {menu.kind==="link" && <ReaderPopoverMenu sections={linkSections} onClose={closeMenu} minWidth={184}/>}
      {menu.kind==="lasso" && <ReaderPopoverMenu sections={lassoSections} onClose={closeMenu} minWidth={256}/>}
      {menu.kind==="auto" && <ReaderPopoverMenu sections={autoSections} onClose={closeMenu} minWidth={228}/>}
      {menu.kind==="layout" && <StudySplitLayoutPopover
        orientation={orientation}
        viewMode={view}
        ratio={ratio}
        linkMode={link}
        documents={linkedDocs}
        activeDocId={doc?.id ?? null}
        referenceID={referenceID}
        onSelectOrientation={next => action(() => setSplit(next))}
        onSelectRatio={nextRatio => {
          const nextMode = view === "outlineOnly" ? "splitDocAndOutline" : (view === "docOnly" || view === "mindMapOnly" || view === "reviewMode") ? "splitDocAndMindMap" : view;
          action(async () => {
            setMinimumMapWidth(0);
            if (nextMode !== view) {
              await setMode(nextMode, () => true, { splitOrientation: orientation, splitRatio: nextRatio });
              return;
            }
            setRatio(nextRatio);
            await persist({ splitRatio: nextRatio });
          });
        }}
        onSelectLinkMode={next => setLink(next)}
        onSelectViewMode={next => action(() => setMode(next))}
        onSelectReference={refId => {
          action(async () => {
            if (refId && !hasDoc && !(await setMode(comparisonMode))) return;
            selectReference(refId);
          });
        }}
        onClose={closeMenu}
      />}
      {menu.kind==="attach" && <StudyAttachPanel documents={documents} linked={study.documentIDs} onAttach={id => action(() => attachDocument(id))}/>}
      {menu.kind==="study" && <StudyQuickManagePopover
        study={study}
        otherStudies={otherStudies}
        mountedDocs={linkedDocs}
        activeDocId={doc?.id ?? null}
        titleDraft={titleDraft.current}
        onTitleChange={value => { titleDraft.current=value; }}
        onSaveTitle={() => {
          const title = titleDraft.current.trim();
          if (title) action(async () => {
            await persist({title});
            if (titleDraft.current.trim() === title) setMenu(previous => previous === menu ? null : previous);
          });
        }}
        onOpenStudy={id => action(() => routeAway({ kind: "study", studySetId: id }))}
        onOpenDoc={id => { if (activate(id) && !hasDoc) void setMode(view === "outlineOnly" ? "splitDocAndOutline" : "splitDocAndMindMap").catch(report); closeMenu(); }}
        onAttachDocs={() => setMenu({ ...menu, kind: "attach" })}
        onToggleAutoAdd={() => action(() => persist(current => ({ autoAddToMindMap: !current.autoAddToMindMap })))}
        onToggleAutoOCR={() => action(() => persist(current => ({ autoOcr: !current.autoOcr })))}
      />}
      {menu.kind==="more" && <ReaderPopoverMenu sections={moreSections} onClose={closeMenu} minWidth={256}/>}
    </Popup>}
  </section>;
}
