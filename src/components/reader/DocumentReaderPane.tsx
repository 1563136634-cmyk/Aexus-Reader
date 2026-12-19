import { ReaderExcerptActions, type ReaderExcerptActionsHandle } from "./ReaderExcerptActions";
import type { ExcerptPageMargin } from "./ReaderExcerptMenu";
import { excerptContent, excerptPage, excerptRegion, excerptDefinition, excerptMergeTarget, excerptCardExists, setExcerptCardTitle, useExcerptSpeech, type ExcerptEdit } from "./ReaderExcerptMenuActions";
import { pdfPageSource } from "./pdfSelectionLines";
import { studySession } from "../mindmap/WorkbookSession";
import type { StudyTocImportRequest, StudyTocImportOptions, StudyTocImportReceipt } from "../mindmap/StudyTocImportPlan";
import { useReaderInkHistory } from "./useReaderInkHistory";
import { selectPaneSettings } from "./readerSettings";
import { editHistoryOwner } from "../../store/menuContext";
import { hasPrimaryModifier } from "../common/ShortcutCatalog";
import { hasInputFocus } from "../../store/desktopCommands";
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ReaderComparisonContext } from "./readerComparison";
import { CommonDialog } from "../common/CommonDialog";
import { convertFileSrc, isTauri } from "@tauri-apps/api/core";
import { confirm as confirmDialog } from "@tauri-apps/plugin-dialog";
import type { ReactNode } from "react";
import { Bookmark, BookOpen, FileText, Layers, List, Minus, Plus, X } from "lucide-react";
import { api } from "../../api/tauri";
import { invalidateEpubAssetCache } from "../../api/epubAssetCache";
import { acquirePdfTileUrl } from "../../api/pdfRaster";
import { finishPresentation } from "../../store/presentationAck";
import { useText } from "../../store/i18n";
import { leaveNotebookFor } from "../../store/useNotebookSession";
import { adoptCommittedStudy, useAexusStore } from "../../store/useAexusStore";
import type { AexusDocument, CodableRect, Excerpt, PageAnnotation, ParsedEpub, PdfExtendedNote, PdfReadingFold, ReaderToolMode, TocItem } from "../../types/aexus";
import { NotePaper, type PaperNote } from "./NotePaper";
import type { ReaderOrganizerHost } from "./useReaderOrganizer";
import { ReaderOrganizerContent } from "./ReaderOrganizerContent";
import { useReaderOrganizerSurface } from "./useReaderOrganizerSurface";
import { useVirtualPageEditor } from "./useVirtualPageEditor";
import { VirtualPages } from "./VirtualPages";
import { dispatchLiveCommand, useLiveCommands } from "../../store/liveCommands";
import { joinedSourceRects, readJumpRect, resolveSourcePage, visibleSource } from "./readerSourceJump";
import { pageRect, projectQuotes } from "./pageGeometry";
import { readerFrame } from "./readerFrame";
import { useReaderLiveControls } from "./readerLiveControls";
import { displayForFormat, moveTextViewport, persistReaderDisplay, useTextPageWheel, type ReaderDisplay as Display } from "./readerDisplay";
import { cancelEpubSpreadTurn,readEpubPosition,restoreEpubPosition } from "./epubPagination";
import { ReaderSheet, useContinuousSheets } from "./ReaderSheet";
import { PdfPageTransition } from "./PdfPageTransition";
import { PdfScrollbars } from "./PdfScrollbars";
import { revealSpreadPage, scrollToReaderSheet } from "./readerContinuousViewport";
import { updateStudy } from "../study/StudyControls";
import { useExcerptToolbar } from "./excerptToolbar";
import { ReaderPenBox } from "./ReaderPenBox";
import { ReaderProgressRail } from "./ReaderProgressRail";
import { ReaderNavigator } from "./ReaderNavigator";
import { EpubThumbnailSource } from "./ReaderThumbnailImage";
import { useReaderToc, type ReaderTocState } from "./readerToc";
import { flattenReaderToc } from "./readerTocTree";
import { useReaderTocEditing } from "./readerTocEditing";
import { useReaderTocChapterActions } from "./readerTocChapterActions";
import { useReaderTocImport } from "./readerTocImport";
import { useReaderFolds, type PreparedReaderFold } from "./readerFolds";
import { useReaderFoldExport } from "./readerFoldExport";
import { clampReaderZoom, readerPhysicalZoom, READER_ZOOM_LIMITS, useReaderZoom } from "./readerZoom";
import { ReaderPDFFoldControls } from "./ReaderPDFFoldControls";
import { ReaderPDFFoldEditor } from "./ReaderPDFFoldEditor";
import { ReaderPDFFoldEdges, type ReaderFoldEdgeEdit } from "./ReaderPDFFoldEdges";
import { clearReaderTextSelection, useReaderSelection, type ReaderSelectionToken } from "./readerSelection";
import { ReaderArticle } from "./ReaderArticle";
import { ReaderFindBar } from "./ReaderFindBar";
import type { ExcerptDraft } from "./ReaderPage";
import { editDocument,savePosition,waitForReaderWrites } from "./readerPersistence";
import "./ReaderPane.css";
import "./ReaderImmersiveChrome.css";

export interface DirectReaderActions {
  navigatorOpen:boolean; navigatorTab:number; penOpen:boolean; displayOpen:boolean; findOpen:boolean;
  canUndoInk:boolean; canRedoInk:boolean; undoInk:()=>void; redoInk:()=>void; resetRecall:()=>void; setPenOpen:(open:boolean)=>void;
  toggleNavigator:()=>void; selectNavigatorTab:(index:number)=>void;
  togglePen:()=>void; toggleDisplay:()=>void; openPageJump:()=>void; openFind:()=>void;
}
interface Props {
  organizer?:ReaderOrganizerHost;
  role?:"primary"|"reference";
  document:AexusDocument; studySetId:string; toolMode:ReaderToolMode; activeColorIndex:number;
  initialPage?:number; jumpRequest?:{pageIndex:number;excerptId?:string;rects?:CodableRect[];mediaRange?:{startMs:number;endMs:number}|null;sourceDocumentId?:string;nonce:number}|null;
  committedExcerpts?:ReadonlyMap<string,Excerpt>;
  committedExcerptsReady?:boolean;
  onExcerptChanged?:()=>void | Promise<void>;
  onExcerptCreated?:(item:Excerpt,linkedTopicId?:string|null,ownsSelection?:()=>boolean)=>void | Promise<void>;
  onToolChange?:(tool:ReaderToolMode)=>void;
  onSelectColor?:(index:number)=>void; onDocumentUpdated?:(doc:AexusDocument)=>void;
  onPageCommitted?:(documentId:string,page:number)=>void;
  targetParentTopicId?:string|null; sheetIndex?:number; headerCenter?:ReactNode;headerRightExtra?:ReactNode;
  directToolbar?:(actions:DirectReaderActions)=>ReactNode;
  immersiveToolbar?:(actions:DirectReaderActions)=>ReactNode;
  headerToolbar?:(actions:DirectReaderActions)=>ReactNode;
  directMoreItems?:(dismiss:()=>void)=>ReactNode;
  immersive?:boolean;
  onNavigateTopic?:(nodeID:string,edit?:boolean,ownsSelection?:()=>boolean)=>void | Promise<void>;
  onImportTOC?:(request:StudyTocImportRequest,options:StudyTocImportOptions)=>Promise<StudyTocImportReceipt>;
  onRequestTocImportDialog?:()=>void;
  getInsertionTarget?:()=>{sheetIndex:number;topicId:string|null};
  getFocusedTopicId?:()=>string|null;
  autoAddToMindMap?:boolean;beforeCreateExcerpt?:()=>Promise<boolean>;
}
export function supportedReaderTools(format:AexusDocument["format"]):ReaderToolMode[]{
  if(format==="media")return [];
  const tools:ReaderToolMode[]=["hand","selectText","rectExcerpt","lassoExcerpt","pen","highlighter","eraser","shapeRect","shapeArrow","textbox"];
  if(format==="pdf")tools.push("extendNote");
  return format==="pdf"||format==="image"?[...tools,"ocrBox"]:tools;
}
export function DocumentReaderPane(props:Props) {
  return <ReaderSession key={(props.role??"primary")+"|"+props.studySetId+"|"+props.document.id} {...props}/>;
}
// A study recolor transaction increments each affected excerpt's updatedAt. A delayed
// page read must not restore an older color or replace a newer reader-side edit.
function currentExcerpt(row:Excerpt,committed?:ReadonlyMap<string,Excerpt>) {
  const saved=committed?.get(row.id);
  return saved && saved.studySetID===row.studySetID && saved.documentID===row.documentID && saved.updatedAt>row.updatedAt ? saved : row;
}
const emptyPage: never[] = [];
function groupByPage<T extends { pageIndex: number }>(rows: readonly T[]) {
  const pages = new Map<number, T[]>();
  for (const item of rows) {
    const page = pages.get(item.pageIndex);
    if (page) page.push(item); else pages.set(item.pageIndex, [item]);
  }
  return pages;
}
type Menu="display"|"pen"|"jump"|null;
const bounded=(page:number,count:number)=>Math.max(0,Math.min(Math.max(0,count-1),Math.trunc(page)||0));

function ReaderSession(props:Props){
  const t=useText(), {document:input,studySetId:study,toolMode,activeColorIndex:color}=props;
  const [doc,setDoc]=useState(input);
  const comparison=useContext(ReaderComparisonContext);
  const pairedReference=!!comparison?.attached && comparison.referenceID===doc.id;
  const pairedPage=comparison?.attached ? (pairedReference?comparison.referencePage:comparison.primaryID===doc.id?comparison.primaryPage:undefined) : undefined;
  useEffect(()=>{setDoc(prev=>prev.updatedAt>input.updatedAt?prev:input);},[input]);
  const [page,setPage]=useState(()=>bounded(props.initialPage??doc.currentPage,doc.virtualPDF?.pages.length??doc.pageCount));
  const onPageCommitted=props.onPageCommitted;
  useLayoutEffect(()=>{onPageCommitted?.(doc.id,page);},[doc.id,page,onPageCommitted]);
  const [paperWidth,setPaperWidth]=useState<number>(0),[viewportWidth,setViewportWidth]=useState(0);
  const pendingBox=useRef<{id:string;open:boolean}|null>(null);
  const [boxVersion,refreshBox]=useState(0);
  const [menu,setMenu]=useState<Menu>(null),[nav,setNav]=useState(false);
  const [error,setError]=useState(""),[reload,setReload]=useState(0),[contentReady,setContentReady]=useState(doc.format==="pdf");
  const [navTab,setNavTab]=useState(0);
  const [findOpen,setFindOpen]=useState(false);
  const [spacePan,setSpacePan]=useState(false);
  useEffect(()=>{
    if(!spacePan)return;
    const stop=()=>setSpacePan(false);
    window.addEventListener("blur",stop);
    return()=>window.removeEventListener("blur",stop);
  },[spacePan]);
  const immersiveNavigation=useRef({active:Boolean(props.immersive),visible:false});
  useLayoutEffect(()=>{
    const previous=immersiveNavigation.current,next=Boolean(props.immersive);
    if(previous.active===next)return;
    immersiveNavigation.current={active:next,visible:next?nav:previous.visible};
    setNav(next?false:previous.visible);
    if(next)setMenu(null);
  },[props.immersive,nav]);
  const findOpener=useRef<HTMLElement|null>(null);
  const [contentGeneration,setContentGeneration]=useState(-1),[rowsGeneration,setRowsGeneration]=useState(-1);
  const reloadError=useRef<{generation:number;reason:unknown}|null>(null),reloading=useRef(false);
  const persistedNote=useRef<PaperNote|null>(null);
  function openSavedNote(value:PaperNote,replace=false){
    if(!replace&&!canOpenEditor())return false;
    persistedNote.current=value;setNote(value);return true;
  }
  function failRead(generation:number,reason:unknown){reloadError.current={generation,reason};report(reason);}
  const [epub,setEpub]=useState<ParsedEpub|null>(null),[source,setSource]=useState("");
  const [storedExcerpts,setExcerpts]=useState<Excerpt[]>([]),[ink,setInk]=useState<PageAnnotation[]>([]),[notes,setNotes]=useState<PdfExtendedNote[]>([]);
  const [loaded,setLoaded]=useState(false);
  const [draft,setDraft]=useState<ExcerptDraft|null>(null),[storedPick,setPick]=useState<Excerpt|null>(null);
  const [definition,setDefinition]=useState<{title:string;body:string;position:{left:number;top:number}}|null>(null);
  const excerpts=useMemo(()=>props.committedExcerpts ? storedExcerpts.map(row=>currentExcerpt(row,props.committedExcerpts)) : storedExcerpts,[storedExcerpts,props.committedExcerpts]);
  useEffect(()=>{
    if(!study || !props.committedExcerpts || !props.committedExcerptsReady)return;
    const fresh=Array.from(props.committedExcerpts.values()).filter(row=>row.documentID===doc.id);
    setExcerpts(fresh);
    setPick(current=>current && props.committedExcerpts!.has(current.id) ? current : null);
  },[study,doc.id,props.committedExcerpts,props.committedExcerptsReady]);
  const excerptsByPage = useMemo(() => groupByPage(excerpts), [excerpts]);
  const notesByPage = useMemo(() => groupByPage(notes), [notes]);
  const currentStudy = useAexusStore(s => s.studySets.find(st => st.id === study));
  const settings = useAexusStore(selectPaneSettings), setSetting = useAexusStore(s => s.setSetting);
  const recalling = settings["excerpt.recall-mask"] === "true";
  // Match Swift AexusReaderInkLayers.swift:179: study mode defaults to fresh layer state, never falling back to doc.inkLayers.
  const activeInkLayers = (study ? currentStudy?.inkLayersByDocument?.[doc.id] : doc.inkLayers)
    ?? { activeID: "default", referenceID: null, customLayers: [], bindsTextboxes: false };
  const activeLayerID = activeInkLayers?.activeID ?? "default";
  const referenceLayerID = activeInkLayers?.referenceID ?? null;
  const visibleInk = useMemo(() => {
    // Match Swift AexusReaderInkLayers.swift:28-37: active layer + unbound textboxes at 100%,
    // optional reference layer at 35% (hidden in recall mode); all other layers hidden.
    const visible = ink.filter(mark => {
      const layer = mark.inkLayerID ?? (mark.kind === "textbox" ? null : "default");
      if (layer === null || layer === activeLayerID) return true;
      return !recalling && referenceLayerID !== null && layer === referenceLayerID;
    });
    // Render reference layer behind active layer, matching Swift annotationsForExport ordering.
    return referenceLayerID
      ? [...visible.filter(m => (m.inkLayerID ?? (m.kind === "textbox" ? null : "default")) === referenceLayerID),
         ...visible.filter(m => (m.inkLayerID ?? (m.kind === "textbox" ? null : "default")) !== referenceLayerID)]
      : visible;
  }, [ink, activeLayerID, referenceLayerID, recalling]);
  const inkByPage = useMemo(() => groupByPage(visibleInk), [visibleInk]);
  const pick=storedPick ? currentExcerpt(storedPick,props.committedExcerpts) : null;
  const hud=useRef<HTMLElement>(null),[fullPalette,setFullPalette]=useState(false),[moreExcerpt,setMoreExcerpt]=useState(false);
  const excerptActions=useRef<ReaderExcerptActionsHandle>(null);
  const [storedFocus,setFocus]=useState<{page:number;rects:CodableRect[];nonce:number;pulseOwner:object;excerptID?:string;quoteId?:string;inkId?:string;colorIndex?:number}|null>(null);
  const liveJump=useRef(false);
  const [conflict,setConflict]=useState<{id:string;latest?:PdfExtendedNote}|null>(null);
  const [note,setNote]=useState<PaperNote|null>(null);
  const [fold,setFold]=useState<{scope:string;page:number;session:PreparedReaderFold}|null>(null),foldRequest=useRef(0);
  const [active,setActive]=useState<string|undefined>(props.jumpRequest?.excerptId);
  const focus=useMemo(()=>{
    const row=storedFocus?.excerptID ? excerpts.find(item=>item.id===storedFocus.excerptID) : undefined;
    return storedFocus && row && row.colorIndex!==storedFocus.colorIndex ? {...storedFocus,colorIndex:row.colorIndex} : storedFocus;
  },[excerpts,storedFocus]);
  const [clipStart,setClipStart]=useState<number|null>(null);
  const organizer=props.organizer;
  const [textbox,setTextbox]=useState<PageAnnotation|null>(null);
  const [excerptPending,setExcerptPending]=useState(false),[pageMargin,setPageMargin]=useState<ExcerptPageMargin>("none");
  const textMargin=pageMargin!=="none";
  const selectedExcerpt=pick??draft,selectionRef=useRef(selectedExcerpt);
  useLayoutEffect(()=>{selectionRef.current=selectedExcerpt;},[selectedExcerpt]);
  const [busy,setBusy]=useState(false),busyRef=useRef(false),alive=useRef(true);
  const [mediaDuration,setMediaDuration]=useState(0);
  const root=useRef<HTMLElement>(null),port=useRef<HTMLDivElement>(null),media=useRef<HTMLMediaElement>(null);
  const clipPlayback=useRef<{startMs:number;endMs:number}|null>(null), lastMediaCheckpoint=useRef(0);
  const mediaSeek=useRef<number|null>(doc.mediaPositionMilliseconds??null);
  const anchor=useRef<string|undefined>(undefined);
  const mode=displayForFormat(doc.format,settings["reader.display-mode"]??settings["reader.display_mode"]);
  const theme=useAexusStore(s=>s.theme),db=useAexusStore(s=>s.dbPath);
  const contents=useReaderToc(doc,reload,doc.format!=="media"&&(organizer?.tab==="toc"||nav&&navTab===0||menu==="jump"||!props.immersive&&(settings["reader.shows-progress"]??settings["reader.shows_progress"])!=="false"));
  const [headingID,setHeadingID]=useState<string>();
  // Markdown headings share a logical page. Keep source order for repeated titles.
  function jumpToHeading(destination:TocItem|string){
    const rows=flattenReaderToc(contents.items);
    const headings=Array.from(port.current?.querySelectorAll<HTMLElement>(".ar-reader-article :is(h1,h2,h3,h4,h5,h6)")??[]);
    let target:HTMLElement|undefined|null;
    if(typeof destination==="string"){
      target=port.current?.querySelector<HTMLElement>(".ar-reader-article #"+CSS.escape("reader-anchor-"+destination));
    }else{
      const index=rows.findIndex(row=>row.item.id===destination.id);
      const matches=(h:HTMLElement)=>h.textContent?.trim()===destination.title;
      target=headings[index];
      if(!target||!matches(target))target=headings.find(matches)??target;
    }
    if(!target){toast(t("未找到文档中的对应标题","The heading could not be found"));return;}
    readerControls.recordLocation();
    target.scrollIntoView({block:"start"});
    setHeadingID(typeof destination==="string"?rows[headings.indexOf(target)]?.item.id:destination.id);
  }
  const toc:ReaderTocState=doc.format==="markdown"?{...contents,headingID,jumpToHeading}:contents;
  const tocScope=useMemo(()=>JSON.stringify([db,doc.id,doc.format,doc.filePath,doc.fileSize,doc.virtualPDF?.pages??null,reload]),
    [db,doc.id,doc.format,doc.filePath,doc.fileSize,doc.virtualPDF?.pages,reload]);
  const selectionOwner=useReaderSelection(tocScope);
  const {zoom,preference:zoomPreference,setZoom,cancelWheelZoom}=useReaderZoom({document:doc,studySetID:study,scopeKey:tocScope,primary:props.role!=="reference",port,page,paperWidth,
    allowWheel:():boolean=>loaded&&!liveJump.current&&!busyRef.current&&!reloading.current&&!readerControls.isNavigating()});
  const foldScope=useMemo(()=>JSON.stringify([db,doc.id,doc.format,doc.filePath,doc.fileSize,doc.pageCount,doc.virtualPDF?.pages??null]),
    [db,doc.id,doc.format,doc.filePath,doc.fileSize,doc.pageCount,doc.virtualPDF?.pages]);
  const foldExport=useReaderFoldExport({document:doc,studySetID:study||null,scopeKey:foldScope,host:root,canStart:()=>!busyRef.current});
  useLayoutEffect(()=>{
    foldRequest.current++;setFold(null);
    return()=>{foldRequest.current++;};
  },[foldScope]);
  const continuousSpread=doc.format==="pdf" && mode==="continuous" && (settings["reader.two-page-continuous"]??settings["reader.two_page_continuous"])==="true";
  // Auto-fit and a stored manual zoom can differ. A plus click must always enlarge the page.
  const [menuZoom,setMenuZoom]=useState(1);
  useLayoutEffect(()=>{
    if(menu==="display")setMenuZoom(readerPhysicalZoom({doc,port:port.current,page,paperWidth,zoom}));
  },[menu,doc,page,paperWidth,zoom,viewportWidth,mode,continuousSpread]);
  const penWidth=toolMode==="highlighter"?Number(settings["reader.highlighter-width"])||14:Number(settings["reader.pen-width"])||2.6;
  const prevToolRef=useRef(toolMode);
  useEffect(()=>{
    if(prevToolRef.current===toolMode)return;
    prevToolRef.current=toolMode;
    if(!excerptPendingRef.current){selectionOwner.cancel();setDraft(null);}
  },[toolMode,selectionOwner]);
  useEffect(()=>{setFullPalette(false);setMoreExcerpt(false);},[pick?.id,draft]);
  useExcerptToolbar(root,hud,selectedExcerpt);
  const hudOpen = Boolean(pick || draft);
  const excerptPendingRef = useRef(false);
  excerptPendingRef.current = excerptPending;
  const [navDirty, setNavDirty] = useState(false);
  useEffect(()=>{
    if(!hudOpen)return;
    const onOutsidePointerDown=(e:PointerEvent)=>{
      if(busyRef.current||excerptPending)return;
      const target=e.target;
      if(!(target instanceof Element))return;
      if(hud.current?.contains(target)||target.closest(".ar-excerpt-hud,.ar-excerpt-menu,.ar-highlight,dialog,[role=dialog],[role=menu]"))return;
      clearExcerptSelection();
    };
    window.addEventListener("pointerdown",onOutsidePointerDown,true);
    return()=>window.removeEventListener("pointerdown",onOutsidePointerDown,true);
  },[hudOpen,excerptPending]);
  const toast=useAexusStore(s=>s.showToast);
  const count=doc.format==="epub"&&epub?epub.chapters.length:doc.format==="markdown"||doc.format==="image"||doc.format==="media"?1:doc.virtualPDF?.pages.length??doc.pageCount;
  const textSize=Math.max(10,Math.min(40,Number(settings["reader.epub-font-size"]??settings["reader.epub_font_size"])||16));
  const leading=Math.max(1,Math.min(2.4,Number(settings["reader.epub-line-spacing"]??settings["reader.epub_line_spacing"])||1.5));
  const report=useCallback((reason:unknown)=>{if(alive.current)setError(reason instanceof Error?reason.message:String(reason));},[]);
  const inkHistory=useReaderInkHistory(doc.id,study,rowsGeneration,ink,setInk,report);
  const speech=useExcerptSpeech(report);
  useEffect(() => {
    const action = (event: Event) => {
      const id = (event as CustomEvent<string>).detail;
      if (!port.current?.offsetWidth || (id !== "edit.undo" && id !== "edit.redo") || editHistoryOwner() !== root.current || hasInputFocus()) return;
      if (id === "edit.undo" ? inkHistory.canUndo : inkHistory.canRedo) void (id === "edit.undo" ? inkHistory.undo() : inkHistory.redo());
    };
    window.addEventListener("aexus-menu-action", action);
    return () => window.removeEventListener("aexus-menu-action", action);
  }, [inkHistory]);
  useLayoutEffect(()=>{
    const el=port.current;if(!el)return;
    const measure=()=>{const width=doc.format==="pdf"?el.getBoundingClientRect().width:el.clientWidth;if(width>0)setViewportWidth(width);};
    measure();
    const observer=new ResizeObserver(measure);observer.observe(el);return()=>observer.disconnect();
  },[doc.format]);
  const continuous=mode==="continuous" && (doc.format==="pdf"||doc.format==="epub");
  const continuousSheets=useContinuousSheets(port,continuous&&contentReady?count:0,index=>{
    if(!port.current?.offsetWidth)return;
    if(!continuousSpread)go(index,false);
    else if(Math.floor(index/2)!==Math.floor(page/2))go(index-index%2,false);
  });
  const epubOpened=useRef(false);
  const markdownOpened=useRef(false);
  const hasViewport = viewportWidth > 0;
  useLayoutEffect(()=>{
    const viewport=port.current;
    if(!viewport || !contentReady || doc.format!=="markdown" || markdownOpened.current || !hasViewport) return;
    if(viewport.clientHeight<=0 || viewport.offsetWidth<=0) return;
    const savedProgress=doc.readingProgress;
    if(props.jumpRequest || !(savedProgress > 0 && savedProgress < 1)) {
      markdownOpened.current=true;
      return;
    }
    let aliveRestore=true;
    const cancelRestore=()=>{aliveRestore=false;markdownOpened.current=true;};
    const applyScroll=()=>{
      if(!aliveRestore||!port.current)return;
      const maxScroll=Math.max(0,port.current.scrollHeight-port.current.clientHeight);
      if(maxScroll>0){port.current.scrollTop=Math.round(savedProgress*maxScroll);markdownOpened.current=true;}
    };
    viewport.addEventListener("wheel",cancelRestore,{passive:true,once:true});
    viewport.addEventListener("pointerdown",cancelRestore,{passive:true,once:true});
    viewport.addEventListener("keydown",cancelRestore,{passive:true,once:true});
    const raf = requestAnimationFrame(applyScroll);
    void document.fonts.ready.then(()=>{if(aliveRestore)requestAnimationFrame(applyScroll);});
    return()=>{
      aliveRestore=false;
      cancelAnimationFrame(raf);
      viewport.removeEventListener("wheel",cancelRestore);
      viewport.removeEventListener("pointerdown",cancelRestore);
      viewport.removeEventListener("keydown",cancelRestore);
    };
  },[contentReady,doc.id,doc.format,hasViewport]);
  useLayoutEffect(()=>{
    const viewport=port.current;
    if(!viewport || !contentReady || (doc.format!=="pdf"&&doc.format!=="epub")) return;
    if(doc.format==="epub"){
      if(epubOpened.current)return;
      epubOpened.current=true;
      if(page===doc.currentPage&&!props.jumpRequest&&doc.epubCharacterOffset){
        restoreEpubPosition(viewport,page,doc.epubCharacterOffset);
        return;
      }
    }
    if(mode!=="continuous")viewport.scrollTo({left:0,top:0,behavior:"instant"});
    else scrollToReaderSheet(viewport,page);
  },[mode,continuousSpread,contentReady,doc.id]);
  // A vertical scroll in paired continuous mode must not snap back to the
  // left leaf. Explicit jumps in that layout go through scrollToReaderSheet.
  const spreadPage=mode==="spread"?page:undefined;
  useLayoutEffect(()=>{
    const viewport=port.current;
    if(doc.format==="pdf"&&viewport&&!viewport.dataset.readerWheelZoom&&(spreadPage!==undefined||continuousSpread)){
      revealSpreadPage(viewport,page);
    }
  },[spreadPage,continuousSpread,doc.format,zoom,viewportWidth]);
  useEffect(()=>{alive.current=true;return()=>{alive.current=false;};},[]);
  const change=async(fn:(d:AexusDocument)=>AexusDocument):Promise<boolean>=>{
    try{const updated=await editDocument(doc.id,fn);
      if(alive.current){setDoc(updated);props.onDocumentUpdated?.(updated);}
      return true;
    }catch(e){report(e);return false;}
  };
  useEffect(()=>{
    let current=true;if(!reload){setError("");setContentReady(doc.format==="pdf");}
    async function load(){
      if(doc.format==="epub"){if(reload>0)invalidateEpubAssetCache(doc.id);const value=await api.getEpubContent(doc.id);if(current)setEpub(value);}
      else if(doc.format==="markdown"){const value=await api.getMarkdownContent(doc.id);if(current)setSource(value);}
      else if(doc.format==="media"){if(!doc.filePath)throw new Error(t("媒体没有可读取的文件路径","The media file path is missing"));if(current)setSource(convertFileSrc(doc.filePath));}
      else if(doc.format==="image"){
        if(!doc.filePath)throw new Error(t("图像没有可读取的文件路径","The image file path is missing"));
        const url=new URL(convertFileSrc(doc.filePath));if(reload)url.searchParams.set("readerReload",String(reload));if(current)setSource(url.href);
      }
      if(current){setContentReady(true);setContentGeneration(reload);}
    }
    void load().catch(e=>{if(current)failRead(reload,e);});
    return()=>{current=false;};
  },[doc.id,doc.format,doc.filePath,reload,report]);
  useEffect(()=>{
    let current=true;if(!reload)setLoaded(false);
    const load=async()=>{
      const [items,annotations,pageNotes]=await Promise.all([
        api.listExcerpts(study,doc.id),api.listAnnotations(study,doc.id,null),api.listExtendedNotes(study,doc.id)]);
      if(current){
        setExcerpts(items);setInk(annotations);setNotes(pageNotes);setLoaded(true);
        setPick(old=>old?items.find(e=>e.id===old.id)??null:old);
        const baseline=persistedNote.current;
        if(baseline&&baseline.revision>0){
          const fresh=pageNotes.find(n=>n.id===baseline.id)??null;
          setNote(old=>old===baseline?fresh:old);persistedNote.current=fresh;
        }
        setRowsGeneration(reload);
      }
    };
    void load().catch(e=>{if(current)failRead(reload,e);});return()=>{current=false;};
  },[doc.id,study,reload,report]);
  const position=useRef<{page:number;progress:number;ms?:number;book?:ParsedEpub|null}|null>(null);
  const droppedPositionRef=useRef(false);
  const timer=useRef<number|undefined>(undefined);
  const flush=useCallback(()=>{
    window.clearTimeout(timer.current);
    const value=position.current;position.current=null;
    if(!value||droppedPositionRef.current)return;
    const location=value.book&&port.current?readEpubPosition(port.current,value.page,value.book):undefined;
    void savePosition(doc.id,value.page,location?.progress??value.progress,value.ms,location?.offset).catch(e=>toast(String(e)));
  },[doc.id,toast]);
  useLayoutEffect(()=>{
    droppedPositionRef.current=false;
    const drop=(event:Event)=>{
      const id=(event as CustomEvent<{documentID?:string}>).detail?.documentID;
      if(!id||id===doc.id){droppedPositionRef.current=true;window.clearTimeout(timer.current);position.current=null;}
    };
    window.addEventListener("aexus-flush-position",flush);
    window.addEventListener("aexus-drop-position",drop);
    return ()=>{window.removeEventListener("aexus-flush-position",flush);window.removeEventListener("aexus-drop-position",drop);flush();};
  },[doc.id,flush]);
  const publishDocument=(updated:AexusDocument)=>{setDoc(updated);props.onDocumentUpdated?.(updated);};
  const {request:virtual,open:setVirtual,dirty:virtualDirty,bindings:virtualBindings}=useVirtualPageEditor({
    host:root,organizer,sourceID:doc.id,study,flush,beforeSave:props.beforeCreateExcerpt,refresh:props.onExcerptChanged,
    blocked:()=>Boolean(pendingOutsideVirtual||textbox||busyRef.current),
    onCurrent:updated=>{
      setDoc(updated);setPage(bounded(updated.currentPage,updated.pageCount));setFocus(null);
      setPick(null);setActive(undefined);setReload(n=>n+1);
    },
  });
  const beforeDocumentWrite=async()=>{flush();await waitForReaderWrites(doc.id);};
  const folds=useReaderFolds({document:doc,scopeKey:foldScope,owner:selectionOwner,beforeWrite:beforeDocumentWrite,
    exclusive,publish:publishDocument,go,report});
  const previewedFolds=useMemo(()=>(doc.pdfReadingFolds??[]).filter(value=>folds.previewed.has(value.id)),[doc.pdfReadingFolds,folds.previewed]);
  async function prepareFoldEdge(value:PdfReadingFold,owns:()=>boolean):Promise<ReaderFoldEdgeEdit|null>{
    const session=await folds.prepare(value.id,value,owns);
    return session?{commit:(next,authorize)=>folds.savePrepared(session,next,authorize,true)}:null;
  }
  const pdfPreserveImages=settings["reader.preserve-image-colors"];
  const pdfBrightness=settings["reader.brightness"];
  const pdfScope=useMemo(()=>({}),[db,doc.id,doc.filePath,doc.fileSize,doc.virtualPDF,doc.smartCropEnabled,doc.pdfReadingFolds,folds.previewed,reload,theme,pdfPreserveImages,pdfBrightness]);
  const tocImport=useReaderTocImport({document:doc,studySetID:study,scopeKey:tocScope,toc,colorIndex:color,
    perform:props.onImportTOC,exclusive,toast});
  const tocEditing=useReaderTocEditing({document:doc,scopeKey:tocScope,owner:selectionOwner,toc,exclusive,
    beforeWrite:beforeDocumentWrite,publish:publishDocument,report});
  const tocChapters=useReaderTocChapterActions({document:doc,toc,owner:selectionOwner,exclusive,
    beforeWrite:beforeDocumentWrite,publish:publishDocument,
    openReorganization:selection=>setVirtual({mode:"create",selection}),report});
  function openFoldEditor(initial?:PdfReadingFold){
    const request=++foldRequest.current;
    if(busyRef.current)return;
    const origin=selectionOwner.capture(),requestedPage=page,id=initial?.id??crypto.randomUUID();
    const owns=()=>alive.current&&foldRequest.current===request&&selectionOwner.isScopeCurrent(origin);
    folds.clearError();setFold(null);
    void folds.prepare(id,initial,owns).then(session=>{
      if(session&&owns())setFold({scope:foldScope,page:requestedPage,session});
    }).catch(reason=>{if(owns())report(reason);});
  }
  function removeFold(id:string){const current=doc.pdfReadingFolds?.find(value=>value.id===id);if(current)void folds.remove(current);}
  const foldControls=<ReaderPDFFoldControls document={doc} page={page} scopeKey={foldScope} busy={busy} controls={folds} onEdit={openFoldEditor} exportActions={foldExport}/>;
  function remember(p:number,ms?:number,duration?:number,explicitProgress?:number){
    const computedProgress = explicitProgress !== undefined
      ? Math.max(0, Math.min(1, explicitProgress))
      : duration && ms!==undefined
        ? Math.min(1,ms/duration)
        : count>1 ? p/(count-1) : 1;
    position.current={page:p,book:epub,progress:computedProgress,ms};
    window.clearTimeout(timer.current);timer.current=window.setTimeout(flush,360);
  }
  function rememberMarkdownScroll(){
    const el=port.current;
    if(!el||pairedReference)return;
    const maxScroll=el.scrollHeight-el.clientHeight;
    const fraction=maxScroll>0?Math.max(0,Math.min(1,el.scrollTop/maxScroll)):0;
    remember(0,undefined,undefined,fraction);
  }
  function go(value:number,scroll=true,synchronize=true){
    if(scroll)cancelWheelZoom();
    if(!count)return;
    const next=bounded(value,count);
    if(next!==page){
      if(synchronize && comparison && !comparison.navigate(doc.id,next))return;
      if(!excerptPendingRef.current)selectionOwner.cancel();
      if(scroll && synchronize)readerControls.recordLocation();
      setFocus(null);setPage(next);
      if(!pairedReference)remember(next);
      if(!excerptPendingRef.current){setDraft(null);setPick(null);}
    }
    if(scroll){
      if(mode==="continuous"){if(port.current)scrollToReaderSheet(port.current,next);}
      else if(port.current){
        port.current.scrollTo(0,0);
        if(doc.format==="pdf"&&mode==="spread"&&next===page)revealSpreadPage(port.current,next);
      }
    }
  }
  useLayoutEffect(()=>{
    if(pairedPage!==undefined && pairedPage!==page)go(pairedPage,true,false);
  },[pairedPage,page,count]);
  const readerControls=useReaderLiveControls({reference:props.role==="reference",port:port.current,getPort:()=>port.current,doc,study,page,count,zoom,zoomPreference,paperWidth,display:mode,tool:toolMode,
    supported:supportedReaderTools(doc.format),epub,go,setZoom,cancelWheelZoom,setDisplay:persistReaderDisplay,setTool:props.onToolChange});
  function turnText(forward:boolean) {
    if(doc.format==="epub")void readerControls.run("page",forward?"next":"prev").catch(report);
    else if(port.current)moveTextViewport(port.current,forward?1:-1);
  }
  const epubSpread = doc.format==="epub"&&mode==="spread";
  const family=settings["reader.epub-font"]??settings["reader.epub_font"]??"system";
  const margin=Number(settings["reader.epub-margin"]??settings["reader.epub_margin"]??52);
  const paragraphSpacing=Number(settings["reader.epub-paragraph-spacing"]??settings["reader.epub_paragraph_spacing"]??.6);
  const justified=(settings["reader.epub-justified"]??settings["reader.epub_justified"])!=="false";
  // Facing pages already track their own column reflow.
  const epubLayout=epubSpread?"spread":epub?[mode,viewportWidth,zoom,textSize,leading,pageMargin,family,margin,paragraphSpacing,justified].join("|"):undefined;
  useTextPageWheel(port,mode!=="continuous"&&(doc.format==="epub"||doc.format==="markdown"),turnText);
  useLayoutEffect(()=>{
    const viewport=port.current;
    if(epubSpread&&viewport)return ()=>cancelEpubSpreadTurn(viewport);
  },[epubSpread,doc.id,page]);
  useEffect(()=>{if(page!==bounded(page,count))setPage(bounded(page,count));},[page,count]);
  function showSource(destination:number,rects:CodableRect[],nonce:number,excerptID?:string,range?:Excerpt["mediaRange"],swatch?:number,project=true,inkId?:string){
    cancelWheelZoom();
    selectionOwner.cancel();
    const quoteId=project&&(doc.format==="epub"||doc.format==="markdown")?excerptID:undefined;
    setActive(excerptID);setFocus(rects.length||excerptID?{page:destination,rects,nonce,excerptID,quoteId,inkId,pulseOwner:{},colorIndex:swatch}:null);
    if(range){
      clipPlayback.current=range;mediaSeek.current=range.startMs;
      if(media.current?.readyState)media.current.currentTime=range.startMs/1000;
    }
  }
  const appliedJump=useRef<number|null>(null);
  useEffect(()=>{
    const req=props.jumpRequest;
    if(!req){appliedJump.current=null;return;}
    if(req.nonce===appliedJump.current || !contentReady || !count)return;
    // A late annotation load must not replay a page jump after the user has moved on.
    const explicitId=req.excerptId;
    if(explicitId&&!loaded&&!reloadError.current)return;
    const local=explicitId?excerpts.find(ex=>ex.id===explicitId&&ex.documentID===doc.id):undefined;
    let resolved=local?.pageIndex??req.pageIndex;
    if(req.sourceDocumentId && req.sourceDocumentId!==doc.id){
      try { resolved=resolveSourcePage(doc,req.pageIndex,req.sourceDocumentId,local,page); }
      catch(reason){appliedJump.current=req.nonce;report(reason);return;}
    }else if(explicitId&&!local){
      const occurrences=doc.virtualPDF?.pages??[];
      const candidates=occurrences.flatMap((p,i)=>p.sourceExcerptIds?.includes(explicitId)?[i]:[]);
      resolved=candidates.includes(req.pageIndex)?req.pageIndex:candidates.includes(page)?page:candidates[0]??req.pageIndex;
    }
    if(!Number.isInteger(resolved)||resolved<0||resolved>=count)return;
    appliedJump.current=req.nonce;
    go(resolved);
    showSource(resolved,local?.rects.length?local.rects:req.rects??[],req.nonce,explicitId,local?.mediaRange??req.mediaRange,local?.colorIndex);
  },[props.jumpRequest?.nonce,contentReady,loaded,count,error]);
  useLayoutEffect(()=>{
    if(anchor.current){port.current?.querySelector('[data-reader-sheet="'+page+'"] #'+CSS.escape("reader-anchor-"+anchor.current))?.scrollIntoView({block:"nearest"});anchor.current=undefined;}
  },[page,epub,source]);
  useEffect(()=>{
    if(props.role==="reference")return;
    const handler=(e:Event)=>{
      const detail=(e as CustomEvent<{id?:string;surface:string;isPresented:boolean;documentID?:string;studySetID?:string}>).detail;
      if(detail?.surface==="reader-pen-box" && (!detail.documentID||detail.documentID===doc.id) && (!detail.studySetID||detail.studySetID===study)){
        if(detail.isPresented && root.current?.dataset.organizerExpanded==="true"){
          if(detail.id)reportBox(detail.id,false,"Close the page organizer first");return;
        }
        const previous=pendingBox.current;
        if(previous && previous.id!==detail.id)reportBox(previous.id,false,"Superseded by a newer presentation request");
        pendingBox.current=detail.id?{id:detail.id,open:detail.isPresented}:null;
        setMenu(previous=>detail.isPresented?"pen":previous==="pen"?null:previous);refreshBox(n=>n+1);
      }
    };
    window.addEventListener("aexus-presentation",handler);return()=>{window.removeEventListener("aexus-presentation",handler);if(pendingBox.current){reportBox(pendingBox.current.id,false,"Reader closed");pendingBox.current=null;}};
  },[doc.id,study]);
  useLayoutEffect(()=>{
    const request=pendingBox.current;if(!request)return;
    const element=root.current?.querySelector<HTMLElement>("[data-reader-pen-box]");
    const visible=Boolean(element && element.offsetWidth && element.offsetHeight);
    if(visible===request.open){pendingBox.current=null;reportBox(request.id,true);}
    else if(menu==="pen" || !request.open){pendingBox.current=null;reportBox(request.id,false,"Reader pen box is unavailable");}
  },[boxVersion,menu]);
  useEffect(()=>{
    if(!menu||menu==="pen")return;
    const close=(e:PointerEvent)=>{if(!(e.target as Element).closest(".ar-reader-pop,.ar-menu-trigger"))setMenu(null);};
    window.addEventListener("pointerdown",close,true);return()=>window.removeEventListener("pointerdown",close,true);
  },[menu]);
  const pendingContinuousRef=useRef<{draft:ExcerptDraft;swatch:number;token?:ReaderSelectionToken}|null>(null);
  async function exclusive(action:()=>Promise<void>){
    if(busyRef.current)return;
    busyRef.current=true;setBusy(true);
    try{await action();}catch(e){if(!(e instanceof DOMException&&e.name==="AbortError"))report(e);}finally{
      busyRef.current=false;if(alive.current)setBusy(false);
      const next=pendingContinuousRef.current;
      if(next&&alive.current){
        pendingContinuousRef.current=null;
        if(!next.token||selectionOwner.isCurrent(next.token))void commitDraft(next.draft,next.swatch,next.token);
      }
    }
  }
  function requireCurrentSelection(token:ReaderSelectionToken) {
    if(!alive.current||!selectionOwner.isCurrent(token))throw new DOMException("Reader selection changed","AbortError");
  }
  async function navigateSelectedTopic(node:string,token:ReaderSelectionToken,edit=false) {
    const owns=()=>alive.current&&selectionOwner.isCurrent(token);
    if(owns())await props.onNavigateTopic?.(node,edit,owns);
  }
  async function createFromDraft(d:ExcerptDraft,swatch:number,options:{autoAdd?:boolean;signal?:AbortSignal;keepSelection?:boolean;selectionToken?:ReaderSelectionToken;focusCreated?:boolean;initialText?:string}={}){
      const {autoAdd=props.autoAddToMindMap??true,signal,keepSelection=false,selectionToken,focusCreated=true}=options;
      const origin=selectionToken??selectionOwner.capture();
      const checkSelection=()=>{if(!selectionOwner.isScopeCurrent(origin)||selectionToken&&!selectionOwner.isCurrent(selectionToken))throw new DOMException("Reader selection changed","AbortError");};
      checkSelection();
      const body=(options.initialText??d.text).trim();
      if(!loaded || !body)throw new Error(t("摘录尚未就绪","Excerpt source is not ready"));
      if(props.beforeCreateExcerpt && !await props.beforeCreateExcerpt())throw new Error(t("请先完成脑图编辑","Finish the pending map edit first"));
      if(!alive.current || signal?.aborted)throw new Error("Reader was closed or request expired");
      checkSelection();
      const target=props.getInsertionTarget?.();
      const input={studySetId:study,documentId:doc.id,pageIndex:d.page,text:body,rects:d.rects,
        kind:d.kind,colorIndex:swatch,mediaRange:d.mediaRange??null,imagePngBase64:d.imagePngBase64,textGeometryAnchor:d.textGeometryAnchor,
        autoAddToMindMap:!!study&&autoAdd,targetParentTopicId:target?target.topicId:props.targetParentTopicId??null,sheetIndex:target?.sheetIndex??props.sheetIndex??0};
      const result=await api.createExcerpt(input);
      if(!selectionOwner.isScopeCurrent(origin))throw new DOMException("Reader source changed","AbortError");
      if(alive.current){
        setExcerpts(prev=>[...prev,result.excerpt]);
        const current=selectionRef.current,owns=selectionOwner.isCurrent(origin);
        if(owns&&current===d){
          if(keepSelection)setPick(result.excerpt);setDraft(null);setClipStart(null);
          clearReaderTextSelection(root.current);
        }
        if(owns&&(current===d||!current&&root.current?.dataset.committedPageIndex===String(d.page)))setActive(result.excerpt.id);
        await props.onExcerptCreated?.(result.excerpt,result.linkedTopicId,focusCreated?()=>alive.current&&!signal?.aborted&&selectionOwner.isCurrent(origin):undefined);
      }
      return result.excerpt;
  }
  async function commitDraft(d:ExcerptDraft,swatch:number,token?:ReaderSelectionToken){
    if(busyRef.current){pendingContinuousRef.current={draft:d,swatch,token};return;}
    await exclusive(async()=>{await createFromDraft(d,swatch,{selectionToken:token});});
  }

  function copySelectedExcerpt(){
    const selection=pick??draft;if(!selection)return;
    const token=selectionOwner.capture(),text=excerptContent(selection).trim();
    const copied=(message:string)=>{
      if(!alive.current||!selectionOwner.isScopeCurrent(token))return;
      if(!excerptPendingRef.current&&selectionOwner.isCurrent(token)&&selectionRef.current===selection)clearExcerptSelection();
      toast(message);
    };
    if(text){
      void navigator.clipboard.writeText(text).then(()=>copied(t("已复制选中文本","Selected text copied"))).catch(report);return;
    }
    const imagePath=pick?.imagePath,imageData=draft?.imagePngBase64;
    if(!imagePath&&!imageData){report(t("选区暂无可复制的文字或图像","The selection contains no text or image to copy"));return;}
    if(typeof ClipboardItem==="undefined" || !navigator.clipboard.write){report(t("当前系统不支持复制图片","Image clipboard is unavailable on this system"));return;}
    const image=imagePath?api.readMediaBase64(imagePath):Promise.resolve(imageData??"");
    const png=image.then(encoded=>{
      const bytes=atob(encoded.replace(/^data:image\/png;base64,/, ""));
      return new Blob([Uint8Array.from(bytes,character=>character.charCodeAt(0))],{type:"image/png"});
    });
    // Start the write in the original click task; WebKit requires this user activation.
    void navigator.clipboard.write([new ClipboardItem({"image/png":png})])
      .then(()=>copied(t("已复制截图","Image copied"))).catch(report);
  }
  function addSelectedExcerpt(){
    if(excerptPendingRef.current){
      toast(t("请先保存或关闭当前摘录评论/识别编辑","Save or close the current excerpt comment or OCR draft first"));
      return;
    }
    const token=selectionOwner.capture();
    if(draft){
      void exclusive(async()=>{
        const saved=await createFromDraft(draft,color,{selectionToken:token,focusCreated:false});
        if(saved.linkedNodeID)await navigateSelectedTopic(saved.linkedNodeID,token);
      });return;
    }
    if(!pick)return;
    if(pick.linkedNodeID){
      const node=pick.linkedNodeID;
      void exclusive(async()=>{requireCurrentSelection(token);await navigateSelectedTopic(node,token);if(alive.current&&selectionOwner.isCurrent(token))clearExcerptSelection();});return;
    }
    if(!study){clearExcerptSelection();return;}
    const selected=pick;
    void exclusive(async()=>{
      if(props.beforeCreateExcerpt && !await props.beforeCreateExcerpt())throw new Error(t("请先完成脑图编辑","Finish the pending map edit first"));
      requireCurrentSelection(token);
      const target=props.getInsertionTarget?.();
      const attached=await api.attachExcerptToMap(selected.id,selected.updatedAt,target?.sheetIndex??props.sheetIndex??0,target?target.topicId:props.targetParentTopicId);
      if(!alive.current||!selectionOwner.isScopeCurrent(token))return;
      setExcerpts(rows=>rows.map(row=>row.id===attached.id?attached:row));
      if(selectionOwner.isCurrent(token)){setPick(null);setActive(attached.id);}
      if(props.onExcerptCreated)await props.onExcerptCreated(attached,attached.linkedNodeID);
      else if(!await studySession(study).load())throw new Error(studySession(study).snapshot().error||t("未能刷新学习集脑图","Could not refresh the study mind map"));
      if(attached.linkedNodeID)await navigateSelectedTopic(attached.linkedNodeID,token);
    });
  }



  useLiveCommands(req=>{
    if(props.role==="reference")return undefined;
    if(req.command!=="reader.crop" && req.command!=="reader.sidebar")return undefined;
    const route=useAexusStore.getState().route;
    if(route.kind!=="study" && route.kind!=="document" || !port.current?.offsetWidth || (req.documentID && req.documentID!==doc.id) || (req.studySetID && req.studySetID!==study))return undefined;
    return (async()=>{
      const value=req.args.value??(req.command==="reader.crop"?"toggle":""),deadline=performance.now()+4250;
      const valid=()=>{if(!alive.current||req.signal?.aborted||performance.now()>deadline)throw new Error("Reader controls expired or changed");};
      async function waitFor(test:()=>boolean){for(;;){valid();if(test())return;await readerFrame(req.signal,deadline);}}
      if(req.command==="reader.crop"){
        if(doc.format!=="pdf")throw new Error("Smart crop requires a PDF document");
        if(!["true","on","1","false","off","0","toggle"].includes(value))throw new Error("Invalid crop setting");
        const next=value==="toggle"?!doc.smartCropEnabled:["true","on","1"].includes(value);
        const updated=await editDocument(doc.id,d=>({...d,smartCropEnabled:next}));valid();setDoc(updated);props.onDocumentUpdated?.(updated);
        await waitFor(()=>{
          const sheet=port.current?.querySelector('[data-reader-sheet="'+page+'"]'),image=sheet?.querySelector<HTMLImageElement>(".ar-reader-page>img");
          const state=sheet?.getAttribute("data-crop-state");
          const settled=next?(state==="applied"||state==="fallback"):state==="off";
          return settled && Boolean(image?.complete&&image.naturalWidth || sheet?.querySelector(".ar-fold-band")&&!image);
        });
        const sheet=port.current?.querySelector<HTMLElement>('[data-reader-sheet="'+page+'"]');
        return {documentID:doc.id,pageIndex:page,smartCropEnabled:next,cropState:sheet?.dataset.cropState??"off",cropError:sheet?.dataset.cropError??null};
      }
      if(props.immersive)throw new Error("The reader navigator is unavailable during immersive reading");
      const tabs=["toc","bookmarks","excerpts","annotations","folds","thumbnails"], index=tabs.indexOf(value);
      if(!value)return {documentID:doc.id,navigatorVisible:Boolean(root.current?.querySelector<HTMLElement>(".ar-reader-nav")?.offsetWidth),navigatorTab:tabs[navTab]};
      if(index<0 && !["true","on","1","false","off","0","toggle"].includes(value))throw new Error("Invalid sidebar value");
      const next=index>=0|| (value==="toggle"?!nav:["true","on","1"].includes(value));
      const closingNav=navStateRef.current.nav && !next;
      const switchingTab=index>=0 && index!==navStateRef.current.navTab;
      if(navStateRef.current.navDirty && (closingNav || switchingTab)){
        throw new Error("Finish or discard the unsaved TOC or bookmark note draft first");
      }
      if(index>=0)setNavTab(index);setNav(next);
      await waitFor(()=>{
        const aside=root.current?.querySelector<HTMLElement>(".ar-reader-nav");
        return next?Boolean(aside?.offsetWidth&&(index<0||aside.dataset.readerNavIndex===String(index))):!aside;
      });
      return {documentID:doc.id,navigatorVisible:next,navigatorTab:tabs[index>=0?index:navTab]};
    })();
  });
  useLiveCommands(req=>{
    if(props.role==="reference")return undefined;
    const route=useAexusStore.getState().route;
    const workspaceReload=req.command==="workspace.reload"&&route.kind==="document"&&route.documentId===doc.id;
    if(!workspaceReload&&req.command!=="reader.reload-data")return undefined;
    if(organizer?.expanded)return undefined;
    if(route.kind!=="document"&&route.kind!=="study" || req.documentID&&req.documentID!==doc.id || req.studySetID&&req.studySetID!==study)return undefined;
    if(reloading.current||busyRef.current||inkHistory.pending||liveJump.current)throw new Error("Reader is applying another edit");
    return (async()=>{
      reloading.current=true;
      const generation=reload+1,deadline=performance.now()+4400;
      try{
        const record=(await api.listDocuments(true)).find(d=>d.id===doc.id&&!d.isTrashed);
        if(req.signal?.aborted||!alive.current)throw new Error("Reader reload was cancelled");
        if(!record){
          if(root.current?.dataset.readerPendingEdit==="true")throw new Error("The document was removed; the open editor contains an unsaved draft");
          if(workspaceReload)return {scopeUnavailable:true,documentID:doc.id,studySetID:study||null};
          throw new Error("The requested document has been removed");
        }
        reloadError.current=null;setDoc(record);setReload(generation);
        for(;;){
          if(req.signal?.aborted||!alive.current||performance.now()>=deadline)throw new Error("Reader reload did not finish before the request expired");
          const failure=reloadError.current as {generation:number;reason:unknown}|null;
          if(failure?.generation===generation)throw new Error(String(failure.reason));
          const owner=root.current,host=port.current;
          if(owner?.dataset.rowsGeneration===String(generation)&&owner.dataset.contentGeneration===String(generation)&&host){
            const sheet=host.querySelector<HTMLElement>('[data-reader-sheet="'+page+'"]');
            const surfaces=Array.from(sheet?.querySelectorAll<HTMLElement>(".ar-reader-page")??[]);
            let rendered=false,complete=true;
            if(doc.format==="pdf"&&count){
              if(!surfaces.length && sheet?.querySelector(".ar-fold-band")){
                const {sourceId,sourcePage}=pdfPageSource(record,page);
                const [tile]=await Promise.all([api.renderPdfPage(sourceId,sourcePage,.5,useAexusStore.getState().theme),api.getPdfPageText(sourceId,sourcePage)]);
                const proof=new Image(),lease=acquirePdfTileUrl(tile);
                try { proof.src=lease.url;await proof.decode(); }
                finally { lease.release(); }
              }else{
                complete=surfaces.length>0&&surfaces.every(surface=>{
                  if(surface.dataset.tileGeneration===String(generation)&&surface.dataset.tileError)throw new Error(surface.dataset.tileError);
                  if(surface.dataset.textGeneration===String(generation)&&surface.dataset.textStatus==="error")throw new Error("Failed to reload PDF text");
                  const image=surface.querySelector<HTMLImageElement>(":scope > img");
                  return surface.dataset.tileGeneration===String(generation)&&surface.dataset.textGeneration===String(generation)&&surface.dataset.textStatus==="ready"&&Boolean(image?.complete&&image.naturalWidth);
                });
                rendered=complete&&Boolean(sheet?.getBoundingClientRect().width&&host.offsetWidth&&host.offsetHeight);
              }
            }else if(doc.format==="image"){
              const image=sheet?.querySelector<HTMLImageElement>(".ar-reader-page>img");
              if(image?.complete&&!image.naturalWidth)throw new Error("Image could not be decoded");
              complete=Boolean(image?.complete&&image.naturalWidth);rendered=complete&&Boolean(host.offsetWidth&&host.offsetHeight);
            }else rendered=Boolean(host.offsetWidth&&host.offsetHeight&&host.querySelector(".ar-reader-article,audio,video"));
            if(complete){
              if(req.signal?.aborted||!alive.current||performance.now()>=deadline)throw new Error("Reader reload expired");
              return {documentID:doc.id,studySetID:study||null,pageIndex:page,reloadGeneration:generation,rendered,
                excerptCount:Number(owner.dataset.readerExcerptCount),annotationCount:Number(owner.dataset.readerAnnotationCount),noteCount:Number(owner.dataset.readerNoteCount)};
            }
          }
          await readerFrame(req.signal,deadline);
        }
      }finally{reloading.current=false;}
    })();
  });
  useLiveCommands(req=>{
    if(props.role==="reference")return undefined;
    if(!["reader.goto","reader.jump","reader.focus"].includes(req.command))return undefined;
    const args=req.args,documentID=req.documentID??args.documentID,studySetID=req.studySetID??args.studySetID;
    const route=useAexusStore.getState().route;
    if(route.kind!=="document"&&route.kind!=="study" || documentID!==doc.id || studySetID&&studySetID!==study || !port.current?.offsetWidth)return undefined;
    if(liveJump.current)throw new Error("Another reader source jump is still applying");
    const nodeID=req.nodeID??args.nodeID??null;
    if(req.command==="reader.focus"&&!nodeID)throw new Error("A source focus requires its originating node");
    return (async()=>{
      cancelWheelZoom();liveJump.current=true;
      const deadline=performance.now()+4250;
      const check=()=>{if(!alive.current||req.signal?.aborted||performance.now()>=deadline)throw new Error("Reader source request expired");};
      try{
        const raw=args.pageIndex??args.page,requested=raw===undefined?undefined:Number(raw);
        if(raw!==undefined&&(!/^\d+$/.test(raw)||!Number.isSafeInteger(requested)))throw new Error("Expected a zero-based page index");
        const explicit=readJumpRect(args.rect??args.highlightRect,args.rectNormalized??args.normalized);
        const excerptID=args.excerptID??args.excerptId,sourceID=args.sourceDocumentID;
        let excerpt=excerptID?excerpts.find(e=>e.id===excerptID):undefined;
        if(excerptID&&!excerpt){
          const occurrence=doc.virtualPDF?.pages.find(p=>p.sourceExcerptIds?.includes(excerptID));
          const owner=sourceID??occurrence?.documentID??doc.id;
          excerpt=(await api.listExcerpts(occurrence||!study?null:study,owner)).find(e=>e.id===excerptID&&e.documentID===owner);
          if(!excerpt)throw new Error("Excerpt not found in the requested source context");
        }
        check();
        const destination=resolveSourcePage(doc,requested,sourceID,excerpt,page);
        if(draft&&destination!==page)throw new Error("Save or dismiss the active excerpt draft before leaving its page");
        const result=await dispatchLiveCommand({...req,command:"reader.page",args:{value:String(destination)}});
        if(!result.viewport)throw new Error("Source page did not render");check();
        const sheet=port.current?.querySelector<HTMLElement>('[data-reader-sheet="'+destination+'"]');
        const surface=sheet?.querySelector<HTMLElement>(".ar-reader-page");
        const mapped=doc.virtualPDF?.pages[destination];
        const sameSource=excerpt&&(excerpt.documentID===doc.id?destination===excerpt.pageIndex:
          mapped?.documentID===excerpt.documentID&&mapped.pageIndex===excerpt.pageIndex);
        const rects=sameSource&&excerpt?excerpt.rects:[];
        let rect=explicit??joinedSourceRects(rects);
        if(!explicit&&sameSource&&excerpt&&surface&&["epub","markdown"].includes(doc.format))rect=joinedSourceRects(projectQuotes(surface,[excerpt]).get(excerpt.id)??[])??rect;
        if(doc.format==="media" && explicit)throw new Error("Media source jumps use a time range");
        if(!rect&&(excerptID||nodeID)&&doc.format!=="media"){
          const box=surface?.getBoundingClientRect(),width=Number(surface?.dataset.paperWidth);
          const physicalHeight=box?.width&&width>0?box.height*width/box.width:0;
          const h=physicalHeight>0?Math.min(.2,48/physicalHeight):.08;
          rect={x:.12,y:(1-h)/2,width:.76,height:h,isNormalized:true};
        }
        const range=sameSource?excerpt?.mediaRange:null,nonce=performance.now();
        showSource(destination,rect?[rect]:[],nonce,excerptID,range,excerpt?.colorIndex,false);
        if(range && media.current){
          while(media.current.seeking || Math.abs(media.current.currentTime-range.startMs/1000)>.15){check();await readerFrame(req.signal,deadline);}
        }
        const pulse=await visibleSource(()=>port.current,destination,nonce,Boolean(rect),doc.format==="media",req.signal,deadline);
        const measured=await dispatchLiveCommand({...req,command:"reader.viewport",args:{}});check();
        const viewport=measured.viewport as {documentID?:string;pageIndex?:number}|undefined;
        if(viewport?.documentID!==doc.id||viewport.pageIndex!==destination)throw new Error("Source document changed before the jump was presented");
        return {documentID:doc.id,studySetID:study||null,pageIndex:destination,excerptID:excerptID??null,nodeID,pulse,viewport,
          ...(range?{mediaPositionMilliseconds:Math.round((media.current?.currentTime??0)*1000)}:{})};
      }finally{liveJump.current=false;}
    })();
  });
  const displayedRows=useRef(excerpts);useLayoutEffect(()=>{displayedRows.current=excerpts;},[excerpts]);
  useLiveCommands(req=>{
    if(props.role==="reference")return undefined;
    const aliases:Record<string,string>={"app.highlight":"create","reader.highlight":"create","highlight":"create","excerpt-create":"create",
      "app.recolor":"recolor","reader.excerpt-recolor":"recolor","excerpt-recolor":"recolor",
      "app.delete-highlight":"delete","reader.excerpt-delete":"delete","excerpt-delete":"delete"};
    const cmd=aliases[req.command];
    if(!cmd || !port.current?.offsetWidth || (req.documentID && req.documentID!==doc.id) || (req.studySetID && req.studySetID!==study))return undefined;
    const route=useAexusStore.getState().route;if(route.kind!=="document" && route.kind!=="study")return undefined;
    if(busyRef.current||!loaded)throw new Error("Reader is busy");
    if((cmd==="delete"||cmd==="recolor")&&excerptPendingRef.current)throw new Error("Finish or discard the current excerpt edit first");
    return (async()=>{
      const token=selectionOwner.capture(),ownsScope=()=>alive.current&&selectionOwner.isScopeCurrent(token);
      busyRef.current=true;setBusy(true);
      try{
        const check=()=>{if(req.signal?.aborted||!ownsScope())throw new Error("Reader command expired");};
        check();
        const args=req.args,idx=args.color===undefined?color:Number(args.color);
        if(!Number.isInteger(idx)||idx<0||idx>15)throw new Error("Invalid highlight color");
        let changed:Excerpt;
        if(cmd==="create"){
          const quote=args.text?.trim(),p=args.page===undefined?page:Number(args.page);
          if(!quote || !Number.isInteger(p) || p<0||p>=count)throw new Error("Invalid highlight text or page index");
          const viewport=await dispatchLiveCommand({...req,command:"reader.page",args:{value:String(p)}});
          if(!viewport.viewport)throw new Error("Reader has not reached the requested page");
          check();
          let rects:CodableRect[];
          if(args.rect){
            const coords=args.rect.split(",").map(Number),[x,y,width,height]=coords;
            if(coords.length!==4 || !coords.every(Number.isFinite)||width<=0||height<=0||x<0||y<0)throw new Error("Invalid excerpt bounds");
            rects=[{x,y,width,height,isNormalized:x+width<=1.00001&&y+height<=1.00001}];
          }else{
            const selector='[data-reader-sheet="'+p+'"] .ar-reader-page',deadline=performance.now()+3500;
            let surface=port.current?.querySelector<HTMLElement>(selector);
            while(surface?.dataset.textStatus==="loading"){
              check();if(performance.now()>=deadline)throw new Error("PDF text is still loading");
              await readerFrame(req.signal,deadline);surface=port.current?.querySelector<HTMLElement>(selector);
            }
            rects=surface?projectQuotes(surface,[{id:"requested",text:quote,rects:[]}]).get("requested")??[]:[];
            if(!rects.length)throw new Error("The quoted text was not located on the mounted page; supply exact region bounds");
          }
          if(args.autoAdd!==undefined&&!["true","false"].includes(args.autoAdd))throw new Error("Invalid autoAdd value");
          changed=await createFromDraft({page:p,text:quote,rects,kind:"text"},idx,{autoAdd:args.autoAdd===undefined?undefined:args.autoAdd==="true",signal:req.signal});
        }else{
          const saved=displayedRows.current.find(x=>x.id===args.excerptID);
          if(!saved)throw new Error("Excerpt not found in the mounted document");
          if(cmd==="delete"){
            if(props.beforeCreateExcerpt&&!await props.beforeCreateExcerpt())throw new Error("Pending map edit prevented deletion");
            check();await api.deleteExcerpt(saved.id);changed=saved;
            if(ownsScope()){
              const rows=await api.listExcerpts(study,doc.id);
              if(ownsScope()){
                setExcerpts(rows);
                if(!req.signal?.aborted&&selectionOwner.isCurrent(token)){clearExcerptSelection();}
              }
            }
          }else{
            if(props.beforeCreateExcerpt&&!await props.beforeCreateExcerpt())throw new Error("Pending map edit prevented color update");
            check();changed=await api.updateExcerpt({...saved,colorIndex:idx});
            if(ownsScope()){
              setExcerpts(xs=>xs.map(x=>x.id===changed.id?changed:x));
              if(!req.signal?.aborted&&selectionOwner.isCurrent(token)){setPick(changed);setActive(changed.id);}
            }
          }
          if(ownsScope())await props.onExcerptChanged?.();
        }
        const deadline=performance.now()+1200;
        for(;;){
          // The precise-ID write already succeeded; a departed reader cannot prove or undo its publication.
          if(!ownsScope())break;
          check();const found=displayedRows.current.find(x=>x.id===changed.id);
          if(cmd==="delete"?!found:found?.colorIndex===idx)break;
          if(performance.now()>deadline)throw new Error("Reader did not publish the excerpt change");
          await readerFrame(req.signal,deadline);
        }
        return {excerptID:changed.id,linkedNodeID:changed.linkedNodeID??null,documentID:doc.id,pageIndex:changed.pageIndex,deleted:cmd==="delete",colorIndex:changed.colorIndex};
      }finally{busyRef.current=false;if(alive.current)setBusy(false);}
    })();
  });
  function openNote(p:number,y:number,x:number,mode?:"embedded"|"margin",sourceExcerptID:string|null=null){
    openSavedNote({id:crypto.randomUUID(),documentID:doc.id,studySetID:study,pageIndex:p,anchorY:y,anchorX:x,minimumHeight:96,strokes:[],displayMode:mode??((settings["reader.extended-note-mode"]??settings["reader.extended_note_mode"])==="margin"?"margin":"embedded"),sourceExcerptID,
      blocks:[{id:crypto.randomUUID(),kind:"markdown",content:"",drawingStrokes:[],createdAt:Date.now()}],revision:0,updatedAt:Date.now()});
  }
  async function saveInk(a:PageAnnotation):Promise<boolean>{
    if(!loaded)return false;
    const isExisting = ink.some(existing => existing.id === a.id);
    if(!isExisting&&study&&settings["excerpt.bind-ink-to-card"]==="true"&&props.getFocusedTopicId)a={...a,linkedNodeID:props.getFocusedTopicId()};
    return inkHistory.save(a);
  }
  const erase=inkHistory.remove;
  const notePageWidth=paperWidth>0?paperWidth:612;
  const preferredNoteWidth=Number(settings["reader.extended-note-margin-width"]??settings["reader.extended_note_margin_width"])||0;
  const noteEditorWidth=note?.displayMode==="margin"?(preferredNoteWidth>0?preferredNoteWidth:Math.min(320,Math.max(180,notePageWidth*.45))):notePageWidth;
  async function saveExcerptPatch(patch:ExcerptEdit){
    const selected=selectionRef.current;if(!selected)return false;
    const token=selectionOwner.capture();let saved=false;
    await exclusive(async()=>{
      requireCurrentSelection(token);
      const original="id" in selected?selected:await createFromDraft(selected,color,{keepSelection:true,initialText:patch.text,selectionToken:token});
      if(props.beforeCreateExcerpt&&!await props.beforeCreateExcerpt())return;
      requireCurrentSelection(token);
      const updated=await api.updateExcerpt({...original,...patch});
      if(!alive.current||!selectionOwner.isScopeCurrent(token))return;
      setExcerpts(rows=>rows.map(row=>row.id===updated.id?updated:row));
      const current=selectionRef.current;
      if(selectionOwner.isCurrent(token)&&(current===selected||current&&"id" in current&&current.id===updated.id))setPick(updated);
      if(patch.clozeSpans?.length&&study)await api.syncStudyFlashcards(study);
      if(!alive.current||!selectionOwner.isScopeCurrent(token))return;
      await props.onExcerptChanged?.();saved=true;
    });return saved;
  }
  function removeExcerpt(selected:Excerpt){
    const token=selectionOwner.capture();
    void exclusive(async()=>{
      if(props.beforeCreateExcerpt&&!await props.beforeCreateExcerpt())return;
      requireCurrentSelection(token);
      await api.deleteExcerpt(selected.id);
      if(!alive.current||!selectionOwner.isScopeCurrent(token))return;
      setExcerpts(rows=>rows.filter(row=>row.id!==selected.id));
      if(pick?.id===selected.id&&selectionOwner.isCurrent(token))clearExcerptSelection();
      await props.onExcerptChanged?.();
    });
  }
  function guardExcerptPending():boolean {
    if(!excerptPendingRef.current)return true;
    toast(t("请先保存或关闭当前摘录评论/识别编辑","Save or close the current excerpt comment or OCR draft first"));
    return false;
  }
  function extendSelectedExcerpt(){
    if(!guardExcerptPending())return;
    const original=selectionRef.current;if(!original)return;
    if(doc.format!=="pdf"){setPageMargin(value=>value==="none"?"right":"none");return;}
    const token=selectionOwner.capture();
    void exclusive(async()=>{
      requireCurrentSelection(token);
      const selected="id" in original?original:await createFromDraft(original,color,{keepSelection:true,selectionToken:token});
      requireCurrentSelection(token);
      const existing=notes.find(note=>note.sourceExcerptID===selected.id);
      if(existing)openSavedNote(existing);
      else {
        const paper=port.current?.querySelector<HTMLElement>('[data-reader-sheet="'+selected.pageIndex+'"] .ar-reader-page'),box=paper?.getBoundingClientRect();
        const width=Number(paper?.dataset.paperWidth)||612,height=box&&box.width?width*box.height/box.width:792;
        const rect=selected.rects[0]?pageRect(selected.rects[0],width,height,paper?.dataset.displayToPage?.split(",").map(Number)):null;
        openNote(selected.pageIndex,Math.max(0,Math.min(.99,rect?rect.y+rect.height:.5)),rect?.x??0,undefined,selected.id);
      }
      clearExcerptSelection();
    });
  }
  function clearExcerptSelection() {
    selectionOwner.cancel();selectionRef.current=null;
    setDraft(null);setPick(null);setActive(undefined);setMoreExcerpt(false);setFullPalette(false);setClipStart(null);
    // A source jump owns storedFocus and its pulse independently of the current selection.
    clearReaderTextSelection(root.current);
  }
  async function recognizeSelectedExcerpt():Promise<string|null> {
    const selected=selectionRef.current;if(!selected)return null;
    let recognized:string|null=null;
    await exclusive(async()=>{
      const token=selectionOwner.begin();
      const owns=()=>alive.current&&selectionOwner.isCurrent(token)&&selectionRef.current===selected;
      try {
        if(doc.format!=="pdf"&&doc.format!=="image")throw new Error(t("仅 PDF 和图像区域支持文字识别","Text recognition is available for PDF and image regions"));
        const region=excerptRegion(selected,port.current);
        if(!region)throw new Error(t("请先选择可见的文字或图像区域","Select a visible text or image region first"));
        const {sourceId,sourcePage}=pdfPageSource(doc,excerptPage(selected));
        const result=await api.runOcrOnRegion(sourceId,sourcePage,region);
        if(!owns())return;
        if(!result.text.trim())throw new Error(t("所选区域没有识别出文字","No text was found in this region"));
        recognized=result.text;
      }catch(error){if(owns())throw error;}
    });
    return recognized;
  }
  async function applyRecognizedText(value:string):Promise<boolean> {
    const text=value.trim();if(!text)return false;
    if(pick?.clozeSpans?.some(span=>text.slice(span.location,span.location+span.length)!==span.answerText)) {
      report(t("识别文字与现有填空位置不同，请保留填空原文后再保存","The recognized text changes an existing cloze. Preserve its marked text before saving."));
      return false;
    }
    return saveExcerptPatch({text,ocrText:text});
  }
  function foldSelectedExcerpt() {
    if(!guardExcerptPending())return;
    const selected=selectionRef.current;if(!selected||doc.format!=="pdf")return;
    const token=selectionOwner.capture(),region=excerptRegion(selected,port.current);
    if(!region){report(t("选区尚无可折叠的页面坐标","The selection has no foldable page coordinates"));return;}
    const pageIndex=excerptPage(selected);
    void folds.save({
      id:crypto.randomUUID(),title:t("第 "+(pageIndex+1)+" 页 · 区域","Page "+(pageIndex+1)+" · Region"),
      bands:[{pageIndex,from:region.y,to:region.y+region.height}],collapsed:true,
    },undefined,()=>alive.current&&selectionOwner.isCurrent(token)).then(saved=>{
      if(saved&&alive.current&&selectionOwner.isCurrent(token)&&selectionRef.current===selected){clearExcerptSelection();setFocus(null);}
    }).catch(report);
  }
  function reorganizeSelectedExcerpt() {
    if(!guardExcerptPending())return;
    const selected=selectionRef.current;if(!selected||doc.format!=="pdf")return;
    const pageIndex=excerptPage(selected),id="id" in selected?selected.id:undefined;
    setVirtual({mode:"create",selection:{documentID:doc.id,firstPage:pageIndex,lastPage:pageIndex,
      kind:id?"selection":"pages",...(id?{excerptIDs:[id]}:{})}});
    clearExcerptSelection();
  }
  function insertExcerptContents() {
    if(!guardExcerptPending())return;
    const selected=selectionRef.current;if(!selected||doc.format!=="pdf")return;
    const origin=selectionOwner.capture(),pageIndex=excerptPage(selected);
    const title=excerptContent(selected).split(/\r?\n/u)[0]?.trim()||t("章节 · P.","Chapter · P.")+(pageIndex+1);
    void tocEditing.insert(title,pageIndex,true).then(saved=>{
      if(!saved||!selectionOwner.isScopeCurrent(origin))return;
      if(selectionOwner.isCurrent(origin)){
        requestNavigator(true,0);
        if(selectionRef.current===selected)clearExcerptSelection();
      }
      toast(t("已加入目录：","Added to contents: ")+title);
    });
  }
  async function ensureSelectedCard(preferFocused=false,selected=selectionRef.current,token=selectionOwner.capture()):Promise<{node:string;promoted:boolean;token:ReaderSelectionToken}> {
    requireCurrentSelection(token);
    if(!study)throw new Error(t("请先在学习集中打开这份文档","Open this document in a study set first"));
    if(!selected)throw new Error(t("请重新选择摘录","Select the excerpt again"));
    const focused=preferFocused?props.getFocusedTopicId?.():null;
    if(props.beforeCreateExcerpt&&!await props.beforeCreateExcerpt())throw new Error(t("请先完成脑图编辑","Finish the pending map edit first"));
    requireCurrentSelection(token);
    let node=focused??("linkedNodeID" in selected?selected.linkedNodeID:null);
    let promoted=false;
    if(!node){
      let saved="id" in selected?selected:await createFromDraft(selected,color,{autoAdd:true,keepSelection:true,selectionToken:token,focusCreated:false});
      if(!saved.linkedNodeID) {
        requireCurrentSelection(token);
        const target=props.getInsertionTarget?.();
        saved=await api.attachExcerptToMap(saved.id,saved.updatedAt,target?.sheetIndex??props.sheetIndex??0,target?.topicId??props.targetParentTopicId);
        if(alive.current&&selectionOwner.isScopeCurrent(token)){
          setExcerpts(rows=>rows.map(row=>row.id===saved.id?saved:row));
          if(selectionOwner.isCurrent(token))setPick(saved);
          if(props.onExcerptCreated)await props.onExcerptCreated(saved,saved.linkedNodeID);
          else if(!await studySession(study).load())throw new Error(studySession(study).snapshot().error||t("未能刷新学习集脑图","Could not refresh the study mind map"));
        }
      }
      node=saved.linkedNodeID;promoted=true;
    }
    requireCurrentSelection(token);
    if(!node)throw new Error(t("未能关联脑图卡片","Could not link a mind map card"));
    if(!await studySession(study).load())throw new Error(studySession(study).snapshot().error||t("脑图暂不可编辑","The mind map is not ready to edit"));
    requireCurrentSelection(token);
    return {node,promoted,token};
  }
  function mergeSelectedExcerpt() {
    if(!guardExcerptPending())return;
    const selected=selectionRef.current;if(!selected||!study)return;
    const token=selectionOwner.capture(),focused=props.getFocusedTopicId?.();
    void exclusive(async()=>{
      if(props.beforeCreateExcerpt&&!await props.beforeCreateExcerpt())throw new Error(t("请先完成脑图编辑","Finish the pending map edit first"));
      const session=studySession(study);
      if(!await session.load())throw new Error(session.snapshot().error||t("脑图暂不可编辑","The mind map is not ready to edit"));
      requireCurrentSelection(token);
      const saved="id" in selected?selected:await createFromDraft(selected,color,{autoAdd:false,keepSelection:true,selectionToken:token,focusCreated:false});
      const snapshot=session.snapshot();
      if(!snapshot.book||snapshot.dirty||snapshot.saving||snapshot.conflict)throw new Error(t("脑图仍有未完成的修改，请稍后重试","The map has pending changes. Try again after they are saved."));
      const target=excerptMergeTarget(snapshot.book,saved.linkedNodeID,focused,t);
      if(!target){
        if(saved.linkedNodeID)throw new Error(t("请先选择另一张要合并入的卡片","Select another target card before merging."));
        const {node}=await ensureSelectedCard(false,saved,token);
        if(alive.current&&selectionOwner.isCurrent(token)){await navigateSelectedTopic(node,token);if(selectionOwner.isCurrent(token))clearExcerptSelection();}
        return;
      }
      const owns=()=>{
        const current=selectionRef.current;
        return selectionOwner.isCurrent(token)&&(current===selected||!!current&&"id" in current&&current.id===saved.id);
      };
      const refresh=async()=>{
        if(!alive.current||!selectionOwner.isScopeCurrent(token))return;
        const rows=await api.listExcerpts(study,doc.id);
        if(!alive.current||!selectionOwner.isScopeCurrent(token))return;
        setExcerpts(rows);if(owns())setPick(rows.find(row=>row.id===saved.id)??null);
        if(props.onExcerptChanged)await props.onExcerptChanged();
        else if(!await session.load())throw new Error(session.snapshot().error||t("未能刷新学习集脑图","Could not refresh the study mind map"));
      };
      requireCurrentSelection(token);
      try {
        await api.mergeExcerptIntoTopic(saved.id,saved.updatedAt,target,snapshot.revision);
      } catch(reason) {
        if(!alive.current||!selectionOwner.isScopeCurrent(token))return;
        try { await refresh(); }
        catch(reloadFailure) { throw new Error(String(reason)+"\n"+t("刷新失败：","Refresh failed: ")+String(reloadFailure)); }
        throw reason;
      }
      await refresh();
      if(!alive.current||!selectionOwner.isScopeCurrent(token))return;
      const updated=session.snapshot();
      // Virtual mirrors may return linkedNodeID=null; the transaction's target and fresh workbook own the association.
      if(updated.revision<=snapshot.revision||!excerptCardExists(updated.book,target))
        throw new Error(t("合并已保存，但目标卡片尚未刷新，请重新载入","The merge was saved, but the target card has not refreshed. Reload the workspace."));
      if(!selectionOwner.isCurrent(token))return;
      await navigateSelectedTopic(target,token);
      if(owns())clearExcerptSelection();
      toast(t("已合并至卡片","Merged into card"));
    });
  }
  function titleFromSelectedExcerpt() {
    if(!guardExcerptPending())return;
    const text=excerptContent(selectionRef.current);
    void exclusive(async()=>{
      const {node,promoted,token}=await ensureSelectedCard(true);
      await setExcerptCardTitle(study,node,text,async()=>{
        requireCurrentSelection(token);
        const ready=await (props.beforeCreateExcerpt??studySession(study).flush)();
        requireCurrentSelection(token);return ready;
      },promoted,()=>alive.current&&selectionOwner.isCurrent(token));
      if(!alive.current||!selectionOwner.isScopeCurrent(token))return;
      await props.onExcerptChanged?.();
      if(!selectionOwner.isCurrent(token))return;
      clearExcerptSelection();await navigateSelectedTopic(node,selectionOwner.capture());
    });
  }
  function editSelectedCard() {
    if(!guardExcerptPending())return;
    void exclusive(async()=>{
      const {node,token}=await ensureSelectedCard();requireCurrentSelection(token);
      clearExcerptSelection();
      await navigateSelectedTopic(node,selectionOwner.capture(),true);
    });
  }
  function lookupSelectedExcerpt(anchor: DOMRect | null) {
    if(!guardExcerptPending())return;
    const selected=selectionRef.current,token=selectionOwner.capture();
    void exclusive(async()=>{
      const term=excerptContent(selected);
      const ownsSelection=()=>alive.current&&selectionOwner.isCurrent(token)&&selectionRef.current===selected;
      if(useAexusStore.getState().platform==="macos"){
        await api.presentReaderDefinition(term);
        if(ownsSelection())clearExcerptSelection();
      }else{
        const result=await excerptDefinition(term);
        if(!ownsSelection())return;
        const x=anchor ? anchor.left+(anchor.width-312)/2 : window.innerWidth/2-156;
        const below=anchor ? anchor.bottom+8 : window.innerHeight/2;
        const top=below+200<=window.innerHeight-16 ? below : (anchor?.top ?? below)-208;
        setDefinition({...result,position:{left:Math.max(16,Math.min(window.innerWidth-328,x)),top:Math.max(16,top)}});
        clearExcerptSelection();
      }
    });
  }
  function researchSelectedExcerpt(search=false) {
    if(!guardExcerptPending())return;
    const selected=selectionRef.current,query=excerptContent(selected).trim();if(!query)return;
    const token=selectionOwner.capture();
    void exclusive(async()=>{
      await dispatchLiveCommand({id:crypto.randomUUID(),command:search?"app.search":"reader.research",
        documentID:doc.id,...(study?{studySetID:study}:{}),args:{query}});
      if(alive.current&&selectionOwner.isCurrent(token)&&selectionRef.current===selected)clearExcerptSelection();
    });
  }
  const dirtyBookmarkPageRef=useRef<number|null>(null);
  const handleDirtyBookmarkPage=useCallback((p:number|null)=>{dirtyBookmarkPageRef.current=p;},[]);
  const bookmarkAt=(index=page)=>{
    const apply=()=>change(d=>({...d,bookmarks:d.bookmarks.includes(index)?d.bookmarks.filter(p=>p!==index):[...d.bookmarks,index].sort((a,b)=>a-b)}));
    if(doc.bookmarks.includes(index) && dirtyBookmarkPageRef.current===index){
      void confirmMarginAction(
        t("放弃未保存的书签备注","Discard unsaved bookmark note"),
        t("该书签备注有未保存的草稿，移除书签将会放弃修改。确定继续？","This bookmark note has unsaved changes. Removing the bookmark will discard them. Continue?"),
        t("放弃并移除","Discard & remove")
      ).then(async ok=>{if(ok&&alive.current){const removed=await apply();if(removed&&alive.current){dirtyBookmarkPageRef.current=null;setNavDirty(false);}}});
      return;
    }
    void apply();
  };
  const bookmark=()=>bookmarkAt(page);
  const locateInk=(annotation:PageAnnotation)=>{go(annotation.pageIndex);showSource(annotation.pageIndex,[annotation.rect],performance.now(),undefined,undefined,annotation.colorIndex,true,annotation.id);};
  const organizePage=(index:number)=>setVirtual({mode:doc.virtualPDF?"edit":"create",selection:{documentID:doc.id,firstPage:index,lastPage:index,kind:"pages"}});
  function pickExisting(ex:Excerpt){
    if(excerptPendingRef.current && pick?.id !== ex.id){
      toast(t("请先保存或关闭当前摘录编辑","Save or discard the current excerpt edit first"));
      return;
    }
    // The user already hit a visible highlight. Only navigation should scroll and pulse its source.
    selectionOwner.cancel();setActive(ex.id);setPick(ex);setDraft(null);
  }
  function select(ex:Excerpt){
    if(excerptPendingRef.current && pick?.id !== ex.id){
      toast(t("请先保存或关闭当前摘录编辑","Save or discard the current excerpt edit first"));
      return;
    }
    go(ex.pageIndex);showSource(ex.pageIndex,ex.rects,performance.now(),ex.id,ex.mediaRange,ex.colorIndex);setPick(ex);setDraft(null);
  }
  async function confirmMarginAction(title:string,message:string,okLabel:string){
    if(isTauri())return confirmDialog(message,{title,kind:"warning",okLabel,cancelLabel:t("取消","Cancel")});
    return window.confirm(message);
  }
  function deleteMarginNote(target:PdfExtendedNote){
    void confirmMarginAction(t("删除页边笔记","Delete margin note"),
      t("确定永久删除这条页边笔记吗？删除后无法撤销。","Permanently delete this margin note? This cannot be undone."),
      t("删除","Delete")).then(ok=>{
      if(!ok||!alive.current)return;
      void exclusive(async()=>{
        await api.deleteExtendedNote(target.id,target.revision);
        if(alive.current){setNotes(ns=>ns.filter(x=>x.id!==target.id));if(note?.id===target.id)setNote(null);}
      });
    });
  }
  function closeMarginNote(){
    if(!note)return;
    if(!editedNote){setNote(null);return;}
    void confirmMarginAction(t("放弃未保存的页边笔记","Discard unsaved margin note"),
      t("当前页边笔记有未保存的编辑，关闭将会丢失。确定放弃吗？","This margin note has unsaved changes that will be lost. Discard changes?"),
      t("放弃","Discard")).then(ok=>{if(ok&&alive.current)setNote(null);});
  }
  const navStateRef=useRef({nav,navTab,navDirty});
  navStateRef.current={nav,navTab,navDirty};
  const requestNavigator=useCallback((nextOpen:boolean|((prev:boolean)=>boolean),nextTab?:number)=>{
    const cur=navStateRef.current;
    const resolvedOpen=typeof nextOpen==="function"?nextOpen(cur.nav):nextOpen;
    const switchingTab=nextTab!==undefined && nextTab!==cur.navTab;
    const closing=cur.nav && !resolvedOpen;
    const apply=()=>{
      setMenu(null);
      if(closing || switchingTab)setNavDirty(false);
      if(nextTab!==undefined)setNavTab(nextTab);
      setNav(resolvedOpen);
    };
    if(cur.navDirty && (closing || switchingTab)){
      void confirmMarginAction(
        t("放弃未保存的编辑","Discard unsaved edits"),
        t("当前导航面板有未保存的目录或书签备注草稿，继续将会放弃修改。确定继续？","You have an unsaved TOC or bookmark note draft in the navigator. Continuing will discard it. Continue?"),
        t("放弃","Discard")
      ).then(ok=>{if(ok&&alive.current)apply();});
      return;
    }
    apply();
  },[t]);
  function openLinkedCard(ex:Excerpt) {
    if(ex.linkedNodeID)void props.onNavigateTopic?.(ex.linkedNodeID,false);
  }
  const popup=(m:Menu)=>setMenu(old=>old===m?null:m);
  const renderPage=(p:number)=>{
    return <ReaderSheet key={p} doc={doc} index={p} previewedFolds={folds.previewed} selectionOwner={selectionOwner} epubSpread={doc.format==="epub"&&mode==="spread"} textMargin={textMargin} pageMargin={pageMargin} contentGeneration={reload} rowsGeneration={rowsGeneration} study={study} tool={spacePan?"hand":toolMode} color={color} penWidth={penWidth}
      layerId={activeLayerID} referenceLayerId={referenceLayerID} bindsTextboxes={activeInkLayers?.bindsTextboxes ?? false} annotations={inkByPage.get(p) ?? emptyPage} excerpts={excerptsByPage.get(p) ?? emptyPage} draft={draft?.page===p?draft:null}
      notes={notesByPage.get(p) ?? emptyPage} onEditNote={editNote}
      onDeleteNote={deleteMarginNote}
      onDeleteExcerpt={removeExcerpt}
      onOpenCard={openLinkedCard}
      onRatio={(_,w)=>{if(p===page)setPaperWidth(w);}} activeExcerpt={active} onPick={pickExisting} onDraft={(d,token)=>{if(!loaded||!selectionOwner.isCurrent(token))return false;if(excerptPendingRef.current){toast(t("请先保存或关闭当前摘录编辑","Save or discard the current excerpt edit first"));return false;}setPick(null);setDraft(d);if(settings["excerpt.continuous"]==="true"&&["rectImage","lassoImage","ocrText"].includes(d.kind))void commitDraft(d,color,token);return true;}} onTextbox={value=>{if(canOpenEditor())setTextbox(value);}} onInk={saveInk} onErase={erase}
      onNote={openNote} onError={report} imageUrl={doc.format==="image"?source:undefined}
      focus={focus?.page===p?focus:undefined} activePage={p===page} continuous={continuous}
      onExpand={id=>folds.preview(id,false)}>
      {(doc.format==="markdown"||doc.format==="epub") && <ReaderArticle documentId={doc.id} smartCrop={doc.format==="epub"&&doc.smartCropEnabled} source={doc.format==="markdown"?source:epub?.chapters[p]?.html||epub?.chapters[p]?.plainText||""}
        markdown={doc.format==="markdown"} plainText={doc.format==="markdown"&&/\.txt$/i.test(doc.filePath)} fontSize={textSize*zoom} lineHeight={leading}
        family={family} margin={margin} paragraphSpacing={paragraphSpacing} justified={justified} chapters={epub?.chapters} index={p} onNavigate={(to,id)=>{
          if(to===p && id && doc.format==="markdown"){jumpToHeading(id);return;}
          if(to===p && id){port.current?.querySelector('[data-reader-sheet="'+p+'"] #'+CSS.escape("reader-anchor-"+id))?.scrollIntoView({block:"nearest"});return;}
          anchor.current=id;go(to);
        }}/>}
    </ReaderSheet>;
  };
  const mime=doc.mediaInfo?.mimeType??"";
  const audioOnly=doc.mediaInfo?.hasVideo===false || mime.startsWith("audio/") || /\.(mp3|wav|flac|aac|m4a|oga|opus|aiff?)$/i.test(doc.filePath);
  const MediaTag=audioOnly?"audio":"video";
  const paperPages=mode==="spread"&&doc.format==="pdf"?[Math.floor(page/2)*2,Math.floor(page/2)*2+1].filter(n=>n<count):[page];
  useEffect(()=>{
    const openJump=(event:Event)=>{if(props.role==="reference")return;const id=(event as CustomEvent<{documentID?:string}>).detail?.documentID;
      if((!id||id===doc.id)&&!props.immersive && doc.format!=="media" && root.current?.offsetWidth)setMenu("jump");};
    window.addEventListener("aexus-reader-jump",openJump);return()=>window.removeEventListener("aexus-reader-jump",openJump);
  },[doc.id,doc.format,props.immersive]);
  const findActions=useRef({open:()=>{},close:()=>{}});
  findActions.current={
    open:()=>{
      if(doc.format==="media"||props.role==="reference")return;
      if(!(document.activeElement as Element|null)?.closest(".ar-find-bar"))findOpener.current=document.activeElement as HTMLElement|null;
      setMenu(null);setFindOpen(true);
      const field=root.current?.querySelector<HTMLInputElement>(".ar-find-bar input");field?.focus();field?.select();
    },
    close:()=>{setFindOpen(false);requestAnimationFrame(()=>{if(alive.current)(findOpener.current?.isConnected?findOpener.current:port.current)?.focus();});},
  };
  useEffect(()=>{
    if(props.role==="reference"||doc.format==="media")return;
    const key=(event:KeyboardEvent)=>{
      if(event.defaultPrevented||event.isComposing||event.keyCode===229||event.altKey||event.shiftKey||!hasPrimaryModifier(event,useAexusStore.getState().platform)||event.key.toLowerCase()!=="f")return;
      const target=event.target as Element|null;
      if(!root.current?.offsetWidth||!port.current?.offsetWidth||target?.closest('dialog[open],[role="dialog"],[aria-modal="true"],[role="menu"]'))return;
      if(hasInputFocus(target)&&!target?.closest(".ar-find-bar"))return;
      if(useAexusStore.getState().route.kind!=="document"&&target&&!root.current.contains(target))return;
      event.preventDefault();findActions.current.open();
    };
    const open=(event:Event)=>{const id=(event as CustomEvent<{documentID?:string}>).detail?.documentID;if((!id||id===doc.id)&&port.current?.offsetWidth)findActions.current.open();};
    window.addEventListener("keydown",key);window.addEventListener("aexus-reader-find",open);
    return()=>{window.removeEventListener("keydown",key);window.removeEventListener("aexus-reader-find",open);};
  },[doc.id,doc.format,props.role]);
  useEffect(()=>{
    const receive=(event:Event)=>{
      const detail=(event as CustomEvent<{documentID:string;isPresented?:boolean}>).detail;
      if(props.role==="reference"||props.immersive||detail?.documentID!==doc.id||!root.current?.isConnected||!port.current?.offsetWidth)return;
      requestNavigator(value=>typeof detail.isPresented==="boolean"?detail.isPresented:!value);
    };
    window.addEventListener("aexus-reader-navigator",receive);
    return()=>window.removeEventListener("aexus-reader-navigator",receive);
  },[doc.id,props.role,props.immersive,requestNavigator]);
  const excerptKeyHandler=useRef<(event:KeyboardEvent)=>void>(()=>{});
  excerptKeyHandler.current=event=>{
    if(props.role==="reference"||!port.current?.offsetWidth||busyRef.current||virtual||excerptPending||event.repeat||
      event.defaultPrevented||event.isComposing||event.keyCode===229||event.altKey||hasInputFocus(event.target))return;
    const route=useAexusStore.getState().route;
    if(route.kind==="study"&&event.target instanceof Element&&!root.current?.contains(event.target))return;
    const mod=hasPrimaryModifier(event,useAexusStore.getState().platform);
    if(!mod)return;
    const key=event.key.toLowerCase(),selected=selectionRef.current;
    if(!event.shiftKey&&key==="e"&&selected){
      event.preventDefault();event.stopPropagation();
      if(draft)void exclusive(async()=>{
        const token=selectionOwner.capture(),saved=await createFromDraft(draft,color,{autoAdd:true,selectionToken:token,focusCreated:false});
        if(saved.linkedNodeID)await navigateSelectedTopic(saved.linkedNodeID,token);
      });else addSelectedExcerpt();
    }else if(event.shiftKey&&key==="o"&&["pdf","image"].includes(doc.format)){
      if(!selected?.rects.length&&!props.onToolChange)return;
      event.preventDefault();event.stopPropagation();
      if(selected?.rects.length)excerptActions.current?.recognize();else props.onToolChange?.("ocrBox");
    }else if(event.shiftKey&&key==="c"&&selected&&(directDocument||excerptContent(selected).trim())){
      event.preventDefault();event.stopPropagation();
      if(!directDocument) excerptActions.current?.cloze();
      else if("id" in selected) void saveExcerptPatch({colorIndex:color});
      else void commitDraft(selected,color,selectionOwner.capture());
    }
  };
  useEffect(()=>{
    const key=(event:KeyboardEvent)=>excerptKeyHandler.current(event);
    window.addEventListener("keydown",key,true);
    return()=>window.removeEventListener("keydown",key,true);
  },[]);
  const keyDown=(e:React.KeyboardEvent)=>{
    if(e.nativeEvent.isComposing || e.nativeEvent.keyCode===229 || e.altKey||e.defaultPrevented)return;
    if(surface.expanded){
      if(e.key==="Escape"&&!e.ctrlKey&&!e.metaKey&&!e.shiftKey&&!virtual&&!hasInputFocus(e.target)
        &&!(e.target as Element).closest('[role="menu"],[role="dialog"],dialog')){
        e.preventDefault();e.stopPropagation();surface.collapse();
      }
      return;
    }
    if((e.ctrlKey||e.metaKey)&&hasInputFocus(e.target))return;
    const platform = useAexusStore.getState().platform;
    const mod = hasPrimaryModifier(e, platform);
    if(mod && !e.shiftKey && ["[","]"].includes(e.key)){
      e.preventDefault();if(e.key==="["?readerControls.canGoBack:readerControls.canGoForward)void readerControls.run("history",e.key==="["?"back":"forward").catch(report);return;
    }
    if(mod && !e.shiftKey && e.key.toLowerCase()==="g" && !props.immersive && doc.format!=="media"){
      const target=e.target as Element;
      if(target.closest(".ar-jump")){e.preventDefault();return;}
      if(e.repeat||target.closest('input,textarea,select,[contenteditable="true"],[role="menu"],[role="dialog"]'))return;
      e.preventDefault();setMenu("jump");return;
    }
    if(mod) {
      const redo=e.key.toLowerCase()==="z"&&e.shiftKey || platform!=="macos"&&!e.shiftKey&&e.key.toLowerCase()==="y";
      if(redo || (!e.shiftKey && e.key.toLowerCase()==="z")) {e.preventDefault();if(redo?inkHistory.canRedo:inkHistory.canUndo)void (redo?inkHistory.redo():inkHistory.undo());return;}
    }
    if(e.ctrlKey||e.metaKey)return;
    if(e.key==="Escape"){
      if(e.repeat||e.shiftKey)return;
      const host=e.currentTarget,target=e.target,focused=document.activeElement;
      if(!(target instanceof Element)||!(focused instanceof Element)||target.closest(".ar-reader")!==host||focused.closest(".ar-reader")!==host)return;
      const responders=[target,focused];
      const inOwnSettings=menu==="display"&&responders.every(el=>Boolean(el.closest("div.ar-reader-settings")));
      const inOwnPen=menu==="pen"&&responders.every(el=>Boolean(el.closest("[data-reader-pen-box]")));
      const textEditable='input:not([type=checkbox]):not([type=radio]):not([type=range]):not([type=number]):not([type=button]),textarea,[contenteditable]:not([contenteditable="false"]),[role="textbox"]';
      const anyEditable='input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"]';
      if(inOwnSettings||inOwnPen){
        if(responders.some(element=>element.closest(textEditable)))return;
      }else if(responders.some(element=>element.closest(anyEditable)))return;
      const surfaces=responders.map(element=>element.closest('dialog[open],[role="dialog"],[role="menu"],[role="listbox"]'));
      const ownsMenu=(surface:Element)=>menu==="display"&&surface.matches("div.ar-reader-settings")||
        menu==="pen"&&surface.matches("[data-reader-pen-box]")||menu==="jump"&&surface.matches(".ar-jump");
      if(surfaces.some(surface=>surface&&!surface.matches(".ar-excerpt-hud")&&!ownsMenu(surface)))return;
      if(menu&&!surfaces.some(surface=>surface?.matches(".ar-excerpt-hud"))){e.preventDefault();e.stopPropagation();setMenu(null);return;}
      if(moreExcerpt||fullPalette){e.preventDefault();e.stopPropagation();setMoreExcerpt(false);setFullPalette(false);return;}
      if(note){e.preventDefault();e.stopPropagation();closeMarginNote();return;}
      // Editors and nested dialogs retain their own dismissal and draft lifecycle.
      if(excerptPending||textbox||virtual||fold?.scope===foldScope)return;
      // A plain Escape belongs to the workspace's immersive exit command.
      if(props.immersive&&!busyRef.current&&!pick&&!draft&&clipStart===null&&!window.getSelection()?.toString())return;
      e.preventDefault();e.stopPropagation();foldRequest.current++;
      if(busyRef.current)selectionOwner.cancel();else clearExcerptSelection();
      return;
    }
    if((e.target as Element).closest("input,textarea,button,select,video,audio,[contenteditable=true],[role=dialog],[role=menu]"))return;
    if(doc.format==="media")return;
    if(doc.format==="markdown"||doc.format==="epub"){
      const selected=Boolean(window.getSelection()?.toString());
      if(mode==="continuous" && !e.shiftKey && !selected && (e.key==="ArrowDown"||e.key==="ArrowUp")){
        e.preventDefault();port.current?.scrollBy({top:e.key==="ArrowDown"?56:-56,behavior:"instant"});return;
      }
      const forward=!e.shiftKey && (e.key==="PageDown" || !selected&&(e.key===" " || mode!=="continuous"&&e.key==="ArrowRight"));
      const backward=!e.shiftKey && e.key==="PageUp" || !selected&&(e.key===" "&&e.shiftKey || mode!=="continuous"&&e.key==="ArrowLeft"&&!e.shiftKey);
      if(forward||backward){e.preventDefault();turnText(forward);}
      return;
    }
    const step=mode==="spread"||continuousSpread?2:1;
    if(doc.format==="pdf" && e.target===port.current && !e.shiftKey){
      if(e.key===" "){e.preventDefault();if(!e.repeat)setSpacePan(true);return;}
      if(e.key==="Home"||e.key==="End"){e.preventDefault();go(e.key==="Home"?0:count-1);return;}
      if(e.key==="ArrowDown"||e.key==="ArrowUp"){e.preventDefault();go(page+(e.key==="ArrowDown"?step:-step));return;}
    }
    if(e.key==="ArrowRight" || e.key==="PageDown"){e.preventDefault();go(page+step);}
    if(e.key==="ArrowLeft" || e.key==="PageUp"){e.preventDefault();go(page-step);}
  };
  const updateInkLayers = (mutateLayers: (prev: typeof activeInkLayers | null | undefined) => typeof activeInkLayers) => {
    if (study && currentStudy) {
      void updateStudy(study, latest => ({
        inkLayersByDocument: {
          ...(latest.inkLayersByDocument ?? {}),
          [doc.id]: mutateLayers(latest.inkLayersByDocument?.[doc.id]),
        },
      })).then(saved => { if (!adoptCommittedStudy(saved, db)) return useAexusStore.getState().refreshLibrary(); }).catch(report);
      return;
    }
    void change(d => ({ ...d, inkLayers: mutateLayers(d.inkLayers) }));
  };
  const layerControls=<>
    <label>{t("活动图层","Active layer")}<select value={activeLayerID} onChange={e=>{
      const nextActive=e.target.value;
      updateInkLayers(prev=>({customLayers:[],bindsTextboxes:false,...prev,activeID:nextActive,referenceID:prev?.referenceID===nextActive?null:prev?.referenceID??null}));
    }}><option value="default">{t("默认手写层","Default layer")}</option>{(activeInkLayers?.customLayers??[]).map(l=><option key={l.id} value={l.id}>{l.name}</option>)}</select></label>
    <label>{t("参考图层（35%）","Reference layer (35%)")}<select value={referenceLayerID??""} onChange={e=>{
      const nextRef=e.target.value||null;
      updateInkLayers(prev=>({customLayers:[],bindsTextboxes:false,activeID:"default",...prev,referenceID:nextRef===activeLayerID?null:nextRef}));
    }}><option value="">{t("无","None")}</option>{[{id:"default",name:t("默认手写层","Default layer")},...(activeInkLayers?.customLayers??[])].filter(l=>l.id!==activeLayerID).map(l=><option key={l.id} value={l.id}>{l.name}</option>)}</select></label>
    <label className="ar-setting-check"><input type="checkbox" checked={Boolean(activeInkLayers?.bindsTextboxes)} onChange={e=>{
      const bindsTextboxes=e.target.checked;
      updateInkLayers(prev=>({customLayers:[],activeID:"default",...prev,bindsTextboxes}));
    }}/><span>{t("文本框绑定当前图层","Bind textboxes to active layer")}</span></label>
    <form onSubmit={e=>{e.preventDefault();const f=e.currentTarget,name=String(new FormData(f).get("layer")??"").trim();if(!name)return;
      const id=crypto.randomUUID();updateInkLayers(prev=>({bindsTextboxes:false,...prev,activeID:id,referenceID:prev?.referenceID===id?null:prev?.referenceID??null,customLayers:[...(prev?.customLayers??[]),{id,name,visible:true}]}));f.reset();
    }}><input aria-label={t("新图层名称","New layer name")} name="layer" placeholder={t("新图层","New layer")} maxLength={120} required/><button title={t("添加图层","Add layer")}><Plus size={13}/></button></form>
  </>;
  const editedNote=note && ((note.revision===0 && Boolean(note.strokes?.length||note.blocks.some(b=>b.content.trim()||b.imagePath||b.drawingStrokes?.length))) ||
    (note!==persistedNote.current && JSON.stringify(note)!==JSON.stringify(persistedNote.current)));
  const editedTextbox=textbox&&(textbox.textContent??"")!==(ink.find(a=>a.id===textbox.id)?.textContent??"");
  function canOpenEditor(){
    if(!editedNote&&!editedTextbox)return true;
    toast(t("请先保存或关闭当前批注","Save or close the current annotation first"));
    return false;
  }
  function editNote(value:PaperNote){if(openSavedNote(value))go(value.pageIndex);}
  const directDocument=useAexusStore(s=>s.route.kind==="document" && s.route.documentId===doc.id) && props.role!=="reference";
  const progressRail=(props.immersive || ((settings["reader.shows-progress"]??settings["reader.shows_progress"])!=="false" || menu==="jump")) && doc.format!=="media" && count>0 &&
      <ReaderProgressRail immersive={props.immersive} doc={doc} epub={epub} toc={toc} page={page} count={count} display={mode} continuousSpread={continuousSpread} port={port} controls={readerControls}
        open={menu==="jump"} setOpen={yes=>setMenu(yes?"jump":null)} onError={report}/>;
  const toolbarActions: DirectReaderActions = {
    navigatorOpen:nav,navigatorTab:navTab,penOpen:menu==="pen",displayOpen:menu==="display",findOpen,
    canUndoInk:inkHistory.canUndo,canRedoInk:inkHistory.canRedo,undoInk:()=>void inkHistory.undo(),redoInk:()=>void inkHistory.redo(),
    resetRecall:()=>window.dispatchEvent(new CustomEvent("aexus-reader-recall-reset",{detail:{documentID:doc.id}})),setPenOpen:open=>setMenu(open?"pen":null),
    toggleNavigator:()=>requestNavigator(value=>!value),
    selectNavigatorTab:index=>requestNavigator(true,index),
    togglePen:()=>popup("pen"),toggleDisplay:()=>popup("display"),openPageJump:()=>popup("jump"),openFind:()=>findActions.current.open(),
  };
  const unsavedReaderEdit=Boolean(editedNote||excerptPending||navDirty||busy||inkHistory.pending||fold?.scope===foldScope||editedTextbox||clipStart!==null);
  const pendingOutsideVirtual=unsavedReaderEdit||!!draft;
  const surface=useReaderOrganizerSurface({host:organizer,root,port,navTab,setTab:setNavTab,showNavigator:()=>setNav(true),
    prepare:()=>{
      if(pendingOutsideVirtual||busyRef.current||note||textbox||virtual||liveJump.current||reloading.current||
        root.current?.querySelector(".ar-reader-nav .ar-toc-title-form,.ar-reader-nav .ar-bookmark-note")||
        root.current?.closest(".study-stage")?.querySelector('.study-reference [data-reader-pending-edit="true"]')){
        toast(t("请先完成当前编辑","Finish the current reader edit first"));return false;
      }
      setMenu(null);setFindOpen(false);clearExcerptSelection();flush();return true;
    }});
  const finder=nav && <ReaderNavigator onDirtyChange={setNavDirty} onDirtyBookmarkPage={handleDirtyBookmarkPage} onExpandOrganizer={props.immersive?undefined:surface.expand} removeExcerpt={removeExcerpt} openCard={openLinkedCard} doc={doc} standalone={directDocument} tab={navTab} setTab={setNavTab} toc={toc} tocBusy={busy} tocScope={tocScope} tocEditing={tocEditing} tocChapters={tocChapters} tocImport={props.onImportTOC&&study?tocImport:undefined} onOpenTocDialog={props.onRequestTocImportDialog} foldControls={foldControls} page={page}
        excerpts={excerpts} ink={visibleInk} inkLayers={activeInkLayers} notes={notes} go={go} pick={select} toggleBookmark={bookmarkAt} locateInk={locateInk} reorganize={organizePage} layers={layerControls}
        editNote={editNote} addFold={()=>openFoldEditor()}
        removeFold={removeFold}/>;
  return <EpubThumbnailSource value={epub}><section ref={root} data-organizer-expanded={surface.expanded} data-reader-format={doc.format} data-reader-role={props.role??"primary"} data-document-id={doc.id} data-reader-document-id={doc.id} data-reader-unsaved={unsavedReaderEdit||virtualDirty} data-reader-pending-edit={pendingOutsideVirtual||virtualDirty} data-reader-nonvirtual-pending={pendingOutsideVirtual}
    data-undo-title={inkHistory.canUndo?t("撤销批注","Undo annotation"):""} data-redo-title={inkHistory.canRedo?t("重做批注","Redo annotation"):""}
    data-text-margin={textMargin} data-page-margin={pageMargin} data-immersive={props.immersive} data-immersive-writing={props.immersive && settings["excerpt.recall-mask"]!=="true" && (menu==="pen" || ["pen","highlighter","eraser","shapeRect","shapeArrow"].includes(toolMode))} data-committed-page-index={page} data-navigator-enabled={nav} data-navigator-tab={["toc","bookmarks","excerpts","annotations","folds","thumbnails"][navTab]}
    data-reader-load-error={reloadError.current?.generation===reload?String(reloadError.current.reason):undefined}
    data-reader-load-error-generation={reloadError.current?.generation===reload?reload:undefined}
    data-content-generation={contentGeneration} data-rows-generation={rowsGeneration} data-reader-excerpt-count={excerpts.length}
    data-reader-annotation-count={ink.length} data-reader-note-count={notes.length} className={"ar-reader"+(props.role==="reference"?" ar-reader-reference":"")} tabIndex={0} onKeyDown={keyDown} aria-label={t("文档阅读器","Document reader")}>
    {!props.immersive && (!props.directToolbar||props.headerCenter) && <header className={"ar-reader-header"+(props.headerToolbar?" ar-study-header":"")}>
      {props.headerToolbar ? props.headerToolbar(toolbarActions) : <>
        {!props.directToolbar && <><button type="button" title={t("文档导航","Document navigator")} aria-expanded={nav} onClick={()=>requestNavigator(value=>!value)}><List size={16}/></button>
        <button className="ar-menu-trigger" title={t("阅读显示","Reader display")} aria-expanded={menu==="display"} onClick={()=>popup("display")}><BookOpen size={15}/></button></>}
        <div className="ar-reader-tabs">{props.headerCenter??<span title={doc.title}><FileText size={13}/>{doc.title}</span>}</div>
        {props.headerRightExtra}
      </>}
    </header>}
    {!props.immersive && !surface.expanded && props.directToolbar?.(toolbarActions)}
    {props.immersive && props.immersiveToolbar?.(toolbarActions)}
    {findOpen&&<ReaderFindBar doc={doc} epub={epub} source={source} generation={reload} port={port} onLocate={value=>go(value)} onClose={()=>findActions.current.close()}/>}
    {menu==="display" && <div className="ar-reader-pop ar-reader-settings" role="dialog" aria-label={t("阅读设置","Reader settings")}>
      <div className="ar-pop-head"><strong>{t("阅读显示","Reader display")}</strong><button onClick={()=>setMenu(null)} title={t("关闭","Close")}><X size={14}/></button></div>
      {props.directMoreItems?.(()=>setMenu(null))}
        {(doc.format==="pdf" || doc.format==="epub" || doc.format==="markdown") && <label>{t("翻页方式","Page layout")}<select value={mode} onChange={e=>{
          const next=e.target.value as Display;void persistReaderDisplay(next).then(()=>setMenu(null)).catch(report);
        }}>
          <option value="single">{t("单页","Single page")}</option>{doc.format!=="markdown"&&<option value="spread">{t("对开","Facing pages")}</option>}<option value="continuous">{t("连续","Continuous")}</option>
        </select></label>}
        {doc.format!=="media" && <div className="ar-setting-row">{t("缩放","Zoom")}<span/><button type="button" title={t("缩小","Zoom out")} disabled={menuZoom<=READER_ZOOM_LIMITS.minimum} onClick={()=>void readerControls.run("zoom",String(clampReaderZoom(Number((menuZoom-.15).toFixed(2))))).catch(report)}><Minus size={13}/></button>
          <button type="button" title={t("恢复文档缩放为 100%","Reset zoom to 100%")} onClick={()=>void readerControls.run("zoom","1").catch(report)}>{Math.round(menuZoom*100)}%</button><button type="button" disabled={menuZoom>=READER_ZOOM_LIMITS.maximum} title={t("放大","Zoom in")} onClick={()=>void readerControls.run("zoom",String(clampReaderZoom(Number((menuZoom+.15).toFixed(2))))).catch(report)}><Plus size={13}/></button></div>}
        {(doc.format==="epub"||doc.format==="markdown") && <><label>{t("字号","Type size")}<input type="number" min="10" max="40" value={textSize} onChange={e=>void setSetting("reader.epub-font-size",String(Math.min(40,Math.max(10,Number(e.target.value)))))} /></label>
          <label>{t("行距","Line height")}<input type="number" min="1" max="2.4" step=".1" value={leading} onChange={e=>void setSetting("reader.epub-line-spacing",String(Math.min(2.4,Math.max(1,Number(e.target.value)))))} /></label></>}
        {doc.format==="pdf" && <button aria-pressed={doc.smartCropEnabled} onClick={()=>void change(d=>({...d,smartCropEnabled:!d.smartCropEnabled}))}>{t("智能裁边","Smart crop")}</button>}
        {doc.format==="pdf" && <button onClick={()=>{setMenu(null);setVirtual({mode:"create"});}}>{t("组合虚拟 PDF","Assemble virtual PDF")}</button>}
        {doc.format==="pdf" && <button onClick={()=>{setMenu(null);setVirtual({mode:"append"});}}>{t("追加书页","Append pages")}</button>}
        {doc.virtualPDF && <button onClick={()=>{setMenu(null);setVirtual({mode:"edit"});}}>{t("重组书页","Organize pages")}</button>}
        {doc.virtualPDF?.pages[page] && <button onClick={()=>{
          const ref=doc.virtualPDF!.pages[page];
          setMenu(null);
          void leaveNotebookFor({kind:"document",documentId:ref.documentID,initialPage:ref.pageIndex});
        }}>{t("打开来源页","Open source page")}</button>}
        <button onClick={bookmark}><Bookmark size={14}/>{doc.bookmarks.includes(page)?t("移除书签","Remove bookmark"):t("添加书签","Add bookmark")}</button>
        {doc.format!=="media" && <button onClick={()=>setMenu("pen")}><Layers size={14}/>{t("画笔及图层","Pen and layers")}</button>}
    </div>}
    {menu==="pen" && <ReaderPenBox doc={doc} page={page} canUndo={inkHistory.canUndo} undo={()=>void inkHistory.undo()}
      tool={toolMode} tools={supportedReaderTools(doc.format)} color={color} onTool={props.onToolChange} onColor={props.onSelectColor}
      close={()=>setMenu(null)} layers={layerControls} studyRules={currentStudy} bindInk={!!props.getFocusedTopicId}
      toggleRule={key=>void updateStudy(study,latest=>({[key]:!latest[key]})).then(saved => { if (!adoptCommittedStudy(saved, db)) return useAexusStore.getState().refreshLibrary(); }).catch(report)}/>}
    {error && <div role="alert" className="ar-reader-error"><span>{error}</span><button onClick={()=>{setError("");setReload(n=>n+1);}}>{t("重试","Retry")}</button><button onClick={()=>setError("")} title={t("关闭","Close")}><X size={12}/></button></div>}
    {organizer?.tab && <ReaderOrganizerContent host={organizer} doc={doc} study={study} scope={tocScope}
      tab={organizer.tab} toc={toc} ink={ink} excerpts={excerpts} recalling={settings["excerpt.recall-mask"]==="true"}
      layers={activeInkLayers}
      busy={pendingOutsideVirtual||!!virtual} rowsReady={loaded&&rowsGeneration===reload}
      rowsError={rowsGeneration!==reload&&reloadError.current?.generation===reload?String(reloadError.current.reason):undefined}
      retryRows={()=>{setError("");setReload(n=>n+1);}} onReturn={surface.collapse}
      onOpen={(selections,target)=>setVirtual({mode:target?"append":"create",selections,target})}/>}
    <div className="ar-reader-body">
      {nav && (props.immersive ? <div className="ar-immersive-finder" role="dialog" aria-label={t("书页查找", "Page finder")} onKeyDown={e=>{if(e.key==="Escape"&&!e.nativeEvent.isComposing&&e.nativeEvent.keyCode!==229){e.preventDefault();e.stopPropagation();requestNavigator(false);}}}><button type="button" aria-label={t("关闭书页查找", "Close page finder")} onClick={()=>requestNavigator(false)}><X size={12}/></button>{finder}</div> : finder)}
      <div className="ar-reader-viewport-column" data-pdf-viewport={doc.format==="pdf"}>
      <div className="ar-reader-surface">
      <div className="ar-reader-scroll" ref={port} tabIndex={0} onScroll={epub&&!pairedReference?()=>remember(page):doc.format==="markdown"&&!pairedReference?rememberMarkdownScroll:undefined} data-space-pan={spacePan||undefined}
        onKeyUp={e=>{if(e.key===" ")setSpacePan(false);}} onBlur={()=>setSpacePan(false)} style={{filter:Number(settings["reader.brightness"]??1)<1?"brightness("+Math.max(.25,Number(settings["reader.brightness"]))+")":undefined}}>
        {!contentReady && !error && <div className="ar-reader-message" role="status">{t("正在打开文档…","Opening document…")}</div>}
        {contentReady && count===0 && <div className="ar-reader-message">{t("这份文档没有可阅读的页面","This document contains no pages")}</div>}
        {contentReady && doc.format==="media" && <div className="ar-reader-media">
          <MediaTag ref={(el:HTMLMediaElement|null)=>{media.current=el;}} src={source} controls preload="metadata" onError={()=>report(t("无法解码此媒体","Unable to decode this media"))}
            onLoadedMetadata={e=>{const el=e.currentTarget;setMediaDuration(Number.isFinite(el.duration)?el.duration:0);
              if(mediaSeek.current!==null)el.currentTime=Math.min(el.duration||Infinity,mediaSeek.current/1000);}}
            onTimeUpdate={e=>{const el=e.currentTarget;if(el.paused || !Number.isFinite(el.duration) || el.duration<=0)return;
              const ms=Math.round(el.currentTime*1000),range=clipPlayback.current;
              if(range && ms>=range.endMs){clipPlayback.current=null;el.pause();el.currentTime=range.endMs/1000;}
              position.current={page:0,progress:el.currentTime/el.duration,ms:Math.round(el.currentTime*1000)};
              if(performance.now()-lastMediaCheckpoint.current>=10000){lastMediaCheckpoint.current=performance.now();flush();}
            }}
            onPause={e=>{const el=e.currentTarget;if(el.duration)remember(0,Math.round(el.currentTime*1000),el.duration*1000);}}
            onSeeked={e=>{const el=e.currentTarget,range=clipPlayback.current;if(range && (el.currentTime*1000<range.startMs-50 || el.currentTime*1000>range.endMs+50))clipPlayback.current=null;if(el.duration)remember(0,Math.round(el.currentTime*1000),el.duration*1000);}}/>
          <div><button disabled={!mediaDuration} onClick={()=>setClipStart(Math.round((media.current?.currentTime??0)*1000))}>{t("标记起点","Mark start")} {clipStart!==null?formatTime(clipStart):""}</button>
            {clipStart!==null&&<button type="button" disabled={busy||excerptPending} onClick={clearExcerptSelection}>{t("取消标记","Cancel mark")}</button>}
            <button disabled={clipStart===null||!loaded||busy} onClick={()=>{if(!guardExcerptPending())return;const end=Math.round((media.current?.currentTime??0)*1000);if(clipStart===null)return;
              if(end<=clipStart){report(t("终点必须晚于起点","The clip must end after its start"));return;}
              selectionOwner.begin();setPick(null);
              setDraft({kind:"mediaClip",page:0,text:doc.title+" · "+formatTime(clipStart)+"–"+formatTime(end),rects:[],mediaRange:{startMs:clipStart,endMs:end}});
            }}>{t("摘录至当前位置","Excerpt to current time")}</button></div>
        </div>}
        {contentReady && count>0 && doc.format!=="media" && <PdfPageTransition enabled={doc.format==="pdf"&&mode!=="continuous"} scope={pdfScope}
          epubLayout={epubLayout}
          layoutKey={[mode,paperPages.length,paperPages[0],paperPages.at(-1),viewportWidth,paperWidth].join("|")} target={[mode,paperPages.join(","),zoom,viewportWidth,paperWidth].join("|")} pages={paperPages} className={"ar-page-stack ar-mode-"+mode+(continuousSpread?" ar-pdf-continuous-spread":"")+(doc.format==="epub"&&mode==="spread"?" ar-epub-spread":"")} style={{width:doc.format==="pdf" && viewportWidth ? Math.min(viewportWidth-(viewportWidth>=980?32:0),mode!=="spread"&&!continuousSpread&&paperWidth>=420?paperWidth*1.32:Infinity)*zoom : doc.format==="epub"&&mode!=="spread"&&viewportWidth ? (doc.smartCropEnabled||viewportWidth<=420?viewportWidth:Math.min(Math.max(360,viewportWidth-(viewportWidth>=640?36:20)),Math.max(500,820*Math.max(.8,Math.min(1.85,zoom))))) : ((doc.format==="epub"||doc.format==="markdown"?1:zoom)*100)+"%"}}>
          {continuous?continuousSheets(page,renderPage):paperPages.map(renderPage)}
        </PdfPageTransition>}
      </div>
      {(doc.format==="pdf" || doc.format==="epub"&&!epubSpread) && <PdfScrollbars port={port} documentId={doc.id}/>}
      {doc.format==="pdf" && previewedFolds.length>0 && <ReaderPDFFoldEdges scopeKey={foldScope} pageCount={count} previews={previewedFolds} port={port}
        busy={busy||excerptPending||inkHistory.pending||virtual!==null||fold?.scope===foldScope||textbox!==null} prepare={prepareFoldEdge} onError={report}/>}
      </div>
      {!surface.expanded && progressRail}
      </div>
      {note && <aside className="ar-note-editor" role="dialog" aria-label={t("页边笔记","Margin note")}>
        <div className="ar-pop-head"><strong>{t("页边笔记","Margin note")} · {note.pageIndex+1}</strong><button title={t("关闭","Close")} onClick={closeMarginNote}><X size={14}/></button></div>
        <NotePaper key={note.id} note={note} widthPt={noteEditorWidth} disabled={busy} update={edit=>setNote(current=>current && current.id===note.id?edit(current):current)}/>
        {conflict?.id===note.id && <div className="ar-note-conflict" role="status">
          <p>{conflict.latest?t("另一个窗口已修改笔记；此处保留了你的编辑。","The note changed in another window. Your edits are preserved here."):
            t("原笔记已在另一处删除；此处保留了你的编辑。","The original note was deleted. Your edits are preserved here.")}</p>
          {conflict.latest && <button onClick={()=>{openSavedNote(conflict.latest!,true);setConflict(null);}}>{t("载入最新版本","Load latest revision")}</button>}
          <button onClick={()=>{setNote({...note,id:crypto.randomUUID(),revision:0,sourceExcerptID:null,strokes:note.strokes?.map(s=>({...s,id:crypto.randomUUID()})),blocks:note.blocks.map(b=>({...b,id:crypto.randomUUID()}))});setConflict(null);}}>
            {t("将此草稿另存为新笔记","Keep draft as a new note")}</button>
        </div>}
        <div className="ar-note-editor-actions">
          <button type="button" className="ar-primary-btn" disabled={busy || conflict?.id===note.id || (!note.strokes?.some(s=>s.points.length) && !note.blocks.some(b=>b.content.trim()||b.imagePath||b.drawingStrokes?.length))} onClick={()=>void exclusive(async()=>{
            try{
              const saved=await api.saveExtendedNote({...note,updatedAt:Date.now()});
              if(alive.current){setNotes(ns=>[...ns.filter(n=>n.id!==saved.id),saved]);setConflict(null);setNote(null);}
            }catch(error){
              if(note.revision>0){
                const snapshots=await api.listExtendedNotes(study,doc.id);
                const latest=snapshots.find(n=>n.id===note.id);
                if(alive.current && (!latest || latest.revision!==note.revision)){setNotes(snapshots);setConflict({id:note.id,latest});}
              }
              throw error;
            }
          })}>{t("保存笔记","Save note")}</button>
          {notes.some(n=>n.id===note.id) && <button type="button" className="ar-danger-btn" disabled={busy || conflict?.id===note.id} onClick={()=>deleteMarginNote(note)}>{t("删除笔记","Delete note")}</button>}
        </div>
      </aside>}
    </div>
    {!surface.expanded && (pick||draft) && <section ref={hud} className="ar-reader-pop ar-excerpt-hud" role="dialog" aria-label={t("摘录","Excerpt")}
      style={{"--excerpt-width":pick?"418px":"385px"} as import("react").CSSProperties}
      onPointerDown={e=>{if((e.target as HTMLElement).closest("button"))e.preventDefault();}}>
      <ReaderExcerptActions ref={excerptActions} excerpt={pick} text={excerptContent(selectedExcerpt)} selectionOwner={selectionOwner}
        selectionKey={selectedExcerpt?JSON.stringify([excerptPage(selectedExcerpt),selectedExcerpt.kind,selectedExcerpt.rects,selectedExcerpt.mediaRange??null]):""} pdf={doc.format==="pdf"} direct={directDocument} color={pick?.colorIndex??color} busy={busy}
        fullPalette={fullPalette} more={moreExcerpt} onDismissMore={()=>setMoreExcerpt(false)} onPalette={()=>{setFullPalette(value=>!value);setMoreExcerpt(false);}} onMore={()=>{setMoreExcerpt(value=>!value);setFullPalette(false);}}
        onColor={index=>{
          if(draft && excerptPendingRef.current){
            toast(t("请先保存或关闭当前摘录评论/识别编辑","Save or close the current excerpt comment or OCR draft first"));
            return;
          }
          props.onSelectColor?.(index);
          if(draft)void commitDraft(draft,index);else void saveExcerptPatch({colorIndex:index});
        }}
        onCopy={copySelectedExcerpt} onExcerpt={addSelectedExcerpt}
        onExtend={extendSelectedExcerpt} onRemove={()=>{if(pick)removeExcerpt(pick);}} onSave={saveExcerptPatch} onClose={()=>{if(!guardExcerptPending())return;clearExcerptSelection();}} onPending={setExcerptPending}
        menu={{margin:pageMargin,setMargin:setPageMargin,merge:study?mergeSelectedExcerpt:undefined,title:titleFromSelectedExcerpt,
          fold:foldSelectedExcerpt,canFold:Boolean(selectedExcerpt?.rects.length),reorganize:reorganizeSelectedExcerpt,insertContents:insertExcerptContents,
          recognize:recognizeSelectedExcerpt,canRecognize:["pdf","image"].includes(doc.format)&&Boolean(selectedExcerpt?.rects.length),
          applyText:applyRecognizedText,editCard:editSelectedCard,lookup:lookupSelectedExcerpt,search:()=>researchSelectedExcerpt(true),
          speak:()=>speech.toggle(excerptContent(selectionRef.current)),canSpeak:speech.supported,research:()=>researchSelectedExcerpt(),
          extras:pick?.mediaRange?[{id:"play",title:t("播放片段","Play clip"),run:()=>{
            if(!guardExcerptPending())return;
            const el=media.current,range=pick.mediaRange;if(!el||!range)return;clipPlayback.current=range;
            el.currentTime=range.startMs/1000;void el.play().catch(report);clearExcerptSelection();
          }}]:[]}}/>
    </section>}
    {definition && <CommonDialog title={t("查找释义","Look up definition")} variant="theme-left"
      position={definition.position} onDismiss={()=>setDefinition(null)}>
      <header className="ax-head"><h2>{definition.title}</h2><button type="button" className="ax-icon" aria-label={t("关闭","Close")} onClick={()=>setDefinition(null)}><X size={15}/></button></header>
      <p className="ar-lookup-definition">{definition.body}</p>
    </CommonDialog>}
    {textbox && <form className="ar-reader-pop ar-reader-settings ar-textbox-editor" role="dialog" aria-label={t("文本框批注","Text annotation")} onKeyDown={e=>{
      if(e.key==="Escape"&&!e.nativeEvent.isComposing&&e.nativeEvent.keyCode!==229&&!busy){
        e.preventDefault();e.stopPropagation();
        if(editedTextbox){
          void confirmMarginAction(t("放弃文本框批注","Discard text annotation"),t("当前文本框有未保存的内容，确定放弃吗？","This text annotation has unsaved text. Discard it?"),t("放弃","Discard"))
            .then(ok=>{if(ok&&alive.current)setTextbox(null);});
        }else setTextbox(null);
      }
    }} onSubmit={e=>{e.preventDefault();if(!textbox.textContent?.trim())return;void exclusive(async()=>{if(await saveInk(textbox) && alive.current)setTextbox(null);});}}>
      <label className="ar-textbox-field"><span>{t("文本框批注","Text annotation")}</span><textarea autoFocus required readOnly={busy} rows={3} value={textbox.textContent??""} onChange={e=>setTextbox({...textbox,textContent:e.target.value})}/></label>
      <div className="ar-textbox-actions"><button type="button" disabled={busy} onClick={()=>{
        if(editedTextbox){
          void confirmMarginAction(t("放弃文本框批注","Discard text annotation"),t("当前文本框有未保存的内容，确定放弃吗？","This text annotation has unsaved text. Discard it?"),t("放弃","Discard"))
            .then(ok=>{if(ok&&alive.current)setTextbox(null);});
        }else setTextbox(null);
      }}>{t("取消","Cancel")}</button><button className="ar-primary-btn" disabled={busy||!textbox.textContent?.trim()}>{t("保存","Save")}</button></div></form>}
    {virtual && <VirtualPages key={virtual.id} doc={doc} page={page} mode={virtual.mode} study={study}
      target={virtual.target} selection={virtual.selection} selections={virtual.selections} {...virtualBindings}/>}
    {fold&&fold.scope===foldScope&&<ReaderPDFFoldEditor key={fold.session.key} scopeKey={foldScope}
      pageCount={fold.session.document.pageCount} page={fold.page} initial={fold.session.previous} newFoldID={fold.session.expected.foldID}
      busy={busy} error={folds.error} conflict={folds.conflict} onSave={value=>folds.savePrepared(fold.session,value)}
      onClose={()=>{foldRequest.current++;setFold(current=>current===fold?null:current);}}/>}
  </section></EpubThumbnailSource>;
}
function formatTime(ms:number){
  const s=Math.floor(Math.max(0,ms)/1000);
  return Math.floor(s/60)+":"+String(s%60).padStart(2,"0")+"."+String(Math.floor(ms%1000)).padStart(3,"0");
}

function reportBox(id:string,applied:boolean,error?:string){
  finishPresentation({id},applied,error);
}
