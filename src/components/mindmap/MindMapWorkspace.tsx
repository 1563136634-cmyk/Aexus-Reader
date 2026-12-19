import { forwardRef, lazy, Suspense, useContext, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import { flushSync } from "react-dom";
import { ArrowLeftRight, ChevronDown, CircleEllipsis, ListFilter, ListTree, PanelRight, Search, Sparkles, X } from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import { writeFile } from "@tauri-apps/plugin-fs";
import { api } from "../../api/tauri";
import { MapToolbarGlyph } from "./MapToolbarGlyph";
import { ReaderPopoverMenu, type PopoverMenuSection } from "../study/StudyPopoverPanels";
import { hasInputFocus } from "../../store/desktopCommands";
import { hasPrimaryModifier } from "../common/ShortcutCatalog";
import { editHistoryOwner, targetStudyID } from "../../store/menuContext";
import { useText } from "../../store/i18n";
import { isDarkTheme } from "../../types/themePresets";
import { StandaloneOwnerContext } from "../../store/standaloneOwner";
import { applyBranchClipboard, type BranchClipboard, type BranchOperation } from "./GraphSurfaceClipboard";
import { getStandaloneFileStatus, useAexusStore } from "../../store/useAexusStore";
import type { Excerpt, MindMapViewTab, Sheet, SheetLayout, SkeletonKey, Topic, Workbook } from "../../types/aexus";
import { useMapActionCommands } from "./MapActionCommands";
import { prepareMapScene, readCurrentMapGeometry, type MapSceneOwner, type MapSceneView } from "./MapSceneControls";
import { dispatchLiveCommand, useLiveCommands } from "../../store/liveCommands";
import { observeReplayEditor } from "./MapReplayObservation";
import { filterLayout } from "./GraphSurfaceGeometry";
import { relationshipAnchor } from "./GraphSurfacePaint";
import { useMapWorkspaceActions } from "./MapWorkspaceActions";
import { useStudyMapSnapshot } from "./MapStudySnapshot";
import { StudyMapRecordEditor, type StudyMapRecord, type StudyRecordScene } from "./StudyMapRecordEditor";
import type { StudyGraphPanel } from "./StudyGraphOptions";
import { StudyGraphOptionsHost } from "./StudyGraphOptionsHost";
import { planMapAction } from "./MapLiveActions";
import { useWorkbookExec } from "./WorkbookExecCommands";
import { WorkbookRecovery } from "./WorkbookRecovery";
import { WorkbookSheetsBar } from "./WorkbookSheetsBar";
import { studySession, type WorkbookSession, type WorkbookCanonicalPublication, type WorkbookReplacementReceipt } from "./WorkbookSession";
import { performRecordedCommand, type RecordedCommand } from "./RecordedStudyCommand";
import type { ReplacementOptions } from "./WorkbookRecordedEdits";
import { canRemoveBranches, entries, moveTopic, reorderTopic, newSheet, newTopic, reconcileTaskRollups, removeBranches, topicReferences } from "./workbookEditing";
import { MindMapCanvas } from "./MindMapCanvas";
import { pngMap, saveOutput } from "./LiveCodeExport";
import { colorStudyMapSelection } from "./StudyMapAppearance";
import { useInspectorPlacement } from "./InspectorPlacement";
import type { GraphAnnotationPatch } from "./FormatInspector";
import { LiveCodeSplit, hasLiveCodeDraft, type LiveCodeHandle } from "./LiveCodeSplit";
import { editTask, OutlineView, TaskBoardView } from "./OutlineAndTasks";
import { taskProgressPercent } from "./TaskProgressValue";
import { PresentationView } from "./PresentationView";
import { useMapWorkspaceProjection } from "./useMapWorkspaceProjection";
import { useGraphNodeActions, type GraphNodeActionOwner } from "./useGraphNodeActions";
import { useNativeClipboardActions } from "./useNativeClipboardActions";
import { MapFilter } from "./MapFilter";
import { useStudyExcerptFilter, type StudyExcerptFilterState } from "./StudyExcerptFilter";
import type { RecordedStudyHost } from "./RecordedStudyHost";
import type { GraphCameraHandle } from "./GraphSurface";
import type { GraphRelationshipDragCommit } from "./useGraphRelationshipDrag";
import type { GraphCalloutDragCommit } from "./useGraphCalloutDrag";
import { useTopicDetails } from "./useTopicDetails";
import { useStudyTocImport } from "./useStudyTocImport";
import { useStudyCardTitleEdit } from "./useStudyCardTitleEdit";
import type { StudyCardTitleOptions, StudyCardTitleSession, StudyCardTitleSource } from "./StudyCardTitleEdit";
import type { StudyTocImportOptions, StudyTocImportReceipt, StudyTocImportRequest } from "./StudyTocImportPlan";
import { annotationExists, annotationText, type GraphAnnotationHit } from "./GraphAnnotationHit";
import { inspectMap, useMapLiveCommands, type MapDisplayMode, type MapTelemetry } from "./MapLiveCommands";
import { isMapRequest, useMapPresentation } from "./MapPresentation";
import type { PresentationRequest } from "../../types/presentation";
import { finishPresentation } from "../../store/presentationAck";
import { canMergeSources, mergeSources } from "./SourceMerge";
import { collapsedAncestors, excerptDestination, excerptTopic, topicDestination, type Destination } from "./StudyExcerptNavigation";
import { useMapSourceLocations } from "./MapSourceLocations";
import { useMapBenchCommands } from "./MapBenchCommands";
import { useAdaptiveDarkCanvas } from "./MapCanvasPreferences";
import { readLayoutHostColors } from "./GraphSurfacePalette";
import { liveCodeInputSelector } from "./LiveCodeDocument";
import { useMapPanelCommands, type EditorPanel } from "./MapPanelCommands";
import { MapTemplateGallery } from "./MapTemplateGallery";
import { TopicDetailPanel, type TopicDetailHandle } from "./TopicDetailPanel";
import { MapInsertPanel } from "./MapInsertPanel";
import { MapAnnotations } from "./MapAnnotations";
import "./editor.css";

const FormatInspector = lazy(() => import("./FormatInspector").then(module => ({default:module.FormatInspector})));

export interface MindMapWorkspaceHandle {
  reloadLayoutWorkbook(signal?:AbortSignal,mode?:"map"|"outline"):Promise<number>;
  setStudyGraphLayout(style:string):Promise<void>;
  colorSelectedStudyTopics(index:number):Promise<void>;
  importTOC(request:StudyTocImportRequest,options:StudyTocImportOptions):Promise<StudyTocImportReceipt>;
  activeSheet():Sheet|null;
  beginCardTitleEdit(source:StudyCardTitleSource,options:StudyCardTitleOptions):Promise<StudyCardTitleSession>;
  inspect():MapTelemetry; flush():Promise<boolean>; reload(topicId?:string):Promise<boolean>; selectTopic(id:string):void;
  selection():{sheetIndex:number;topicId:string|null}; undo():Promise<void>; redo():Promise<void>;
  setMode(mode:MindMapViewTab):Promise<boolean>; toggleInspector():void; fit():boolean; attachExcerpt(excerpt:Excerpt,stillCurrent?:()=>boolean):Promise<boolean>;
  revealExcerpt(excerpt:Excerpt,stillCurrent?:()=>boolean):Promise<boolean>;
  appendTopicNote(topicId:string,text:string,sourceCardId?:string|null):Promise<"added"|"duplicate"|"failed">;
}
interface HostProps {
  studySetId?:string; initialMode?:MindMapViewTab; onJumpSource?:(id:string,topic:Topic,anchor?:DOMRect)=>void;
  onSelectionChange?:(id:string|null,topic:Topic|null,origin?:"recorded"|"projection")=>void;
  captureRecordedStudyHost?:()=>RecordedStudyHost|null;
  studyChangePending?:boolean;
  onSidePanelRequiredWidthChanged?:(minimumPaneWidth:number)=>void;
  onHasSelectedTopicChanged?:(hasSelection:boolean)=>void;
  onHistoryChanged?:(canUndo:boolean,canRedo:boolean)=>void;
  onPickExcerpt?:(trigger?:HTMLElement|null)=>void; onSwapPanes?:()=>void;
  onOpenTocImport?:()=>void; tocImportDocTitle?:string|null;
  excerptFilter?:StudyExcerptFilterState;
}
interface EditorProps extends HostProps {
  filePath?:string;isDirty?:()=>boolean;
  readLayoutStorage?:(canAdopt:()=>boolean)=>Promise<{workbook:Workbook;revision:number}>;
  studyStorage?:WorkbookSession;
  applyStorageResult?:WorkbookSession["applyReplacementResult"];
  readCanonicalPublication?:()=>WorkbookCanonicalPublication|null;
  revision?:()=>number; workbook:Workbook; onChange:(book:Workbook)=>void; flushStorage?:()=>Promise<boolean>; reloadStorage?:()=>Promise<Workbook|null>;
}
type HistoryLabel=readonly [zh:string,en:string];
interface WorkbookApplicationOptions extends ReplacementOptions {
  preserveSelection?:boolean; suspendInput?:boolean; canAdopt?:(canonical:Workbook)=>boolean;
}
type HistoryEntry={book:Workbook;label:HistoryLabel};
type Creation = {key:symbol;group:symbol;label:HistoryLabel};
type InitialTopicEdit={topicID:string;sheetID:string;before:Workbook;after:Workbook;selection:string[]} & (
  {entry:HistoryEntry;creation?:never}|{entry?:never;creation:Creation}
);
const workbookEdit:HistoryLabel=["编辑导图","Edit Mind Map"];
const tabs = [["map","导图","Map"],["outline","大纲","Outline"],["tasks","任务","Tasks"],["code","代码","Code"]] as const;
function initialSheet(workbook:Workbook) {
  const active=workbook.metadata.activeSheetId;
  return workbook.sheets.find(sheet=>sheet.id===active||Boolean(sheet.foreignID&&sheet.foreignID===active))??workbook.sheets[0];
}
export const WorkbookEditor=forwardRef<MindMapWorkspaceHandle,EditorProps>(function WorkbookEditor(props,ref){
  const t=useText(), theme=useAexusStore(s=>s.theme),scopedOwner=useContext(StandaloneOwnerContext);
  const [sceneAppearance,setSceneAppearance]=useState<"light"|"dark"|null>(null);
  const dark=sceneAppearance?sceneAppearance==="dark":isDarkTheme(theme);
  const adaptiveDarkCanvas=useAdaptiveDarkCanvas();
  const adaptLayout=dark&&adaptiveDarkCanvas;
  const layoutAppearanceKey=(adaptLayout?"dark:":"light:")+(props.studySetId?(sceneAppearance??theme):"standalone");
  const [inspectorTab,setInspectorTab]=useState<"style"|"structure"|"map"|"theme">("style"),[panelEpoch,setPanelEpoch]=useState(0);
  const [detail,setDetail]=useState<EditorPanel>(null),[pitchNotes,setPitchNotes]=useState(false);
  const [studyRecord,setStudyRecord]=useState<StudyMapRecord|null>(null),[studyPanel,setStudyPanel]=useState<StudyGraphPanel|null>(null);
  const [sessionID]=useState(()=>crypto.randomUUID());
  const [sheetId,setSheetId]=useState(initialSheet(props.workbook)?.id??"");
  const [ids,setIds]=useState<string[]>(()=>{const active=initialSheet(props.workbook);return active?[active.root.id]:[];});
  const activeSelection=useRef({sheetId,ids});
  const pendingCenter=useRef<{sheetID:string;topicID:string;isCurrent:()=>boolean}|null>(null),excerptRequest=useRef(0);
  const [mode,setTab]=useState<MindMapViewTab>(props.initialMode??"map"),[panel,setPanel]=useState(false),[menu,setMenu]=useState(false);
  const moreButton=useRef<HTMLButtonElement>(null),moreMenu=useRef<HTMLDivElement>(null);
  useLayoutEffect(()=>{
    if(menu&&props.studySetId&&moreButton.current?.matches(":focus-visible"))
      moreMenu.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
  },[menu,props.studySetId]);
  useEffect(()=>{
    if(!menu)return;
    const onKey=(e:KeyboardEvent)=>{
      if(scopedOwner?.active()===false||!host.current?.getClientRects().length)return;
      if(e.key!=="Escape"||e.defaultPrevented||e.isComposing||e.keyCode===229)return;
      if(document.querySelector('dialog[open],[aria-modal="true"]'))return;
      e.preventDefault();
      e.stopPropagation();
      setMenu(false);
      moreButton.current?.focus({preventScroll:true});
    };
    window.addEventListener("keydown",onKey,true);
    return ()=>window.removeEventListener("keydown",onKey,true);
  },[menu,scopedOwner]);
  const [filterOpen,setFilterOpen]=useState(false),[requestedFocus,setFocusBranch]=useState<string|null>(null);
  const observedView=useRef({focusID:requestedFocus,mode:"map" as MapDisplayMode});
  const camera=useRef<GraphCameraHandle|null>(null),composing=useRef(false);
  const [search,setSearch]=useState(false),[query,setQuery]=useState(""),[annotations,updateAnnotations]=useState<"boundaries"|"summaries"|"relationships"|null>(null);
  const [annotationItem,setAnnotationItem]=useState<string|null>(null);
  const [canvasAnnotation,setCanvasAnnotation]=useState<GraphAnnotationHit|null>(null);
  const skeletons=useAexusStore(state=>state.skeletons);
  function setAnnotations(group:"boundaries"|"summaries"|"relationships"|null,itemId:string|null=null){setAnnotationItem(itemId);updateAnnotations(group);}
  const [pitch,setPitch]=useState(false),[zen,setZen]=useState(false),[grid,setGrid]=useState(false);
  const [pendingRelationship,setPendingRelationship]=useState<string|null>(null);
  const pendingRelationshipRef=useRef<string|null>(null);
  const pendingRelOnMapRef=useRef(false);
  function setRelationshipSource(id:string|null){pendingRelationshipRef.current=id;setPendingRelationship(id);}
  function cancelRelationship(){const pending=!!pendingRelationshipRef.current;if(pending)setRelationshipSource(null);return pending;}
  useEffect(()=>{
    if(mode==="map"&&!pitch&&pendingRelOnMapRef.current){
      pendingRelOnMapRef.current=false;
      startToolbarRelationship();
      return;
    }
    pendingRelOnMapRef.current=false;
    setRelationshipSource(null);
  },[sheetId,mode,pitch]);
  const [sheetMenu,setSheetMenu]=useState(false);
  const [error,setError]=useState("");
  const [layout,setLayout]=useState<SheetLayout|null>(null),[layoutError,setLayoutError]=useState(""),[version,retry]=useState(0);
  const host=useRef<HTMLDivElement>(null),canvas=useRef<HTMLCanvasElement|null>(null), code=useRef<LiveCodeHandle|null>(null), detailRef=useRef<TopicDetailHandle|null>(null);
  const book=useRef(props.workbook), seen=useRef(props.workbook);
  const measuredAppearance=useRef<string|null>(null),measuredProjection=useRef<Sheet|null>(null);
  const measuredSheet=useRef<Sheet|null>(null),generation=useRef(0),applying=useRef<Workbook|null>(null);
  const refreshing=useRef(false),rendered=useRef<{book:Workbook;sheet:Sheet|undefined;mode:MindMapViewTab;measured:boolean}|null>(null);
  const history=useRef<{past:HistoryEntry[];future:HistoryEntry[]}>({past:[],future:[]});
  const [,refreshHistory]=useState(0);
  const codeHistory=useRef<{group:symbol;after:Workbook}|null>(null);
  const historyCommands=useRef(Promise.resolve());
  const initialTopicEdit=useRef<InitialTopicEdit|null>(null);
  const [initialTopicID,setInitialTopicID]=useState<string|null>(null);
  const ownedCanonical=useRef<WorkbookCanonicalPublication|null>(null);
  function syncCanonicalPublication(expected?:Workbook){
    const publication=props.readCanonicalPublication?.();
    if(!publication||(expected&&publication.workbook!==expected)||props.isDirty?.()||
      props.revision?.()!==publication.revision)return null;
    if(book.current===publication.source){
      if(codeHistory.current?.after===publication.source)codeHistory.current.after=publication.workbook;
      if(initialTopicEdit.current?.after===publication.source)initialTopicEdit.current.after=publication.workbook;
      book.current=publication.workbook;ownedCanonical.current=publication;
    }
    return ownedCanonical.current===publication&&book.current===publication.workbook?publication:null;
  }
  if(seen.current!==props.workbook){
    const publication=syncCanonicalPublication(props.workbook);
    // A local edit already advanced generation; its own autosave only adopts stored data.
    if(book.current!==props.workbook&&applying.current!==props.workbook){generation.current++;codeHistory.current=null;history.current={past:[],future:[]};}
    if(!publication)ownedCanonical.current=null;
    seen.current=props.workbook;book.current=props.workbook;
  }
  const storage=props.studyStorage;
  const recordedBusy=useRef(false),pendingLayoutFit=useRef<Workbook|null>(null);
  useLayoutEffect(()=>storage?.mount(sessionID,ownsWorkbookRoute),[storage,sessionID]);
  const savedHistory=storage?.snapshot().history;
  const canUndo=!props.studyChangePending&&(savedHistory?!!savedHistory.undo:history.current.past.length>0);
  const canRedo=!props.studyChangePending&&(savedHistory?!!savedHistory.redo:history.current.future.length>0);
  useLayoutEffect(()=>{props.onHistoryChanged?.(canUndo,canRedo);},[props.onHistoryChanged,canUndo,canRedo]);
  useLayoutEffect(()=>()=>{props.onHistoryChanged?.(false,false);},[props.onHistoryChanged]);
  const sheet=props.workbook.sheets.find(s=>s.id===sheetId)??props.workbook.sheets[0];
  const publication=ownedCanonical.current;
  const canonicalSheet=useMemo(()=>{
    if(!sheet||!publication||publication.workbook!==props.workbook)return undefined;
    const source=publication.source.sheets.find(value=>value.id===sheet.id);
    return source?{source,canonical:sheet}:undefined;
  },[publication,props.workbook,sheet]);
  useLayoutEffect(()=>{const pending=initialTopicEdit.current;if(pending&&(pending.after!==book.current||pending.sheetID!==sheet?.id))clearInitialTopicEdit();},[props.workbook,sheet?.id]);
  const hasSheet=!!sheet;
  const canvasVisible=hasSheet && !pitch && detail!=="welcome" && detail!=="gallery" && (mode==="map" || mode==="code");
  const showInspector=panel && canvasVisible;
  const floatingInspector=useInspectorPlacement(host,showInspector,canvasVisible && mode==="code",props.onSidePanelRequiredWidthChanged);
  useLayoutEffect(()=>{
    const element=host.current;
    if(!element)return;
    let density:MediaQueryList|undefined;
    function matchDisplay(){
      const scale=window.devicePixelRatio||1;
      element!.style.setProperty("--mm-rule-height",(1/scale)+"px");
      density?.removeEventListener("change",matchDisplay);
      density=window.matchMedia("(resolution: "+scale+"dppx)");
      density.addEventListener("change",matchDisplay);
    }
    matchDisplay();
    return ()=>density?.removeEventListener("change",matchDisplay);
  },[hasSheet]);
  const {mapFilter,host:excerptFilter,display,disableForTarget}=useStudyExcerptFilter({
    sheet,studyID:props.studySetId,picker:props.excerptFilter,panelOpen:filterOpen,ownsRoute:ownsWorkbookRoute,
    editingTopic:()=>camera.current?.editingTopic()??null,selection:()=>activeSelection.current,
    select:(next,target)=>select(next,target,"projection"),
  });
  const layoutSheet=display.sheet;
  const focusBranch=display.retained&&requestedFocus&&!display.retained.has(requestedFocus)?null:requestedFocus;
  useLayoutEffect(()=>{observedView.current={focusID:focusBranch,mode:pitch?"pitch":zen?"zen":mode};});
  const {rows,byId,indexedTopics,layoutResources,selected,selectedTopics,matches,wordCount,visibleIds}=useMapWorkspaceProjection({
    sheet,layoutSheet,resources:props.workbook.resources,selectedIds:ids,search,query,focusBranch,filterIds:display.retained,
  });
  useLayoutEffect(()=>{rendered.current={book:props.workbook,sheet,mode,measured:!!sheet&&layout?.sheetId===sheet.id&&measuredSheet.current===sheet&&measuredProjection.current===layoutSheet&&measuredAppearance.current===layoutAppearanceKey};});
  useLayoutEffect(()=>{
    if(requestedFocus&&(!focusBranch||!byId.has(requestedFocus)))setFocusBranch(null);
  },[requestedFocus,focusBranch,byId]);
  const hasSelectedTopic=Boolean(props.studySetId && selected);
  const {onHasSelectedTopicChanged}=props;
  useLayoutEffect(()=>onHasSelectedTopicChanged?.(hasSelectedTopic),[hasSelectedTopic,onHasSelectedTopicChanged]);
  useLayoutEffect(()=>()=>onHasSelectedTopicChanged?.(false),[onHasSelectedTopicChanged]);
  const language=t("zh","en") as "zh"|"en";
  const linkTargets=useMemo(()=>detail==="links"?props.workbook.sheets.flatMap(s=>entries(s).map(({topic})=>({id:topic.id,title:topic.title}))):[],[props.workbook,detail]);
  const mergeable=useMemo(()=>!!sheet&&ids.length>1&&canMergeSources(sheet,ids),[sheet,ids]);
  const canShowBoundaryDetails=useMemo(()=>{
    if(!sheet)return false;
    const references=topicReferences(rows),members=new Set(sheet.boundaries.flatMap(boundary=>boundary.topics.map(id=>references.get(id)??id)));
    return ids.some(id=>members.has(id));
  },[sheet,rows,ids]);
  useMapPresentation(host,props.studySetId,panel,filterOpen,request=>{
    if(!sheet||productionDetailsOpen())return false;
    if(request.nodeID && request.isPresented){
      if(!book.current.sheets.some(s=>entries(s).some(({topic})=>topic.id===request.nodeID||topic.foreignID===request.nodeID)))return false;
      locate(request.nodeID);
    }
    if(request.surface==="mindmap-style")setPanel(request.isPresented);
    else setFilterOpen(request.isPresented);
    return true;
  });
  useEffect(() => {
    if (!menu && detail !== "insert") return;
    const onOutside = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (menu && !moreMenu.current?.contains(target) && !moreButton.current?.contains(target)) {
        setMenu(false);
      }
      if (detail === "insert" && !target.closest(".mm-insert,[data-mm-insert-trigger]")) {
        setDetail(null);
      }
    };
    document.addEventListener("pointerdown", onOutside, true);
    return () => document.removeEventListener("pointerdown", onOutside, true);
  }, [menu, detail]);
  useEffect(()=>{
    let valid=true;setLayoutError("");
    const {hostPaper,hostInk}=readLayoutHostColors(host.current);
    if(sheet&&layoutSheet)api.computeMindmapLayout(layoutSheet,adaptLayout,layoutResources,hostPaper,hostInk).then(next=>{if(valid){measuredAppearance.current=layoutAppearanceKey;measuredSheet.current=sheet;measuredProjection.current=layoutSheet;setLayout(next);}}).catch(e=>{if(valid){setLayout(null);setLayoutError(String(e));}});
    return ()=>{valid=false;};
  },[sheet,layoutSheet,adaptLayout,layoutAppearanceKey,layoutResources,version]);
  function clearInitialTopicEdit(){if(initialTopicEdit.current){initialTopicEdit.current=null;setInitialTopicID(null);}}
  function preview(next:Workbook,group:symbol|null=null) {
    clearInitialTopicEdit();ownedCanonical.current=null;
    codeHistory.current=group?{group,after:next}:null;
    generation.current++;book.current=next;
  }
  function replace(next:Workbook,group:symbol|null=null) {
    preview(next,group);
    props.onChange(next);
  }
  function remember(before:Workbook,label:HistoryLabel){
    const h=history.current;
    h.past=[...h.past.slice(-39),{book:before,label}];
    h.future=[];
  }
  function rememberEdit(before:Workbook,group:symbol|null,label:HistoryLabel){
    const previous=codeHistory.current;
    if(!group||previous?.group!==group||previous.after!==before||!history.current.past.length||history.current.future.length)remember(before,label);
  }
  function recordEdit(before:Workbook,next:Workbook,group:symbol|null=null,label:HistoryLabel=workbookEdit):Creation|undefined{
    if(storage){
      const boundary=group??Symbol();
      const key=storage.record(before,next,{label,group:boundary});
      preview(next,group);
      return key?{key,group:boundary,label}:undefined;
    }
    rememberEdit(before,group,label);
    replace(next,group);
  }
  function mutate(fn:(w:Workbook)=>void,label:HistoryLabel=workbookEdit){
    const before=book.current,next=structuredClone(before);fn(next);
    recordEdit(before,next,null,label);
  }
  function edit(fn:(s:Sheet)=>unknown,label:HistoryLabel=workbookEdit){
    if(!sheet)return;
    const before=book.current, index=before.sheets.findIndex(s=>s.id===activeSelection.current.sheetId);
    if(index<0)return;
    const nextSheet=structuredClone(before.sheets[index]);
    // A rejected move must leave redo and the recorded history intact.
    if(fn(nextSheet)===false)return;
    const sheets=before.sheets.slice(); sheets[index]=nextSheet;
    return recordEdit(before,{...before,sheets},null,label);
  }
  function commitCodeSheet(next:Sheet,base:Sheet,group:symbol|null){
    const before=book.current,index=before.sheets.findIndex(s=>s.id===activeSelection.current.sheetId);
    if(applying.current||refreshing.current||index<0||before.sheets[index]!==base||next.id!==base.id){
      throw new Error(t("解析期间工作表已更改，请重新同步。","The sheet changed while parsing. Sync the draft again."));
    }
    const sheets=before.sheets.slice();sheets[index]=next;
    recordEdit(before,{...before,sheets},group,["编辑代码","Edit Live Code"]);
  }
  function currentSelection(){
    const active=activeSelection.current;
    const sheetIndex=Math.max(0,book.current.sheets.findIndex(s=>s.id===active.sheetId));
    const s=book.current.sheets[sheetIndex];
    const id=active.ids[0];
    const topicId=s && id && (s===sheet?byId.has(id):entries(s).some(r=>r.topic.id===id))?id:null;
    return {sheetIndex,topicId};
  }
  function select(next:string[],targetSheet?:Sheet,origin?:"recorded"|"projection"){
    const targetId=targetSheet?.id??activeSelection.current.sheetId;
    const s=book.current.sheets.find(v=>v.id===targetId)??book.current.sheets[0];
    if(!s)return;
    const index=s===sheet?byId:new Map(entries(s).map(r=>[r.topic.id,r]));
    const valid=next.filter(id=>index.has(id));
    const pending=initialTopicEdit.current;
    if(pending&&(pending.sheetID!==s.id||valid.length!==1||valid[0]!==pending.topicID))clearInitialTopicEdit();
    if(activeSelection.current.sheetId!==s.id)setFocusBranch(null);
    else if(props.studySetId&&valid.length)setFocusBranch(focus=>{
      if(!focus)return null;
      for(const id of valid){
        let row=index.get(id);
        while(row&&row.topic.id!==focus)row=row.parent?index.get(row.parent.id):undefined;
        if(!row)return null;
      }
      return focus;
    });
    pendingCenter.current=null;
    activeSelection.current={sheetId:s.id,ids:valid};
    setSheetId(s.id);setIds(valid);
    props.onSelectionChange?.(valid[0]??null,index.get(valid[0])?.topic??null,origin);
  }
  function selectionGuard(){
    const initial=activeSelection.current,expectedIds=[...initial.ids],element=host.current;
    return ()=>!!element?.isConnected&&host.current===element&&scopedOwner?.active()!==false&&
      activeSelection.current.sheetId===initial.sheetId&&activeSelection.current.ids.length===expectedIds.length&&
      expectedIds.every((id,index)=>activeSelection.current.ids[index]===id);
  }
  function prefersStudySyncShortcut(){return !!props.studySetId&&targetStudyID(useAexusStore.getState())===props.studySetId;}
  function ownsWorkbookRoute(){
    const element=host.current;
    if(!element?.isConnected||scopedOwner?.active()===false)return false;
    const route=useAexusStore.getState().route;
    if(props.studySetId)return route.kind==="study"&&route.studySetId===props.studySetId&&element.closest<HTMLElement>(".study-shell")?.dataset.studySetId===props.studySetId;
    return scopedOwner?scopedOwner.active():route.kind==="workbook"&&!!element.closest(".workbook-window");
  }
  function setStructure(value:SkeletonKey|null,branch:boolean){
    if(!sheet||activeSelection.current.sheetId!==sheet.id)return;
    if(branch){
      const changed=new Set(selectedTopics.filter(n=>n.id!==sheet.root.id && (n.skeleton??null)!==value).map(n=>n.id));
      if(changed.size)edit(s=>{for(const {topic} of entries(s))if(changed.has(topic.id))topic.skeleton=value;});
    }else if(value && (sheet.skeleton!==value || sheet.root.skeleton)){
      edit(s=>{s.skeleton=value;s.root.skeleton=null;});
    }
  }
  function revealTarget(target:Destination,excerptOwner?:()=>boolean){
    const {sheet:s,row:{topic:{id}}}=target;
    if(excerptOwner){
      cancelRelationship();
      camera.current?.revokeEditor();
      setAnnotations(null);
    }
    // The picker expands matching paths in the projection without editing the book.
    if(!disableForTarget(id,s,"reveal")){
      mapFilter.disableForEditing(id,s);
      const hidden=collapsedAncestors(target);
      if(hidden.size){
        const before=book.current,expanded=structuredClone(s);
        for(const {topic} of entries(expanded))if(hidden.has(topic.id))topic.collapsed=false;
        recordEdit(before,{...before,sheets:before.sheets.map(item=>item===s?expanded:item)},null,workbookEdit);
      }
    }
    select([id],s,excerptOwner?"projection":undefined);
    if(excerptOwner){
      const selection=activeSelection.current,epoch=generation.current;
      pendingCenter.current={sheetID:s.id,topicID:id,
        isCurrent:()=>excerptOwner()&&selection===activeSelection.current&&epoch===generation.current};
    }
  }
  function locate(id:string,targetBook=book.current){
    if(targetBook!==book.current||(props.studySetId&&!ownsWorkbookRoute()))return;
    const target=topicDestination(targetBook,id);
    if(target)revealTarget(target);
  }
  function takeCenterRequest(sheetID:string,topicID:string){
    const pending=pendingCenter.current;
    if(!pending||pending.sheetID!==sheetID||pending.topicID!==topicID)return false;
    pendingCenter.current=null;
    return pending.isCurrent();
  }
  function productionDetailsOpen(){return topicDetails.source!==null||!!host.current?.querySelector("[data-map-topic-details][open]");}
  async function flushCode(){if(productionDetailsOpen()||camera.current?.commitEditor()===false)return false;return !code.current||await code.current.flush();}
  function detailHasDraft(){
    return productionDetailsOpen()||!!host.current?.querySelector('[data-map-detail][data-workbook-editing=true],[data-map-detail] [data-workbook-editing=true],[data-map-study-scene][data-workbook-editing=true],.mm-outline-notes,.mm-task-pop[data-task-dirty="true"]');
  }
  async function flush(){
    if(detailHasDraft()){
      setError(t("请先应用或取消当前编辑器中的修改。","Apply or cancel the active editor changes first."));
      return false;
    }
    if(!await flushCode())return false;
    const saved=props.flushStorage?await props.flushStorage():true;
    if(saved)syncCanonicalPublication();
    return saved;
  }
  async function setMode(v:MindMapViewTab):Promise<boolean>{
    if(v!==mode && detailHasDraft()){
      setError(t("请先保存或取消当前大纲笔记或任务编辑。","Save or cancel the active outline note or task edit first."));
      return false;
    }
    if(await flushCode()){
      setTab(v);
      setMenu(false);
      if (v === "code") {
        setPanel(false);
        setDetail(d => d === "marker" ? null : d);
      }
      return true;
    }
    return false;
  }
  function reportHistoryError(reason:unknown){setError(reason instanceof Error?reason.message:String(reason));}
  async function runRecorded(command:RecordedCommand){
    const element=host.current;
    if(!storage||!element||!ownsWorkbookRoute()||recordedBusy.current||applying.current||refreshing.current||execBusy()||actionBusy()||
        composing.current||detailHasDraft()||element.querySelector("[data-composing=true],.mm-outline-notes,.mm-task-pop,.ma-dialog[open]"))
      throw new Error(t("请先完成当前编辑。","Finish the active edit first."));
    const sameSelection=selectionGuard(),startMode=observedView.current.mode;
    let frozen:number|undefined,adopted:Workbook|null=null;
    recordedBusy.current=true;
    try{
      await performRecordedCommand({
        session:storage,element,capture:props.captureRecordedStudyHost,
        hasCodeDraft:!!code.current&&hasLiveCodeDraft(book.current,scopedOwner,storage),
        current:()=>host.current===element&&ownsWorkbookRoute()&&(!applying.current||refreshing.current)&&
          (adopted?book.current===adopted:sameSelection()&&observedView.current.mode===startMode&&
            (frozen===undefined||generation.current===frozen)),
        revoke:()=>camera.current?.revokeEditor(),
        prepare:async()=>{
          if(command.kind==="layout"){
            if(!await commitLiveInput())throw new Error("Cannot arrange a workbook with pending edits");
          }else if(code.current&&!await code.current.prepareHistory(command.kind==="redo"))return false;
          if(camera.current?.hasPendingInput()||detailHasDraft()||hasLiveCodeDraft(book.current,scopedOwner,storage)||
              element.querySelector(".mm-tree-text input,.mm-sheetbar input,[data-workbook-editing=true]"))
            throw new Error("The workbook has an unfinished edit");
          return true;
        },
        lock:()=>{
          frozen=generation.current;refreshing.current=true;
          return ()=>{refreshing.current=false;};
        },
        sync:()=>{syncCanonicalPublication();},
        publish:(commit,notify)=>{
          const next=commit.workbook,selection=activeSelection.current;
          const target=next.sheets.find(row=>row.id===selection.sheetId)??initialSheet(next);
          if(!target)throw new Error("The recorded workbook has no active worksheet");
          const available=new Set(entries(target).map(row=>row.topic.id));
          const desired=command.kind==="undo"&&command.selection?command.selection:selection.ids;
          const valid=desired.filter(id=>available.has(id));
          applying.current=next;
          try{notify();adopted=next;preview(next);}finally{applying.current=null;}
          if(commit.study){
            const view=commit.study.viewMode;
            setPitch(false);setZen(false);
            setTab(view==="outlineOnly"||view==="splitDocAndOutline"?"outline":"map");
            pendingLayoutFit.current=next;
          }
          select(valid.length?valid:[target.root.id],target,"recorded");
        },
        confirmed:commit=>adopted===commit.workbook&&rendered.current?.book===commit.workbook&&
          props.revision?.()===commit.revision&&book.current===commit.workbook,
      },command);
    }finally{
      recordedBusy.current=false;
      if(element===host.current)refreshHistory(value=>value+1);
    }
  }
  useLayoutEffect(()=>{
    const pending=pendingLayoutFit.current;
    if(!pending)return;
    if(book.current!==pending){pendingLayoutFit.current=null;return;}
    if(rendered.current?.book===pending&&rendered.current.measured&&camera.current&&canvasVisible){
      pendingLayoutFit.current=null;camera.current.fit();
    }
  });
  function undoRedo(redo:boolean):Promise<void>{
    if(storage)return runRecorded({kind:redo?"redo":"undo"});
    const element=host.current;
    const owns=()=>!!element&&element.isConnected&&host.current===element&&scopedOwner?.active()!==false;
    const run=async()=>{
      if(!owns()||detailHasDraft()||(code.current&&!await code.current.prepareHistory(redo)))return;
      if(owns())changeHistory(redo);
    };
    const result=historyCommands.current.then(run);
    historyCommands.current=result.catch(()=>{});
    return result;
  }
  function changeHistory(redo:boolean){
    if(storage||productionDetailsOpen())return;
    codeHistory.current=null;
    const from=redo?history.current.future:history.current.past,to=redo?history.current.past:history.current.future;
    const entry=from.pop();if(entry){
      const target=entry.book.sheets.find(s=>s.id===activeSelection.current.sheetId)??initialSheet(entry.book);
      camera.current?.revokeEditor();
      to.push({book:book.current,label:entry.label});replace(entry.book);
      if(target){
        const valid=new Set(entries(target).map(r=>r.topic.id));
        const stillSelected=activeSelection.current.ids.filter(id=>valid.has(id));
        select(stillSelected.length?stillSelected:[target.root.id],target);
      }
    }
  }
  function patch(ids:string|readonly string[],fn:(node:Topic,sheet:Sheet)=>void,label:HistoryLabel=["编辑主题","Edit Topic"],targetSheetId?:string){
    const selected=new Set(typeof ids==="string"?[ids]:ids);
    if(!selected.size)return;
    const target=targetSheetId??activeSelection.current.sheetId;
    const current=book.current.sheets.find(s=>s.id===target);
    if(!current)return;
    if(target!==activeSelection.current.sheetId){
      if(!entries(current).some(({topic})=>selected.has(topic.id)))return;
      mutate(w=>{const s=w.sheets.find(v=>v.id===target);if(s)for(const {topic} of entries(s))if(selected.has(topic.id))fn(topic,s);},label);
      return;
    }
    edit(s=>{
      let found=false;
      for(const {topic} of entries(s))if(selected.has(topic.id)){fn(topic,s);found=true;}
      return found;
    },label);
  }
  function applyTopicPartial(s:Sheet,topic:Topic,partial:Partial<Topic>){
    const cloned=structuredClone(partial);
    const hasTask=Object.prototype.hasOwnProperty.call(cloned,"task");
    const taskPatch=cloned.task;
    if(hasTask)delete cloned.task;
    if(Object.keys(cloned).length)Object.assign(topic,cloned);
    if(hasTask){
      if(!taskPatch)editTask(s,topic.id,null);
      else {
        const {progress,...taskRest}=taskPatch;
        const changedProgress=topic.task
          ? progress!==undefined && progress!==topic.task.progress
          : progress!==undefined && taskProgressPercent(progress)!==0;
        editTask(s,topic.id,changedProgress?{...taskRest,progress:taskProgressPercent(progress)}:taskRest);
      }
    }
  }
  function beginInitialTopicEdit(before:Workbook,selection:string[],topicID:string,creation?:Creation){
    if(mode!=="map"&&mode!=="code")return;
    const entry=history.current.past.at(-1),active=activeSelection.current;
    if(book.current===before)return;
    const common={topicID,sheetID:active.sheetId,before,after:book.current,selection};
    if(creation)initialTopicEdit.current={...common,creation};
    else if(!storage&&entry?.book===before)initialTopicEdit.current={...common,entry};
    else return;
    const currentSheet=book.current.sheets.find(item=>item.id===active.sheetId);
    if(currentSheet){
      disableForTarget(topicID,currentSheet,"edit");
      mapFilter.disableForEditing(topicID,currentSheet);
    }
    setInitialTopicID(topicID);
  }
  function initialEditStillCurrent(pending:InitialTopicEdit){
    const active=activeSelection.current;
    const head=pending.creation?storage?.snapshot().history.undo?.key===pending.creation.key:
      history.current.past.at(-1)===pending.entry&&!history.current.future.length;
    return head&&book.current===pending.after&&active.sheetId===pending.sheetID&&
      active.ids.length===1&&active.ids[0]===pending.topicID;
  }
  function finishInitialTopicEdit(id:string,save:boolean){
    const pending=initialTopicEdit.current;if(!pending||pending.topicID!==id)return;
    if(save||!initialEditStillCurrent(pending)){clearInitialTopicEdit();return;}
    let previous=pending.before;
    if(pending.creation&&storage){
      const key=pending.creation.key,cancelled=storage.cancelPending(key);
      if(!cancelled){
        // Escape is still in GraphSurface's keydown. Commit the editor dismissal
        // before recorded Undo checks the DOM for other unfinished inputs.
        flushSync(clearInitialTopicEdit);
        if(initialEditStillCurrent(pending))
          void runRecorded({kind:"undo",cancelKey:key,selection:pending.selection}).catch(reportHistoryError);
        return;
      }
      previous=cancelled;preview(previous);
    }else{
      history.current.past.pop();history.current.future=[];
      replace(previous);
    }
    const target=previous.sheets.find(item=>item.id===pending.sheetID);
    if(target)select(pending.selection.length?pending.selection:[target.root.id],target,storage?"recorded":undefined);
  }
  function renameTopic(id:string,title:string,original?:string,sourceSheet?:string){
    const current=book.current.sheets.find(item=>item.id===activeSelection.current.sheetId);
    if(!current||sourceSheet&&current.id!==sourceSheet)return;
    const originalTopic=entries(current).find(row=>row.topic.id===id)?.topic;
    if(!originalTopic||original!==undefined&&originalTopic.title!==original)return;
    const pending=initialTopicEdit.current;
    if(pending?.topicID===id&&initialEditStillCurrent(pending)){
      const before=book.current,index=before.sheets.findIndex(item=>item.id===pending.sheetID);
      if(index<0)return;
      const next=structuredClone(before.sheets[index]),topic=entries(next).find(row=>row.topic.id===id)?.topic;
      if(!topic)return;
      if(topic.title!==title){
        topic.title=title;const sheets=before.sheets.slice();sheets[index]=next;
        if(pending.creation)recordEdit(before,{...before,sheets},pending.creation.group,["编辑主题","Edit Topic"]);
        else replace({...before,sheets});
      }else clearInitialTopicEdit();
    }else patch(id,topic=>{topic.title=title;});
  }
  function revealAncestors(target:Sheet,id:string){
    const lookup=new Map(entries(target).map(row=>[row.topic.id,row]));
    for(let parent=lookup.get(id)?.parent;parent;parent=lookup.get(parent.id)?.parent??null)parent.collapsed=false;
  }
  function add(child:boolean,parentId?:string,before=false){
    if(!sheet||composing.current||camera.current?.commitEditor()===false)return;
    const original=book.current,selection=[...activeSelection.current.ids],topic=newTopic(child?t("子主题","Subtopic"):t("主题","Topic"));
    const creation=edit(s=>{const anchor=entries(s).find(r=>r.topic.id===(parentId??activeSelection.current.ids[0]));
      if(child||!anchor||anchor.topic===s.root){const p=anchor?.topic??s.root;p.collapsed=false;p.children.push(topic);}
      else{const siblings=anchor.parent?.children??s.floating;siblings.splice(siblings.indexOf(anchor.topic)+(before?0:1),0,topic);}
      revealAncestors(s,topic.id);
    },child?["添加子主题","Add Subtopic"]:["添加主题","Add Topic"]);select([topic.id]);
    beginInitialTopicEdit(original,selection,topic.id,creation);
  }
  function createToolbarAnnotation(kind:"boundary"|"summary"|"callout"){
    const before=book.current,active=activeSelection.current;
    const current=before.sheets.find(s=>s.id===active.sheetId);
    const topic=current&&entries(current).find(row=>row.topic.id===active.ids[0])?.topic;
    if(!topic||applying.current||refreshing.current)return;
    if(kind==="callout"&&topic.callout)return;
    const operation=planMapAction(before,active,kind,{});
    const labels:Record<typeof kind,HistoryLabel>={boundary:["添加外框","Add Boundary"],summary:["添加概要","Add Summary"],callout:["添加标注","Add Callout"]};
    recordEdit(before,operation.workbook,null,labels[kind]);
  }
  function connectToolbarTopics(source:string,target:string){
    const before=book.current,active=activeSelection.current,current=before.sheets.find(s=>s.id===active.sheetId);
    if(!current||source===target||applying.current||refreshing.current)return;
    const known=new Set(entries(current).map(row=>row.topic.id));
    if(!known.has(source)||!known.has(target))return;
    if(current.relationships.some(r=>(r.source===source&&r.target===target)||(r.source===target&&r.target===source)))return;
    const operation=planMapAction(before,active,"relationship",{source,target});
    recordEdit(before,operation.workbook,null,["添加联系","Add Relationship"]);
  }
  function beginInteractiveRelationship(){
    const active=activeSelection.current,source=active.ids[0],current=book.current.sheets.find(s=>s.id===active.sheetId);
    if(!source||!current||applying.current||refreshing.current||!entries(current).some(row=>row.topic.id===source))return;
    setRelationshipSource(source);canvas.current?.focus({preventScroll:true});
  }
  function connectSelectedRelationship(){
    const active=activeSelection.current,current=book.current.sheets.find(s=>s.id===active.sheetId);
    if(!current||applying.current||refreshing.current)return;
    const ordered=entries(current).map(row=>row.topic.id).filter(id=>active.ids.includes(id));
    if(ordered.length>1)connectToolbarTopics(ordered[0],ordered[1]);
    else beginInteractiveRelationship();
  }
  function startToolbarRelationship(){
    if(pendingRelationshipRef.current){setRelationshipSource(null);return;}
    connectSelectedRelationship();
  }
  function relationshipInputAllowed(){
    return ownsWorkbookRoute()&&!applying.current&&!refreshing.current&&!composing.current&&observedView.current.mode!=="pitch"&&
      !annotations&&!detailHasDraft()&&!hasInputFocus();
  }
  function relationshipCommandAllowed(){return relationshipInputAllowed()&&observedView.current.mode!=="code";}
  async function performRelationshipCommand(){
    const stillSelected=selectionGuard(),dbPath=useAexusStore.getState().dbPath;
    if(!relationshipCommandAllowed())return;
    try{
      if(!await commitLiveInput()||!stillSelected()||dbPath!==useAexusStore.getState().dbPath||!relationshipCommandAllowed())return;
      connectSelectedRelationship();
    }catch(reason){if(stillSelected()&&dbPath===useAexusStore.getState().dbPath&&ownsWorkbookRoute())setError(String(reason));}
  }
  function performRelationshipShortcut(key:"l"|"r",source:"dom"|"live"):boolean{
    if(key==="r"&&source==="dom"&&prefersStudySyncShortcut())return false;
    if(!relationshipInputAllowed())return false;
    if(key==="r"&&source==="dom"&&!props.studySetId&&observedView.current.mode!=="code")void performRelationshipCommand();
    else beginInteractiveRelationship();
    return true;
  }
  function selectCanvasTopics(next:string[],origin?:"recorded"|"projection"){
    const source=pendingRelationshipRef.current;
    if(!source){select(next,undefined,origin);return;}
    setRelationshipSource(null);
    if(next[0])connectToolbarTopics(source,next[0]);
    select([]);
  }
  function addParent(){
    if(composing.current||camera.current?.commitEditor()===false)return;
    const before=book.current,active=activeSelection.current,s=before.sheets.find(row=>row.id===active.sheetId);
    if(!s||!active.ids[0]||active.ids[0]===s.root.id)return;
    const operation=planMapAction(before,active,"parent",{});
    const target=operation.workbook.sheets.find(row=>row.id===operation.sheetId);
    if(!target)return;
    const parent=entries(target).find(row=>row.topic.id===operation.ids[0]);
    if(parent){parent.topic.title=t("父主题","Parent Topic");revealAncestors(target,parent.topic.id);}
    const creation=recordEdit(before,operation.workbook,null,["添加父主题","Add Parent Topic"]);
    select(operation.ids,target);
    if(operation.ids[0])beginInitialTopicEdit(before,[...active.ids],operation.ids[0],creation);
  }
  function toggleBold(){
    const chosen=new Set(activeSelection.current.ids);
    if(!chosen.size)return;
    edit(s=>{
      const topics=entries(s).map(row=>row.topic).filter(n=>chosen.has(n.id));
      const bold=!topics.every(n=>n.style.bold===true);
      topics.forEach(n=>{n.style.bold=bold;});
    });
  }
  function toggleDescendants(id:string){
    const initial=byId.get(id)?.topic;
    if(!initial?.children.length)return;
    patch(id,node=>{
      const branches:Topic[]=[],pending=[node];
      while(pending.length){
        const n=pending.pop()!;
        if(n.children.length){branches.push(n);for(const child of n.children)pending.push(child);}
      }
      const collapse=branches.some(n=>!n.collapsed);
      branches.forEach(n=>{n.collapsed=collapse;});
    });
  }
  function branchClipboard(operation:BranchOperation,clipboard:BranchClipboard){
    const {sheetId,ids}=activeSelection.current;
    const target=book.current.sheets.find(row=>row.id===sheetId);
    if(!target||detailHasDraft()||composing.current)throw new Error("The active sheet or clipboard selection is unavailable");
    if(operation==="cut"&&!canRemoveSelection(true))return;
    if(operation==="copy"){applyBranchClipboard(clipboard,operation,target,ids);return;}
    let nextIDs:string[]=[];
    edit(next=>{nextIDs=applyBranchClipboard(clipboard,operation,next,ids);},operation==="cut"?["剪切分支","Cut Branch"]:["粘贴分支","Paste Branch"]);
    select(nextIDs,undefined,operation==="cut"?"projection":undefined);
  }
  function resizeImage(id:string,width:number,height:number){
    if(![width,height].every(value=>Number.isFinite(value)&&value>0))return;
    patch(id,node=>{
      const source=node.extras.image;
      const dimensions=source&&typeof source==="object"&&!Array.isArray(source)?source:{};
      node.extras.image={...dimensions,width,height};
    });
  }
  function addFloatingAt(point:{x:number;y:number}){
    if(composing.current||camera.current?.commitEditor()===false)return;
    const before=book.current,selection=[...activeSelection.current.ids],node=newTopic(t("浮动主题","Floating topic"));node.position=point;
    const creation=edit(s=>s.floating.push(node),["添加浮动主题","Add Floating Topic"]);select([node.id]);setMenu(false);
    beginInitialTopicEdit(before,selection,node.id,creation);
  }
  function openChildMap(){
    if(!selected)return;
    const stillSelected=selectionGuard();
    void (async()=>{
      try{
        if(!await commitLiveInput()||!stillSelected())return;
        const before=book.current,operation=planMapAction(before,activeSelection.current,"child-map",{});
        if(before!==operation.workbook&&!await applyLiveWorkbook(before,operation.workbook,props.revision?.()??null))throw new Error(t("工作簿已改变。","Workbook changed."));
        const target=operation.workbook.sheets.find(row=>row.id===operation.sheetId);
        if(target)select(operation.ids,target);
        setMenu(false);
      }catch(reason){setError(String(reason));}
    })();
  }
  function moveFloating(id:string,position:{x:number;y:number}){
    edit(s=>{
      const row=entries(s).find(item=>item.topic.id===id);
      if(!row||row.topic===s.root)return false;
      if(row.parent){if(!s.options.freePosition)return false;row.parent.children=row.parent.children.filter(child=>child.id!==id);s.floating.push(row.topic);reconcileTaskRollups(s);}
      row.topic.position=position;
    });
  }
  const outlineDelete=useRef<(()=>void)|null>(null);
  const hiddenBranchMessage=t("选中分支包含隐藏主题，请先清除筛选或退出聚焦。","Clear filters or exit focus before removing a branch with hidden topics.");
  function canRemoveSelection(report=false,selection=activeSelection.current.ids){
    const active=activeSelection.current;
    if(!sheet||active.sheetId!==sheet.id)return false;
    const allowed=canRemoveBranches(rows,sheet.root.id,selection,visibleIds);
    if(!allowed&&report&&visibleIds&&selection.some(id=>id!==sheet.root.id))setError(hiddenBranchMessage);
    return allowed;
  }
  function deleteSelected(){
    if(mode==="outline"){outlineDelete.current?.();return;}
    // Native menus return after the right-click selection has been committed.
    const active=activeSelection.current;
    if(!sheet||!canRemoveSelection(true))return;
    const removed=new Set(active.ids);
    const leadRow=entries(sheet).find(row=>row.topic.id===active.ids[0]);
    let nextSelection=sheet.root.id;
    if(leadRow?.parent){
      const siblings=leadRow.parent.children;
      const idx=siblings.findIndex(c=>c.id===leadRow.topic.id);
      const survivor=siblings.slice(idx+1).find(c=>!removed.has(c.id))
        ?? siblings.slice(0,idx).reverse().find(c=>!removed.has(c.id));
      nextSelection=survivor?.id ?? (removed.has(leadRow.parent.id)?sheet.root.id:leadRow.parent.id);
    }
    edit(s=>removeBranches(s,active.ids),["删除主题","Delete Topic"]);
    select([nextSelection],undefined,"projection");
  }
  function jump(id:string,anchor?:DOMRect){
    const n=byId.get(id)?.topic;
    if(!n||!props.onJumpSource)return;
    props.onJumpSource(id,n,anchor);
  }
  async function mergeSelection(){
    const stillSelected=selectionGuard();
    if(!await flushCode()||!stillSelected())return;
    const current=book.current.sheets.find(s=>s.id===activeSelection.current.sheetId);
    if(!current||!canMergeSources(current,activeSelection.current.ids)){
      setError(t("请选择至少两张来自不同摘录的卡片。","Select at least two cards with distinct sources."));return;
    }
    let merged:string|null=null;
    edit(s=>{merged=mergeSources(s,activeSelection.current.ids);},["合并摘录","Merge Excerpts"]);
    if(merged)select([merged]);
    else setError(t("请选择至少两张来自不同摘录的卡片。","Select at least two cards with distinct sources."));
    setMenu(false);
  }
  function showMap(id:string){void setMode("map").then(ok=>{if(ok)locate(id);});}
  async function changeSheet(s:Sheet){
    if(!await flushCode())return;
    if(storage&&s.id!==activeSelection.current.sheetId){
      const before=book.current,target=before.sheets.find(item=>item.id===s.id);
      if(!target)return;
      const next={...before,metadata:{...before.metadata,activeSheetId:target.foreignID??target.id}};
      storage.record(before,next,{label:workbookEdit,activeSheetId:target.id});
      preview(next);
    }
    select([s.root.id],s);setMenu(false);setAnnotations(null);
  }
  async function addSheet(){if(!await flushCode())return;const s=newSheet(t("工作表 ","Sheet ")+(book.current.sheets.length+1));mutate(b=>{b.sheets.push(s);b.metadata.activeSheetId=s.id;},["添加工作表","Add Sheet"]);setSheetId(s.id);select([s.root.id],s);setTab("map");}
  async function navigateExcerpt(ex:Excerpt,insert:boolean,stillCurrent?:()=>boolean){
    pendingCenter.current=null;
    const request=++excerptRequest.current;
    if(!storage||!sheet||!ex.id||ex.studySetID!==props.studySetId)return false;
    const lease=storage.captureOwner(),start=activeSelection.current;
    const owns=()=>request===excerptRequest.current&&lease()&&ownsWorkbookRoute()&&stillCurrent?.()!==false;
    const ready=()=>owns()&&activeSelection.current===start&&!recordedBusy.current&&!applying.current&&!refreshing.current&&
      !composing.current&&!detailHasDraft()&&!camera.current?.hasPendingInput()&&!hasLiveCodeDraft(book.current,scopedOwner,storage)&&
      !host.current?.querySelector("[data-composing=true],.mm-tree-text input,.mm-sheetbar input,.mm-outline-notes,.mm-task-pop");
    try{
      if(!owns()||(insert&&!await flush())||!ready())return false;
      const before=book.current,epoch=generation.current;
      const unchanged=()=>ready()&&book.current===before&&generation.current===epoch&&storage.snapshot().book===before;
      const catalog=await api.studyExcerptCatalog(ex.studySetID);
      if(!unchanged())return false;
      const current=catalog.excerpts.find(row=>row.id===ex.id&&row.documentID===ex.documentID&&row.studySetID===ex.studySetID);
      if(catalog.studySetID!==ex.studySetID||!current){
        if(insert)setError(t("摘录已更改或删除，请刷新列表。","The excerpt changed or was deleted. Refresh the list."));
        return false;
      }
      const destination=excerptDestination(before,start.sheetId,current,catalog.virtualGroupByExcerptID);
      if(destination){revealTarget(destination,owns);return true;}
      if(!insert)return false;
      // A group key is not necessarily its surviving origin. Never bind a mirror as the original.
      if(Object.hasOwn(catalog.virtualGroupByExcerptID,current.id)){
        setError(t("无法确认虚拟摘录的原件，未插入卡片。","The original excerpt could not be verified. No card was added."));
        return false;
      }
      const active=before.sheets.find(item=>item.id===start.sheetId);
      if(!active)return false;
      const next=structuredClone(active);
      const parentID=start.ids[0]??active.root.id;
      const parent=entries(next).find(row=>row.topic.id===parentID)?.topic;
      if(!parent)return false;
      const node=excerptTopic(current);
      if(current.imagePath){
        const image=await api.readMediaBase64(current.imagePath).catch(()=>undefined);
        if(!unchanged())return false;
        if(image)node.image=image;
      }
      parent.collapsed=false;
      parent.children.push(node);
      const after={...before,sheets:before.sheets.map(item=>item===active?next:item)};
      // Core maintains reverse links in this same recorded workbook transaction.
      const canApply=()=>lease()&&ownsWorkbookRoute()&&generation.current===epoch;
      const receipt=await applyLiveWorkbookResult(before,after,storage.snapshot().revision,canApply,
        {label:["插入摘录","Insert Excerpt"],preserveSelection:true,canDispatch:()=>owns()&&activeSelection.current===start});
      if(!receipt.committed||!receipt.adopted||!owns())return false;
      if(ready()&&book.current===receipt.workbook){
        const added=topicDestination(receipt.workbook,node.id,false);
        if(added)revealTarget(added,owns);
      }
      return true;
    }catch(reason){if(owns())setError(String(reason));return false;}
  }
  async function commitLiveInput(autoCommitDetail = false){
    if(composing.current||host.current?.querySelector("[data-composing=true]"))throw new Error(t("请先完成输入法组字。","Finish composing text before applying the live command."));
    if(autoCommitDetail && detailRef.current) {
      if(!detailRef.current.flushDraft()) throw new Error(t("请先应用或取消当前编辑。","Apply or cancel the open edit first."));
    }
    if(autoCommitDetail && productionDetailsOpen()) {
      if(!await topicDetails.flush()) throw new Error(t("请先应用或取消当前编辑。","Apply or cancel the open edit first."));
    }
    if((!autoCommitDetail && detailHasDraft())||host.current?.querySelector(".mm-outline-notes,.mm-task-pop,.ma-dialog[open]"))throw new Error(t("请先应用或取消当前编辑。","Apply or cancel the open edit first."));
    const field=document.activeElement;
    if(field instanceof HTMLElement && host.current?.contains(field) && field.closest("input,textarea,[contenteditable=true],[contenteditable=plaintext-only],"+liveCodeInputSelector))field.blur();
    if(autoCommitDetail) {
      if(!await flushCode()) return false;
      const saved = props.flushStorage ? await props.flushStorage() : true;
      if(saved) syncCanonicalPublication();
      return saved;
    }
    return flush();
  }
  async function reloadLayoutWorkbook(signal?:AbortSignal,desired?:"map"|"outline"){
    const element=host.current,reader=props.readLayoutStorage;
    if(!element||!reader||refreshing.current)throw new Error("The study workbook is unavailable or already refreshing");
    const initial=generation.current,expected=book.current;
    const localEditor=".gs-editor,[data-workbook-editing=true],[data-map-topic-details][open],.mm-tree-text input,.mm-sheetbar input,.mm-outline-notes,.mm-task-pop,.ma-dialog[open],[contenteditable=true]:focus-within,[contenteditable=plaintext-only]:focus-within,"+liveCodeInputSelector+":focus-within";
    const owns=()=>!signal?.aborted&&host.current===element&&element.isConnected;
    const noForm=()=>!applying.current&&!execBusy()&&!actionBusy()&&!composing.current&&!productionDetailsOpen()&&!element.querySelector(localEditor)&&!hasLiveCodeDraft(book.current,scopedOwner,storage);
    const safe=()=>owns()&&generation.current===initial&&book.current===expected&&noForm()&&(rendered.current?.mode!=="code"||code.current?.canReload()===true);
    if(!safe())throw new Error("The workbook has an active edit or command");
    refreshing.current=true;
    try{
      const {workbook,revision}=await reader(safe);
      const deadline=performance.now()+3000;
      let aligned=false,requestedMode=false;
      while(owns()){
        const state=rendered.current;
        if(state?.book===workbook&&state.sheet){
          if(desired&&state.mode!==desired){
            if(!noForm())throw new Error("The refreshed view has a new active edit");
            if(!requestedMode&&(state.mode!=="code"||code.current?.canReload()===true)){
              setPitch(false);setZen(false);setTab(desired);requestedMode=true;
            }
            if(performance.now()>=deadline)throw new Error("The requested workbook view is not ready");
            await new Promise(resolve=>setTimeout(resolve,16));
            continue;
          }
          if(!aligned){
            const active=activeSelection.current;
            const valid=new Set(entries(state.sheet).map(r=>r.topic.id));
            const ids=active.ids.filter(id=>valid.has(id));
            if(active.sheetId!==state.sheet.id||ids.length!==active.ids.length){
              select(ids.length?ids:[state.sheet.root.id],state.sheet);
            }
            aligned=true;
          }
          if(props.revision?.()!==revision||book.current!==workbook)throw new Error("Workbook changed after the refresh");
          const rect=element.getBoundingClientRect();
          if(!rect.width||!rect.height||state.mode==="outline"||state.mode==="tasks"||(state.measured&&camera.current))return revision;
        }
        if(performance.now()>=deadline)throw new Error("Refreshed workbook layout is not ready");
        await new Promise(resolve=>setTimeout(resolve,16));
      }
      throw new Error("Workbook refresh expired or its owner was unmounted");
    }finally{refreshing.current=false;}
  }
  async function changeDisplayMode(next:MapDisplayMode){
    if(next!==mode && detailHasDraft()){
      setError(t("请先保存或取消当前大纲笔记或任务编辑。","Save or cancel the active outline note or task edit first."));
      return;
    }
    if(!await flushCode())return;
    setPitch(next==="pitch");setZen(next==="zen");setMenu(false);
    if(next!=="pitch"&&next!=="zen")setTab(next);
  }
  function finishWorkbookApplication(before:Workbook,next:Workbook,options:WorkbookApplicationOptions={}){
    const group=options.group??null;
    if(!storage)rememberEdit(before,group,options.label??workbookEdit);
    codeHistory.current=group?{group,after:next}:null;
    refreshHistory(value=>value+1);
    if(options.preserveSelection)return;
    const present=next.sheets.find(s=>s.id===activeSelection.current.sheetId)??initialSheet(next);
    const available=new Set(entries(present).map(row=>row.topic.id));
    const selection=activeSelection.current,selected=selection.ids.filter(id=>available.has(id));
    const nextIds=selected.length||!selection.ids.length?selected:[present.root.id];
    if(selection.sheetId!==present.id||nextIds.length!==selection.ids.length||nextIds.some((id,index)=>id!==selection.ids[index]))select(nextIds,present,"projection");
    else if(nextIds.length){
      const liveTopic=entries(present).find(row=>row.topic.id===nextIds[0])?.topic??null;
      props.onSelectionChange?.(nextIds[0],liveTopic,"projection");
    }
    setFocusBranch(previous=>previous&&available.has(previous)?previous:null);
  }
  async function applyLiveWorkbookResult(before:Workbook,next:Workbook,revision:number|null,canCommit?:()=>boolean,options:WorkbookApplicationOptions={}):Promise<WorkbookReplacementReceipt>{
    if(canCommit?.()===false||applying.current||book.current!==before||!next.sheets.length||revision===null||!props.applyStorageResult)return {committed:false};
    const element=host.current;
    if(!element)return {committed:false};
    const wasInert=element.inert,suspendInput=options.suspendInput!==false,sourceGeneration=generation.current;
    applying.current=next;ownedCanonical.current=null;if(suspendInput)element.inert=true;
    const canAdopt=(canonical:Workbook)=>{
      if(host.current!==element||!element.isConnected||book.current!==before||generation.current!==sourceGeneration||
        !canonical.sheets.length||props.isDirty?.()||props.revision?.()!==revision||
        canCommit?.()===false||options.canAdopt?.(canonical)===false)return false;
      applying.current=canonical;
      return true;
    };
    try{
      const stored=await props.applyStorageResult(before,next,revision,canCommit,canAdopt,{
        group:options.group,label:options.label??workbookEdit,edit:options.edit,canDispatch:options.canDispatch,
      });
      if(!stored.committed||!stored.adopted)return stored;
      const canonical=stored.workbook;
      if(host.current!==element||!element.isConnected||(book.current!==before&&book.current!==canonical)||
        generation.current!==sourceGeneration||props.isDirty?.()||
        (props.revision&&props.revision()!==stored.revision))return {...stored,adopted:false};
      book.current=canonical;generation.current++;
      finishWorkbookApplication(before,canonical,options);
      return {...stored,adopted:book.current===canonical};
    }finally{if(suspendInput)element.inert=wasInert;applying.current=null;}
  }
  async function applyConfirmedWorkbook(before:Workbook,next:Workbook,revision:number|null,canCommit?:()=>boolean):Promise<Workbook|null>{
    if(props.applyStorageResult){
      const stored=await applyLiveWorkbookResult(before,next,revision,canCommit);
      return stored.committed&&stored.adopted?stored.workbook:null;
    }
    if(canCommit?.()===false||applying.current||book.current!==before||!next.sheets.length)return null;
    const element=host.current;
    if(!element)return null;
    const wasInert=element.inert;
    applying.current=next;element.inert=true;
    try{replace(next);finishWorkbookApplication(before,next);return book.current===next?next:null;}
    finally{element.inert=wasInert;applying.current=null;}
  }
  async function applyLiveWorkbook(before:Workbook,next:Workbook,revision:number|null,canCommit?:()=>boolean){
    return (await applyConfirmedWorkbook(before,next,revision,canCommit))!==null;
  }
  const tocImport=useStudyTocImport({
    read:()=>({book:book.current,studySetID:props.studySetId??null,sheetID:activeSelection.current.sheetId,ids:activeSelection.current.ids,
      focusBranchID:observedView.current.focusID,revision:props.revision?.()??null,generation:generation.current}),
    host:()=>host.current,active:()=>scopedOwner?.active()!==false,
    prepare:async()=>{
      if(applying.current||refreshing.current||execBusy()||actionBusy())return false;
      return commitLiveInput();
    },
    apply:applyLiveWorkbookResult,select,
    fitWorkbook:next=>{pendingLayoutFit.current=next;},
  });
  const cardTitleEdit=useStudyCardTitleEdit({
    read:()=>({book:book.current,revision:props.revision?.()??null,generation:generation.current,
      ownerKey:sessionID,studySetID:props.studySetId??null,dbPath:useAexusStore.getState().dbPath}),
    host:()=>host.current,active:ownsWorkbookRoute,
    prepare:async()=>{
      const element=host.current,source=book.current,sourceGeneration=generation.current;
      if(!props.studySetId||!props.flushStorage||!props.applyStorageResult||!element||applying.current||refreshing.current||
        execBusy()||actionBusy()||composing.current||detailHasDraft()||camera.current?.hasPendingInput()||
        hasLiveCodeDraft(book.current,scopedOwner,storage)||element.querySelector("[data-composing=true],.mm-outline-notes,.mm-task-pop,.mm-tree-text input,.mm-sheetbar input"))return null;
      if(!await props.flushStorage())return null;
      const publication=syncCanonicalPublication(),revision=props.revision?.();
      if(host.current!==element||!element.isConnected||generation.current!==sourceGeneration||revision===undefined||
        (book.current!==source&&(!publication||publication.source!==source||publication.workbook!==book.current)))return null;
      return {source,workbook:book.current,revision,generation:sourceGeneration};
    },
    apply:(before,edit,revision,canCommit,canAdopt,group)=>applyLiveWorkbookResult(before,before,revision,canCommit,{
      edit,canAdopt,group,label:["编辑卡片标题","Edit Card Title"],preserveSelection:true,suspendInput:false,
    }),
    finish:group=>{if(codeHistory.current?.group===group)codeHistory.current=null;},
  });
  async function chooseTemplate(template:Workbook,appendSheet=false,checkOwner?:()=>void){
    if(!template.sheets[0]||!await commitLiveInput())throw new Error(t("请先完成当前编辑。","Finish the current edit first."));
    checkOwner?.();
    const before=book.current;
    if(!appendSheet&&!props.studySetId&&!useAexusStore.getState().headlessHost){
      const filename=(template.sheets[0].title||"Mind Map").replace(/[\\\\/:*?"<>|]/g,"_");
      const path=await save({defaultPath:filename+".xmind",filters:[{name:"XMind",extensions:["xmind"]}]});
      if(!path)return;
      const contents=await api.encodeMindmapFile(template,template.sheets[0].id,"xmind",dark);
      await writeFile(path,Uint8Array.from(atob(contents),char=>char.charCodeAt(0)),{createNew:true});
      setDetail(null);useAexusStore.getState().setRoute({kind:"workbook",path});return;
    }
    let next=template;
    if(appendSheet||props.studySetId){
      const keys=new Set(before.sheets.map(s=>s.id));
      if(template.sheets.some(s=>keys.has(s.id)))throw new Error("The template returned a duplicate sheet ID");
      const resources={...before.resources};
      for(const [key,value] of Object.entries(template.resources??{})){
        if(Object.hasOwn(resources,key)&&resources[key]!==value)throw new Error("Conflicting template resource: "+key);
        Object.defineProperty(resources,key,{value,enumerable:true,configurable:true,writable:true});
      }
      next={...before,sheets:[...before.sheets,...template.sheets],resources,metadata:{...before.metadata,activeSheetId:template.sheets[0].id}};
    }
    if(!await applyLiveWorkbook(before,next,props.revision?.()??null))throw new Error("Workbook changed before the template could be applied");
    select([template.sheets[0].root.id],template.sheets[0]);setDetail(null);
  }
  function fileStatus(){
    if(props.studySetId)return null;
    if(scopedOwner)return scopedOwner.status();
    const route=useAexusStore.getState().route,file=getStandaloneFileStatus();
    if(!file || route.kind!=="workbook" || route.path!==file.filePath || !host.current?.closest(".workbook-window"))throw new Error("The standalone workbook file has not finished opening");
    return file;
  }
  const liveOwner={
    sessionID,fileStatus,filePath:props.filePath,dirty:()=>!!props.isDirty?.()||hasLiveCodeDraft(book.current,scopedOwner,storage)||!!host.current?.querySelector("[data-workbook-editing=true]"),
    host:()=>host.current,camera:()=>camera.current,book:()=>book.current,active:()=>activeSelection.current,view:(pitch?"pitch":zen?"zen":mode) as MapDisplayMode,
    focus:focusBranch,pendingLayout:!layout||measuredAppearance.current!==layoutAppearanceKey||measuredProjection.current!==layoutSheet||measuredSheet.current!==book.current.sheets.find(s=>s.id===activeSelection.current.sheetId),revision:()=>props.revision?.()??fileStatus()?.revision??generation.current,
    history:()=>{
      const snapshot=storage?.snapshot().history;
      return snapshot?{undoCount:snapshot.undoCount,redoCount:snapshot.redoCount}:{undoCount:history.current.past.length,redoCount:history.current.future.length};
    },
    flush,commitInput:commitLiveInput,changeMode:changeDisplayMode,navigate:locate,clear:()=>select([]),setFocus:setFocusBranch,
    collapse:(sid:string,id:string,collapsed:boolean)=>mutate(w=>{
      const target=w.sheets.find(s=>s.id===sid);const topic=target&&entries(target).find(row=>row.topic.id===id)?.topic;
      if(topic)topic.collapsed=collapsed;
    }),undoRedo,studySetId:props.studySetId
  };
  const replayView=useRef({owner:liveOwner,layout,sheet,displaySheet:layoutSheet,visibleIds});
  useLayoutEffect(()=>{replayView.current={owner:liveOwner,layout,sheet,displaySheet:layoutSheet,visibleIds};});
  const replayActive=useRef(false);
  function observeReplay(){
    const current=replayView.current;
    return observeReplayEditor({
      host:()=>host.current,book:()=>book.current,camera:()=>camera.current,
      layout:()=>!current.owner.pendingLayout&&current.sheet&&measuredSheet.current===current.sheet&&current.layout?.sheetId===current.sheet.id
        ?filterLayout(current.layout,current.displaySheet??current.sheet,current.visibleIds):null,
      inspect:()=>inspectMap(current.owner),history:current.owner.history,
      composing:()=>composing.current,dirty:current.owner.dirty,
    });
  }
  function closeSearch(){setSearch(false);setQuery("");}
  function clearStudyPanels(){
    topicDetails.close();setStudyRecord(null);setStudyPanel(null);setFilterOpen(false);setMenu(false);setAnnotations(null);setDetail(null);closeSearch();setSheetMenu(false);
  }
  const pendingDetailsFit=useRef<{sheetID:string;topicID:string}|null>(null);
  const topicDetails=useTopicDetails({
    read:()=>({book:book.current,sheetID:activeSelection.current.sheetId,ids:activeSelection.current.ids,
      generation:generation.current,ownerKey:sessionID,dbPath:useAexusStore.getState().dbPath}),
    host:()=>host.current,active:()=>ownsWorkbookRoute()&&!applying.current&&!refreshing.current&&!execBusy()&&!actionBusy(),
    hasPendingInput:()=>composing.current||detailHasDraft()||camera.current?.hasPendingInput()===true||hasLiveCodeDraft(book.current,scopedOwner,storage)||
      !!host.current?.querySelector(".mm-outline-notes,.mm-task-pop,.ma-dialog[open],[data-composing=true]"),
    prepare:commitLiveInput,
    showMap:()=>{pendingDetailsFit.current=null;camera.current?.revokeEditor();setPitch(false);setZen(false);setTab("map");setMenu(false);},
    closePanels:clearStudyPanels,select,
    apply(before,next){
      if(book.current!==before||applying.current||refreshing.current||!next.sheets.length)return false;
      if(next!==before)recordEdit(before,next,null,["编辑主题详情","Edit Topic Details"]);
      return true;
    },
    reveal(id,next){
      if(book.current!==next)return;
      const target=next.sheets.find(item=>entries(item).some(row=>row.topic.id===id));if(!target)return;
      disableForTarget(id,target,"reveal");
      select([id],target);setFocusBranch(id);mapFilter.disableForEditing(id,target);
      pendingDetailsFit.current={sheetID:target.id,topicID:id};
    },
    reportError:reason=>setError(String(reason)),
  });
  useLayoutEffect(()=>{
    const pending=pendingDetailsFit.current;if(!pending)return;
    const active=activeSelection.current,current=rendered.current;
    if(scopedOwner?.active()===false||active.sheetId!==pending.sheetID||active.ids.length!==1||active.ids[0]!==pending.topicID){pendingDetailsFit.current=null;return;}
    if(productionDetailsOpen()||!current?.measured||current.book!==book.current||current.sheet?.id!==pending.sheetID||focusBranch!==pending.topicID||!camera.current)return;
    pendingDetailsFit.current=null;
    if(entries(current.sheet).some(row=>row.topic.id===pending.topicID))camera.current.fit();
  });
  function navigateStudySheet(sheetID:string,id:string){
    const target=book.current.sheets.find(row=>row.id===sheetID);
    if(!target||!entries(target).some(row=>row.topic.id===id))throw new Error("The requested study sheet or topic is unavailable");
    disableForTarget(id,target,"reveal");
    select([id],target);
  }
  function studyAnchor(scene:StudyRecordScene,id:string){
    const handle=camera.current,element=canvas.current;
    if(!handle||!element)return null;
    const geometry=handle.sceneGeometry();
    if(scene==="mindmap-node-editor")return geometry.topics[id]??null;
    if(scene==="mindmap-cross-link-editor"){
      const edge=handle.replayLayoutFrames().layout.relationships.find(r=>r.id===id);
      if(!edge||!geometry.annotations[id])return null;
      const vp=handle.telemetry(),rect=element.getBoundingClientRect();
      const ctx=element.getContext("2d");if(!ctx)return null;
      const model=sheet?.relationships.find(r=>r.id===id);
      const anchor=relationshipAnchor(ctx,edge,model?.lineShape==="straight"||edge.lineStyle==="straight");
      return {x:rect.x+vp.pan.x+anchor.x*vp.zoom,y:rect.y+vp.pan.y+anchor.y*vp.zoom,
        width:Math.max(16,anchor.width*vp.zoom),height:Math.max(16,anchor.height*vp.zoom)};
    }
    return geometry.annotations[id]??null;
  }
  async function openStudyRecord(scene:StudyRecordScene,id:string,signal?:AbortSignal){
    if(signal?.aborted||!props.studySetId||!sheet||!await commitLiveInput()||signal?.aborted)throw new Error("The study editor is unavailable");
    const target=sheet.id,element=host.current;
    if(scene==="mindmap-node-editor")locate(id);
    let fitted=false;
    const deadline=performance.now()+3500;
    while(scene!=="mindmap-frame-editor"){
      if(signal?.aborted||!element?.isConnected||activeSelection.current.sheetId!==target)throw new Error("The study sheet changed");
      try{
        if(studyAnchor(scene,id))break;
        if(!fitted){if(scene==="mindmap-node-editor")camera.current?.center(id);else camera.current?.fit();fitted=true;}
      }catch{/* Wait for the active sheet and selection to finish painting. */}
      if(performance.now()>deadline)throw new Error("The study record has no visible canvas anchor");
      await new Promise(resolve=>setTimeout(resolve,16));
    }
    if(signal?.aborted||!element?.isConnected||activeSelection.current.sheetId!==target)throw new Error("The study sheet changed");
    clearStudyPanels();setStudyRecord({scene,id,sheetID:target});
  }
  function renameAnnotation(annotation:GraphAnnotationHit,value:string,original?:string,sourceSheet?:string){
    const current=book.current.sheets.find(item=>item.id===activeSelection.current.sheetId);
    if(!current||(sourceSheet!==undefined&&current.id!==sourceSheet))return;
    const index=new Map(entries(current).map(row=>[row.topic.id,row.topic]));
    if(!annotationExists(current,index,annotation)||(original!==undefined&&annotationText(current,index,annotation)!==original))return;
    value=annotation.kind==="callout"?value.trim():annotation.kind==="summary"&&value===""?"Summary":value;
    if(annotationText(current,index,annotation)===value)return;
    edit(next=>{
      if(annotation.kind==="callout"){
        const topic=entries(next).find(row=>row.topic.id===annotation.id)?.topic;
        if(topic){topic.callout=value||null;if(!value){topic.calloutOffset=null;topic.calloutStyle=null;}}
      }else{
        const records=annotation.kind==="boundary"?next.boundaries:annotation.kind==="summary"?next.summaries:next.relationships;
        const item=records.find(row=>row.id===annotation.id);if(item)item.title=value;
      }
    },["编辑注释标题","Edit Annotation Title"]);
  }
  function deleteAnnotation(annotation:GraphAnnotationHit){
    const current=book.current.sheets.find(item=>item.id===activeSelection.current.sheetId);
    if(!current||!annotationExists(current,new Map(entries(current).map(row=>[row.topic.id,row.topic])),annotation))return;
    edit(next=>{
      if(annotation.kind==="boundary")next.boundaries=next.boundaries.filter(item=>item.id!==annotation.id);
      else if(annotation.kind==="summary")next.summaries=next.summaries.filter(item=>item.id!==annotation.id);
      else if(annotation.kind==="relationship")next.relationships=next.relationships.filter(item=>item.id!==annotation.id);
      else{const topic=entries(next).find(row=>row.topic.id===annotation.id)?.topic;if(topic){topic.callout=null;topic.calloutOffset=null;topic.calloutStyle=null;}}
    },["删除注释","Delete Annotation"]);
  }
  function updateAnnotation(annotation:GraphAnnotationHit,patch:GraphAnnotationPatch){
    if(annotation.kind!==patch.kind||activeSelection.current.ids.length||canvasAnnotation?.kind!==annotation.kind||canvasAnnotation.id!==annotation.id)return;
    const current=book.current.sheets.find(item=>item.id===activeSelection.current.sheetId);
    if(!current||current.id!==sheet?.id)return;
    const record=patch.kind==="boundary"?current.boundaries.find(item=>item.id===annotation.id):
      patch.kind==="relationship"?current.relationships.find(item=>item.id===annotation.id):
      patch.kind==="summary"?current.summaries.find(item=>item.id===annotation.id):entries(current).find(row=>row.topic.id===annotation.id)?.topic;
    if(!record||!Object.entries(patch.changes).some(([key,value])=>JSON.stringify(Reflect.get(record,key)??null)!==JSON.stringify(value??null)))return;
    edit(next=>{
      if(patch.kind==="boundary"){const item=next.boundaries.find(item=>item.id===annotation.id);if(item)Object.assign(item,patch.changes);}
      else if(patch.kind==="relationship"){const item=next.relationships.find(item=>item.id===annotation.id);if(item)Object.assign(item,patch.changes);}
      else if(patch.kind==="summary"){const item=next.summaries.find(item=>item.id===annotation.id);if(item)Object.assign(item,patch.changes);}
      else{const topic=entries(next).find(row=>row.topic.id===annotation.id)?.topic;if(topic){Object.assign(topic,patch.changes);if("callout" in patch.changes){topic.callout=topic.callout?.trim()||null;if(!topic.callout){topic.calloutOffset=null;topic.calloutStyle=null;}}}}
    },["编辑注释样式","Edit Annotation Style"]);
  }
  function changeRelationship(id:string,action:"reverse"|"reset"){
    const current=book.current.sheets.find(item=>item.id===activeSelection.current.sheetId),edge=current?.relationships.find(item=>item.id===id);
    if(!edge||(action==="reset"&&!edge.control1&&!edge.control2))return;
    edit(next=>{const relationship=next.relationships.find(item=>item.id===id);if(!relationship)return;
      if(action==="reverse")[relationship.source,relationship.target]=[relationship.target,relationship.source];
      relationship.control1=null;relationship.control2=null;
    },action==="reverse"?["反转联系方向","Reverse Relationship"]:["重置联系控制点","Reset Relationship Control Points"]);
  }
  function commitRelationshipDrag(change:GraphRelationshipDragCommit){
    const current=book.current.sheets.find(item=>item.id===activeSelection.current.sheetId);
    if(!current||current.id!==change.sheetID||!current.relationships.some(item=>item.id===change.id))return;
    if(change.kind==="retarget"){
      const ids=new Set(entries(current).map(row=>row.topic.id));
      if(change.source===change.target||!ids.has(change.source)||!ids.has(change.target))return;
    }
    edit(next=>{const edge=next.relationships.find(item=>item.id===change.id);if(!edge)return;
      if(change.kind==="controls"){edge.control1={...change.control1};edge.control2={...change.control2};}
      else{edge.source=change.source;edge.target=change.target;edge.control1=null;edge.control2=null;}
    },change.kind==="controls"?["调整联系曲线","Adjust Relationship Curve"]:["调整联系端点","Retarget Relationship"]);
  }
  function commitCalloutDrag(change:GraphCalloutDragCommit){
    if(productionDetailsOpen()||applying.current||refreshing.current||composing.current||scopedOwner?.active()===false||!Number.isFinite(change.offset.x)||!Number.isFinite(change.offset.y))return;
    const current=book.current.sheets.find(item=>item.id===activeSelection.current.sheetId);
    if(!current||current.id!==change.sheetID)return;
    const topic=entries(current).find(row=>row.topic.id===change.topicId)?.topic;
    if(!topic?.callout?.trim()||topic.calloutOffset?.x===change.offset.x&&topic.calloutOffset?.y===change.offset.y)return;
    const offset={x:change.offset.x,y:change.offset.y};
    edit(next=>{const item=entries(next).find(row=>row.topic.id===change.topicId)?.topic;if(item?.callout?.trim())item.calloutOffset=offset;},["移动标注","Move Callout"]);
  }
  function resetCalloutPosition(id:string){
    if(productionDetailsOpen()||applying.current||refreshing.current||composing.current||scopedOwner?.active()===false)return;
    const current=book.current.sheets.find(item=>item.id===activeSelection.current.sheetId),topic=current&&entries(current).find(row=>row.topic.id===id)?.topic;
    if(!topic?.callout?.trim()||topic.calloutOffset==null)return;
    edit(next=>{const item=entries(next).find(row=>row.topic.id===id)?.topic;if(item?.callout?.trim())item.calloutOffset=null;},["重置标注位置","Reset Callout Position"]);
  }
  function showStudyPanel(panel:StudyGraphPanel){
    if(detailHasDraft()){setError(t("请先保存当前编辑。","Save or cancel the current edit first."));return;}
    clearStudyPanels();setStudyPanel(panel);
  }
  function openCard(id:string){
    if(props.studySetId)window.dispatchEvent(new CustomEvent("aexus-presentation",{detail:{id:crypto.randomUUID(),surface:"card-editor",isPresented:true,studySetID:props.studySetId,nodeID:id}}));
  }
  useStudyMapSnapshot({study:props.studySetId,host:()=>host.current,book:()=>book.current,sheet:()=>sheet,openRecord:openStudyRecord,
    graph:setStudyPanel,filter:()=>setFilterOpen(true),clear:clearStudyPanels,inspectMode:()=>observedView.current.mode});
  const replayOptions={observeReplay,filter:query,setFilter:setQuery,setLayoutOption:(property:"compact"|"auto-balance",value:boolean)=>{
    const field=property==="compact"?"compact":"autoBalance";
    if(sheet&&sheet.options[field]!==value)edit(next=>{next.options[field]=value;});
  }};
  useMapWorkspaceActions({...liveOwner,...replayOptions,composing:()=>composing.current,undoNow:()=>changeHistory(false),
    openBoundaries:()=>{setDetail(null);setAnnotations("boundaries");}});
  useMapLiveCommands(liveOwner);
  useMapBenchCommands({...liveOwner,dark:adaptLayout,appearanceKey:layoutAppearanceKey});
  useMapSourceLocations(liveOwner);
  const execBusy=useWorkbookExec({...liveOwner,accepting:()=>!refreshing.current&&!actionBusy(),inspect:()=>inspectMap(liveOwner),generation:()=>generation.current,replace:applyConfirmedWorkbook,
    ready:next=>props.workbook===next && ((mode!=="map"&&mode!=="code")||(!liveOwner.pendingLayout&&!!camera.current))});
  const actionBusy:()=>boolean=useMapActionCommands({...liveOwner,available:()=>!refreshing.current&&!applying.current&&!execBusy(),apply:applyConfirmedWorkbook,
    active:()=>({...activeSelection.current,checkRemoval(ids){if(!canRemoveSelection(false,ids))throw new Error(hiddenBranchMessage);}}),
    select:(sid,list)=>{const s=book.current.sheets.find(x=>x.id===sid);if(s)select(list,s);},ready:(next,sid)=>{const r=rendered.current;return !!r&&r.book===next&&r.sheet?.id===sid&&((r.mode!=="map"&&r.mode!=="code")||(r.measured&&!!camera.current));},inspect:()=>inspectMap(liveOwner)});
  async function applyScene(view:MapSceneView,signal?:AbortSignal){
    const element=host.current;
    const owns=()=>!!element&&host.current===element&&!signal?.aborted;
    if(!owns()||refreshing.current||applying.current||actionBusy()||execBusy())throw new Error("Workbook is not available for a scene change");
    if(!await commitLiveInput()||!owns())throw new Error("Could not commit input before preparing the scene");
    const target=book.current.sheets.find(row=>row.id===view.sheetID);
    if(!target)throw new Error("The requested sheet has been removed");
    if(view.focusID)locate(view.focusID);
    select(view.selectedIDs,target);setFocusBranch(view.focusID);
    setSceneAppearance(view.appearance);setPitchNotes(view.pitchNotes);
    setTab(view.mode==="zen"||view.mode==="pitch"?"map":view.mode);setPitch(view.mode==="pitch");setZen(view.mode==="zen");
    setPanel(!!view.inspector);setInspectorTab(view.inspector??"style");setPanelEpoch(n=>n+1);
    setDetail(view.detail);setAnnotations(view.annotation);setSearch(view.query!==null);setQuery(view.query??"");
    setMenu(false);setSheetMenu(false);setFilterOpen(view.filter);
    if(view.language){
      const deadline=performance.now()+3000;
      while(owns()&&(!code.current||rendered.current?.sheet?.id!==target.id||rendered.current?.mode!=="code")){
        if(performance.now()>deadline)throw new Error("The requested sheet's code editor did not mount");
        await new Promise(resolve=>setTimeout(resolve,16));
      }
      if(!owns()||!code.current)throw new Error("The requested code editor is unavailable");
      await code.current.setLanguageForScene(view.language);
    }
  }
  const sceneOwner:MapSceneOwner={host:()=>host.current,book:()=>book.current,camera:()=>{
    const current=rendered.current;
    return current?.measured&&current.book===book.current&&current.sheet?.id===activeSelection.current.sheetId?camera.current:null;
  },active:()=>({...activeSelection.current,...observedView.current}),applyView:applyScene};
  useLiveCommands(req=>{
    if(req.command==="mind.editor-append-template"){
      const owner=scopedOwner,id=req.args.id?.trim(),element=host.current;
      if(props.studySetId||!owner||!element||!id||Object.keys(req.args).length!==1)throw new Error("An active standalone document and a template ID are required");
      const session=owner.status().sessionID,original=book.current;
      const check=()=>{
        if(req.signal?.aborted||host.current!==element||!element.isConnected||!owner.active()||owner.status().sessionID!==session)
          throw new Error("The destination document changed or the request expired");
      };
      return (async()=>{
        check();const template=await api.makeMindmapTemplate(id);check();
        if(book.current!==original)throw new Error("The destination workbook changed while creating the template");
        await chooseTemplate(template,true,check);check();
        const added=template.sheets[0];
        if(!added||activeSelection.current.sheetId!==added.id||!book.current.sheets.some(s=>s.id===added.id))throw new Error("The new template sheet was not selected");
        return {templateID:id,sheetID:added.id,sheetCount:book.current.sheets.length,sessionID:session};
      })();
    }
    if(!["mind.editor-snapshot-scene","mind.editor-scene-geometry","mind.editor-replay","mind.replay-save-workbook"].includes(req.command))return undefined;
    if(props.studySetId||!useAexusStore.getState().headlessHost)throw new Error("Workbook snapshot preparation requires an isolated standalone host");
    const file=fileStatus(),element=host.current;
    const checkOwner=()=>{
      if(scopedOwner?.active()===false||req.signal?.aborted||!element?.isConnected||host.current!==element||!file||fileStatus()?.sessionID!==file.sessionID)
        throw new Error("The isolated workbook session changed or the request expired");
    };
    checkOwner();
    if(req.command==="mind.replay-save-workbook"){
      const {path}=req.args,workbook=book.current;
      const sheet=workbook.sheets.find(item=>item.id===activeSelection.current.sheetId);
      if(!sheet||!path?.trim()||Object.keys(req.args).length!==1)throw new Error("A new workbook archive path and an active sheet are required");
      const snapshot={...workbook,metadata:{...workbook.metadata,activeSheetId:sheet.foreignID??sheet.id}};
      return (async()=>{
        const digest=await invoke<string>("create_workbook_archive",{path,workbook:snapshot});
        if(!/^[a-f\d]{64}$/i.test(digest))throw new Error("The new workbook archive has no verified content digest");
        checkOwner();return {artifactPath:path,sha256:digest,sheetID:sheet.id};
      })();
    }
    if(req.command==="mind.editor-replay"){
      const {kind,stepsJSON}=req.args;
      if(kind!=="actions"&&kind!=="workspaceActions")throw new Error("Unknown workbook replay script type");
      if(typeof stepsJSON!=="string"||!stepsJSON.trim())throw new Error("Workbook replay needs a JSON script");
      if(replayActive.current)throw new Error("Another workbook replay is active");
      replayActive.current=true;
      const observe=()=>{checkOwner();return observeReplay();};
      const dispatch=async(command:string,args:Record<string,string>)=>{
        checkOwner();
        const receipt=await dispatchLiveCommand({...req,command,args});
        checkOwner();return receipt;
      };
      const initial={book:book.current,generation:generation.current,sheetID:activeSelection.current.sheetId,ids:[...activeSelection.current.ids]};
      return (async()=>{
        try{
          const {replayMapActions}=await import("./MapReplay");
          checkOwner();
          const current=activeSelection.current;
          if(book.current!==initial.book||generation.current!==initial.generation||current.sheetId!==initial.sheetID||
            current.ids.length!==initial.ids.length||current.ids.some((id,index)=>id!==initial.ids[index]))throw new Error("The workbook changed while loading replay support");
          return await replayMapActions(kind,stepsJSON,dispatch,observe,req.signal);
        }finally{replayActive.current=false;}
      })();
    }
    if(req.command==="mind.editor-scene-geometry")return readCurrentMapGeometry(sceneOwner,req.args.scene,req.args.appearance,req.signal);
    return prepareMapScene(sceneOwner,req.args,req.signal);
  });
  useMapPanelCommands({host:()=>host.current,prepare:commitLiveInput,inspect:()=>inspectMap(liveOwner),panel:detail,showPanel:setDetail,showDetails:topicDetails.present,
    search:value=>{if(value!==undefined)setQuery(value);setSearch(true);},inspector:setPanel,mode:changeDisplayMode});
  function setStudyGraphLayout(style:string){
    return runRecorded({kind:"layout",style});
  }
  async function colorSelectedStudyTopics(index:number){
    const study=props.studySetId;
    if(!study)throw new Error("A mounted study is required to color its topics");
    await colorStudyMapSelection(study,index,{book:()=>book.current,prepare:commitLiveInput,
      selection:()=>activeSelection.current,apply:applyLiveWorkbook});
  }
  useImperativeHandle(ref,()=>({reloadLayoutWorkbook,setStudyGraphLayout,colorSelectedStudyTopics,importTOC:tocImport.importTOC,activeSheet:()=>book.current.sheets.find(s=>s.id===activeSelection.current.sheetId)??book.current.sheets[0]??null,beginCardTitleEdit:cardTitleEdit.begin,inspect:()=>inspectMap(liveOwner),flush,selectTopic:locate,selection:currentSelection,
    reload:async id=>{if(!await flushCode())return false;const updated=props.reloadStorage?await props.reloadStorage():book.current;if(!updated)return false;codeHistory.current=null;book.current=updated;history.current={past:[],future:[]};if(id)locate(id,updated);return true;},
    undo:()=>undoRedo(false),redo:()=>undoRedo(true),setMode,toggleInspector:()=>{
      if(!showInspector&&(mode==="outline"||mode==="tasks")){void setMode("map").then(ok=>{if(ok)setPanel(true);});return;}
      setPanel(!showInspector);
    },
    fit(){
      const element=canvas.current,handle=camera.current,box=element?.getBoundingClientRect();
      if(scopedOwner?.active()===false||!canvasVisible||!element?.isConnected||!box?.width||!box.height||!handle)return false;
      handle.fit();return true;
    },attachExcerpt:(ex:Excerpt,owns?:()=>boolean)=>navigateExcerpt(ex,true,owns),
    revealExcerpt:(ex:Excerpt,owns?:()=>boolean)=>navigateExcerpt(ex,false,owns),
    appendTopicNote:async (topicId:string,text:string,sourceCardId?:string|null):Promise<"added"|"duplicate"|"failed">=>{
      if(!topicId||!text.trim())return "failed";
      if(props.studySetId){
        if(storage){
          const owns=storage.captureOwner();
          if(!owns()||!await flush()||!owns())return "failed";
          // Use the recorded Core history transaction so card + excerpt + flashcard backContent commit atomically
          // and push an undoable "添加词典释义" entry without clearing prior undo history.
          const status = await storage.appendTopicComment(topicId, text, ["添加词典释义", "Add Dictionary Definition"], sourceCardId);
          if(status === "added") {
            const latest = storage.snapshot().book;
            if(!latest) return "failed";
            codeHistory.current = null;
            book.current = latest;
          }
          return status;
        }
        if(!(await flush())) return "failed";
        try {
          const res = await api.appendStudyTopicComment(props.studySetId, topicId, text, sourceCardId);
          if(res.status === "duplicate") return "duplicate";
          const updated = props.reloadStorage ? await props.reloadStorage() : null;
          if(!updated) return "failed";
          codeHistory.current = null;
          book.current = updated;
          return "added";
        } catch {
          return "failed";
        }
      }
      const current=book.current.sheets.find(s=>s.id===activeSelection.current.sheetId);
      const topic=current&&entries(current).find(row=>row.topic.id===topicId)?.topic;
      if(!topic)return "failed";
      if(topic.notes.split("\n\n").includes(text))return "duplicate";
      patch(topicId,n=>{n.notes=n.notes?n.notes+"\n\n"+text:text;},["添加词典释义","Add Dictionary Definition"]);
      return (await flush()) ? "added" : "failed";
    }}));
  const onMenuActionRef=useRef<(e:Event)=>void>(()=>{});
  onMenuActionRef.current=(e:Event)=>{const id=(e as CustomEvent).detail;
    if(scopedOwner?.active()===false||applying.current||recordedBusy.current||refreshing.current||typeof id!=="string"||pitch||annotations||host.current?.querySelector("dialog[open]"))return;
    if(id==="edit.undo" || id==="edit.redo"){
      const rect=host.current?.getBoundingClientRect(),redo=id==="edit.redo";
      if(editHistoryOwner()!==host.current || !rect?.width || !rect.height || composing.current || hasInputFocus() || detailHasDraft() || refreshing.current)return;
      if(redo?canRedo:canUndo)void undoRedo(redo).catch(reportHistoryError);
      return;
    }
    const tab=tabs.find(([key])=>id==="mind.mode_"+key);
    if(tab)void setMode(tab[0]);
    if(id==="export.mind_png" && !props.studySetId && useAexusStore.getState().route.kind==="workbook"){
      void exportStandalonePng().catch(reason=>setError(String(reason)));
    }
    if(id==="study.toggle_inspector"){
      if(!showInspector&&(mode==="outline"||mode==="tasks")){void setMode("map").then(ok=>{if(ok)setPanel(true);});}
      else setPanel(!showInspector);
    }
    if(id==="study.add_child")add(true);
    if(id==="study.add_sibling")add(false);
    if(id==="study.add_summary")setAnnotations("summaries");
    if(id==="study.add_relationship")void performRelationshipCommand();
    if(id==="study.add_boundary"){if(props.studySetId)createToolbarAnnotation("boundary");else setAnnotations("boundaries");}
  };
  useEffect(()=>{
    const onMenu=(e:Event)=>onMenuActionRef.current(e);
    window.addEventListener("aexus-menu-action",onMenu);
    return()=>window.removeEventListener("aexus-menu-action",onMenu);
  },[]);
  async function exportStandalonePng(){
    const element=host.current;
    if(!element || !await flush() || !element.isConnected || scopedOwner?.active()===false)return;
    const workbook=book.current,active=workbook.sheets[currentSelection().sheetIndex];
    if(active)await saveOutput(active.title,"png",()=>pngMap(active,element,false,workbook.resources));
  }
  async function toggleFocus(selectionOnly=false){
    const stillSelected=selectionGuard();
    try{
      if(!await commitLiveInput()||!stillSelected())return;
      const target=activeSelection.current.ids[0]??null;
      setFocusBranch(current=>selectionOnly?(current===target?null:target):(current?null:target));
      canvas.current?.focus({preventScroll:true});
    }catch(reason){setError(String(reason));}
  }
  const mapActive=()=>ownsWorkbookRoute()&&!applying.current&&!refreshing.current&&!productionDetailsOpen()&&
    !pitch&&!!host.current?.getClientRects().length;
  const graphActionOwner:GraphNodeActionOwner={
    read:()=>({workbook:book.current,sheetId:activeSelection.current.sheetId,ids:activeSelection.current.ids,
      generation:generation.current,revision:props.revision?.()??fileStatus()?.revision??generation.current,ownerKey:sessionID,dbPath:useAexusStore.getState().dbPath}),
    host:()=>host.current,active:()=>canvasVisible&&mapActive(),
    commitInput:commitLiveInput,
    apply(before,next,label){if(book.current!==before||applying.current||refreshing.current)return false;recordEdit(before,next,null,label);return true;},
    select,layout:()=>sheet&&measuredSheet.current===sheet&&measuredProjection.current===layoutSheet&&measuredAppearance.current===layoutAppearanceKey&&layout?.sheetId===sheet.id?layout:null,
    reportError:reason=>setError(String(reason)),
  };
  const graphActions=useGraphNodeActions(graphActionOwner);
  const nativeClipboard=useNativeClipboardActions({...graphActionOwner,canCut:()=>canRemoveSelection(true),
    active:()=>graphActionOwner.active()&&!useAexusStore.getState().headlessHost});
  const clipboardActions=useAexusStore.getState().headlessHost?{}:{
    copy:()=>void nativeClipboard.run("copy"),cut:()=>void nativeClipboard.run("cut"),paste:()=>void nativeClipboard.run("paste"),
  };
  const keyDown=(e:React.KeyboardEvent<HTMLDivElement>)=>{
    const el=e.target as HTMLElement;
    if(scopedOwner?.active()===false||e.defaultPrevented||e.nativeEvent.isComposing||e.nativeEvent.keyCode===229||el.closest("input,textarea,select,[contenteditable=true],[contenteditable=plaintext-only],[role=dialog],[data-map-topic-details][open],"+liveCodeInputSelector)||pitch)return;
    const key=e.key.toLowerCase();
    if(key==="escape"){
      if(menu){e.preventDefault();setMenu(false);moreButton.current?.focus({preventScroll:true});return;}
      if(cancelRelationship()){e.preventDefault();return;}
      if(focusBranch){e.preventDefault();setFocusBranch(null);canvas.current?.focus({preventScroll:true});return;}
      setRelationshipSource(null);setZen(false);closeSearch();setMenu(false);setAnnotations(null);return;
    }
    const activePlatform = useAexusStore.getState().platform;
    const mod = hasPrimaryModifier(e, activePlatform);
    if(mod&&!e.altKey&&!e.shiftKey&&key===";"){e.preventDefault();void toggleFocus(true);return;}
    const isMacPlatform = activePlatform === "macos";
    if((isMacPlatform ? (e.metaKey && e.altKey && !e.ctrlKey && e.code==="KeyZ") : (e.ctrlKey && e.altKey && !e.metaKey && (key==="z" || e.code==="KeyZ"))) && !e.shiftKey){
      e.preventDefault();setZen(v=>!v);(canvasVisible?canvas.current:host.current)?.focus({preventScroll:true});return;
    }
    if(mod&&!e.altKey&&e.shiftKey&&key==="r"&&!props.studySetId&&observedView.current.mode!=="code"){
      if(performRelationshipShortcut("r","dom"))e.preventDefault();
      return;
    }
    if(el.closest("button")||mode==="tasks"||mode==="outline")return;
    if(mod&&!e.shiftKey&&!e.altKey&&key==="enter"){e.preventDefault();addParent();return;}
    if(mod&&!e.altKey&&((key==="l"&&!e.shiftKey)||(key==="r"&&e.shiftKey))){if(performRelationshipShortcut(key==="l"?"l":"r","dom"))e.preventDefault();}
    else if(mod&&key==="f"){e.preventDefault();setSearch(true);}
    else if(e.ctrlKey||e.metaKey||(e.altKey&&key!=="enter"))return;
    else if(key==="tab"){e.preventDefault();if(e.shiftKey)addParent();else add(true);}
    else if(key==="enter"){e.preventDefault();add(false,undefined,e.shiftKey||e.altKey);}
    else if(key==="delete"||key==="backspace"){e.preventDefault();deleteSelected();}
  };
  if(!sheet)return <div className="mm-empty"><button onClick={()=>void addSheet()}>{t("新建工作表","Create sheet")}</button></div>;
  const liveLayout=layout?.sheetId===sheet.id&&measuredAppearance.current===layoutAppearanceKey?layout:null;
  function historyTitle(redo:boolean){
    const entry=savedHistory?(redo?savedHistory.redo:savedHistory.undo):(redo?history.current.future:history.current.past).at(-1);
    if(!entry || pitch || annotations || applying.current || refreshing.current || productionDetailsOpen())return undefined;
    const [zh,en]=entry.label;
    return redo?t("重做"+zh,"Redo "+en):t("撤销"+zh,"Undo "+en);
  }
  const platform = useAexusStore(s => s.platform);
  return <div ref={host} data-platform={platform} data-undo-title={historyTitle(false) ?? ""} data-redo-title={historyTitle(true) ?? ""} style={{"--mm-host-surface":props.studySetId ? "1" : "0"} as CSSProperties} data-map-mode={pitch?"pitch":zen?"zen":mode} data-theme={sceneAppearance?(sceneAppearance==="dark"?"darkBlack":"lightWhite"):undefined} className={"mm-workspace"+(zen?" mm-zen":"")} tabIndex={-1} onCompositionStartCapture={()=>{composing.current=true;}} onCompositionEndCapture={()=>{composing.current=false;}} onBlurCapture={()=>{composing.current=false;}} onKeyDown={keyDown}>
    <header className="mm-bar">
      <label className="mm-mode"><select aria-label={t("脑图模式","Map mode")} value={mode} onChange={e=>{const el=e.currentTarget;const next=el.value as MindMapViewTab;el.value=mode;void setMode(next);}}>{tabs.map(([key,zh,en])=><option value={key} key={key}>{t(zh,en)}</option>)}</select><ChevronDown size={9} aria-hidden="true" focusable="false"/></label>
      <div className="mm-mode-segments" role="group" aria-label={t("视图切换","View switcher")}>{tabs.map(([key,zh,en])=><button key={key} data-map-mode-select={key} aria-pressed={mode===key} onClick={()=>void setMode(key)}>{t(zh,en)}</button>)}</div>
      <i className="mm-toolbar-divider" aria-hidden="true"/>
      {props.onPickExcerpt&&<><div className="mm-excerpt-controls">
        <button className="mm-excerpt-picker" aria-haspopup="dialog" data-active={!!excerptFilter} onClick={e=>props.onPickExcerpt?.(e.currentTarget)}>
          <ListFilter size={11} aria-hidden="true" focusable="false"/>{excerptFilter?t("摘录筛选中","Filtering excerpts"):t("摘录","Excerpts")}
        </button>
        {excerptFilter&&<button className="mm-excerpt-clear" onClick={()=>{setFocusBranch(null);excerptFilter.disable();}} title={t("清除摘录筛选","Clear excerpt filter")} aria-label={t("清除摘录筛选","Clear excerpt filter")}>
          <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true" focusable="false">
            <path fill="currentColor" fillRule="evenodd" d="M6 0a6 6 0 1 0 0 12A6 6 0 1 0 6 0ZM3.2 4l.8-.8 2 2 2-2 .8.8-2 2 2 2-.8.8-2-2-2 2-.8-.8 2-2Z"/>
          </svg>
        </button>}
      </div><i className="mm-toolbar-divider" aria-hidden="true"/></>}
      {props.onOpenTocImport&&<><button type="button" data-control-id="mindmap.toolbar.tocImport" title={t("从文档目录一键生成思维导图框架","Generate mind map framework from document contents")} aria-label={t("目录导图","TOC to Map")} onClick={props.onOpenTocImport}><ListTree size={14} aria-hidden="true" focusable="false"/><span>{t("目录导图","TOC→Map")}</span></button><i className="mm-toolbar-divider" aria-hidden="true"/></>}
      <button aria-label={t("同级","Topic")} onClick={()=>add(false)}><MapToolbarGlyph kind="topic"/><span>{t("同级","Topic")}</span></button>
      <button aria-label={t("子主题","Subtopic")} onClick={()=>add(true)}><MapToolbarGlyph kind="subtopic"/><span>{t("子主题","Subtopic")}</span></button>
      <div className="mm-toolbar-history"><i className="mm-toolbar-divider" aria-hidden="true"/><button aria-label={t("撤销","Undo")} title={historyTitle(false)??t("撤销","Undo")} disabled={!canUndo} onClick={()=>void undoRedo(false).catch(reportHistoryError)}><MapToolbarGlyph kind="undo"/></button><button aria-label={t("重做","Redo")} title={historyTitle(true)??t("重做","Redo")} disabled={!canRedo} onClick={()=>void undoRedo(true).catch(reportHistoryError)}><MapToolbarGlyph kind="redo"/></button></div>
      {mode==="map"&&<div className="mm-toolbar-annotations">
        <i className="mm-toolbar-divider" aria-hidden="true"/>
        <button aria-label={t("联系","Relationship")} title={t("联系","Relationship")} aria-pressed={!!pendingRelationship} disabled={!selected&&!pendingRelationship} onClick={startToolbarRelationship}><MapToolbarGlyph kind="relationship"/></button>
        <button aria-label={t("概要","Summary")} title={t("概要","Summary")} disabled={!selected} onClick={()=>createToolbarAnnotation("summary")}><MapToolbarGlyph kind="summary"/></button>
        <button aria-label={t("外框","Boundary")} title={t("外框","Boundary")} disabled={!selected} onClick={()=>createToolbarAnnotation("boundary")}><MapToolbarGlyph kind="boundary"/></button>
        <button aria-label={t("标注","Callout")} title={t("标注","Callout")} disabled={!selected} onClick={()=>createToolbarAnnotation("callout")}><MapToolbarGlyph kind="callout"/></button>
        <button data-mm-insert-trigger="true" aria-label={t("插入","Insert")} title={t("插入","Insert")} aria-expanded={detail==="insert"} onClick={()=>setDetail(detail==="insert"?null:"insert")}><MapToolbarGlyph kind="insert"/></button>
      </div>}<i className="mm-spacer"/>
      {props.onSwapPanes&&<button aria-label={t("交换分栏","Swap panes")} onClick={props.onSwapPanes}><ArrowLeftRight size={15}/></button>}
      {focusBranch&&<button onClick={()=>setFocusBranch(null)}>{t("退出聚焦","Exit focus")}</button>}
      {zen&&<button onClick={()=>setZen(false)}>{t("退出禅模式","Exit Zen")}</button>}
      <button ref={moreButton} data-study-graph-trigger={props.studySetId?"more":undefined} aria-label={t("更多","More")} aria-expanded={menu||!!studyPanel} onClick={()=>{
        if(studyPanel&&document.querySelector('[data-study-graph-panel][aria-busy="true"]'))return;
        setStudyPanel(null);setMenu(!menu);
      }}><CircleEllipsis size={15}/></button>
      <button aria-label={t("查找主题","Find topics")} onClick={()=>{if(search)closeSearch();else setSearch(true);}}><Search size={15}/></button>
      {(mode==="map"||mode==="code")&&<div className="mm-toolbar-markers"><button aria-label={t("图标与贴纸","Icons and stickers")} title={t("图标与贴纸","Icons and stickers")} aria-expanded={detail==="marker"} onClick={()=>setDetail(detail==="marker"?null:"marker")}><MapToolbarGlyph kind="sticker"/></button></div>}
      <button aria-label={t("格式检查器","Format inspector")} aria-pressed={showInspector} onClick={()=>{
        if (!showInspector && (mode === "outline" || mode === "tasks")) {
          void setMode("map").then(ok => { if (ok) setPanel(true); });
          return;
        }
        setPanel(!showInspector);
      }}><PanelRight size={15}/></button>
    </header>
    <div className="mm-workspace-rule" aria-hidden="true"/>
    {menu&&<><div className="mm-dismiss" onClick={()=>setMenu(false)}/><div ref={moreMenu} className="mm-menu mm-more-menu sp-popover">
      <ReaderPopoverMenu
        minWidth={220}
        onClose={()=>setMenu(false)}
        sections={[
          {
            id: "history",
            title: t("编辑历史", "History"),
            items: [
              { id: "undo", title: t("撤销", "Undo"), icon: "undo", shortcut: platform === "macos" ? "⌘Z" : "Ctrl+Z", disabled: !canUndo, onClick: () => { void undoRedo(false).catch(reportHistoryError); } },
              { id: "redo", title: t("重做", "Redo"), icon: "redo", shortcut: platform === "macos" ? "⇧⌘Z" : "Ctrl+Shift+Z", disabled: !canRedo, onClick: () => { void undoRedo(true).catch(reportHistoryError); } },
            ],
          },
          ...(props.studySetId && mode === "map" ? [{
            id: "study-map",
            title: t("学习集脑图", "Study Mind Map"),
            items: [
              ...(props.onOpenTocImport ? [{ id: "toc-import", title: t("从目录一键生成脑图框架…", "Generate map from contents…"), icon: "contents" as const, onClick: () => props.onOpenTocImport?.() }] : []),
              { id: "hierarchy", title: t("脑图层级…", "Map hierarchy…"), icon: "mindMapTree" as const, keepOpen: true, onClick: () => showStudyPanel("mindmap-hierarchy-panel") },
              { id: "options", title: t("脑图选项…", "Map options…"), icon: "gear" as const, keepOpen: true, onClick: () => showStudyPanel("mindmap-options-panel") },
              { id: "quick-card", title: t("快速编辑卡片…", "Quick edit card…"), icon: "pen" as const, disabled: !selected, keepOpen: true, onClick: () => { if (selected) void openStudyRecord("mindmap-node-editor", selected.id).catch(e => setError(String(e))); } },
              ...sheet.relationships.filter(r => !ids.length || ids.includes(r.source) || ids.includes(r.target)).map(r => ({
                id: "rel-" + r.id,
                title: t("编辑连线", "Edit link") + " · " + (r.title || byId.get(r.target)?.topic.title || r.id),
                icon: "crossLink" as const,
                keepOpen: true,
                onClick: () => void openStudyRecord("mindmap-cross-link-editor", r.id).catch(e => setError(String(e))),
              })),
              ...sheet.boundaries.filter(b => !ids.length || !b.topics.length || b.topics.some(id => ids.includes(id))).map(b => ({
                id: "bnd-" + b.id,
                title: t("编辑外框", "Edit frame") + " · " + (b.title || b.id),
                icon: "focus" as const,
                keepOpen: true,
                onClick: () => void openStudyRecord("mindmap-frame-editor", b.id).catch(e => setError(String(e))),
              })),
            ],
          }] : []),
          {
            id: "topic-actions",
            title: t("主题与批注", "Topics & Annotations"),
            items: [
              { id: "rel", title: t("联系", "Relationship"), icon: "crossLink", disabled: !selected && !pendingRelationship, onClick: () => {
                if (mode === "outline" || mode === "tasks") {
                  pendingRelOnMapRef.current = true;
                  void setMode("map").then(ok => { if (!ok) pendingRelOnMapRef.current = false; });
                  return;
                }
                startToolbarRelationship();
              } },
              { id: "sum", title: t("概要", "Summary"), icon: "outline", disabled: !selected, onClick: () => createToolbarAnnotation("summary") },
              { id: "bnd", title: t("外框", "Boundary"), icon: "focus", disabled: !selected, onClick: () => createToolbarAnnotation("boundary") },
              { id: "call", title: t("标注", "Callout"), icon: "comment", disabled: !selected, onClick: () => createToolbarAnnotation("callout") },
              { id: "annotations", title: t("管理外框、概要与联系…", "Manage boundaries, summaries & links…"), icon: "crossLink", onClick: () => setAnnotations("boundaries") },
              { id: "details", title: t("主题详情…", "Topic details…"), icon: "comment", disabled: !selected, onClick: () => void topicDetails.open("notes") },
              { id: "boundary-details", title: t("外框详情…", "Boundary details…"), icon: "focus", disabled: !canShowBoundaryDetails, onClick: () => void topicDetails.open("boundaries", true) },
              { id: "insert", title: t("插入…", "Insert…"), icon: "plus", onClick: () => setDetail("insert") },
              { id: "markers", title: t("图标与贴纸…", "Icons & stickers…"), icon: "appearance", onClick: () => setDetail("marker") },
              { id: "templates", title: t("模板库…", "Templates…"), icon: "grid", onClick: () => setDetail("gallery") },
              { id: "child-map", title: t("打开或创建子脑图", "Open or create child map"), icon: "childMap", disabled: !selected, onClick: openChildMap },
              { id: "floating", title: t("添加浮动主题", "Add floating topic"), icon: "addChild", onClick: () => addFloatingAt({ x: (liveLayout?.boundsMaxX ?? 0) + 36, y: liveLayout?.boundsMinY ?? 0 }) },
              { id: "merge", title: t("合并来源卡片", "Merge source cards"), icon: "copy", disabled: !mergeable, onClick: () => void mergeSelection() },
              { id: "delete", title: t("删除选中主题", "Delete selected topics"), icon: "trash", destructive: true, disabled: mode==="outline"?!outlineDelete.current:!canRemoveSelection(), onClick: deleteSelected },
            ],
          },
          {
            id: "view-modes",
            title: t("视图与演说", "View & Presentation"),
            items: [
              { id: "filter", title: t("筛选主题", "Filter topics"), icon: "search", selected: mapFilter.active, onClick: () => setFilterOpen(true) },
              { id: "grid", title: t("显示网格", "Grid"), icon: "grid", selected: grid, toggle: true, onClick: () => setGrid(!grid) },
              { id: "pitch", title: t("演说模式", "Present"), icon: "play", onClick: () => { void (async () => { if (detailHasDraft()) { setError(t("请先保存或关闭当前主题详情编辑", "Save or close the active topic details draft first")); return; } if (await flushCode()) setPitch(true); })(); } },
              { id: "zen", title: t("禅模式", "Zen mode"), icon: "immersive", shortcut: platform === "macos" ? "⌥⌘Z" : "Ctrl+Alt+Z", selected: zen, toggle: true, onClick: () => { setZen(!zen); (canvasVisible?canvas.current:host.current)?.focus({preventScroll:true}); } },
            ],
          },
        ] as PopoverMenuSection[]}
      />
    </div></>}
    {search&&<div className="mm-searchbox"><div><Search size={14}/><input autoFocus placeholder={t("查找主题、笔记、标签","Find topics, notes, tags")} value={query} onChange={e=>setQuery(e.target.value)} onKeyDown={e=>{if(!e.nativeEvent.isComposing&&e.key==="Escape")closeSearch();}}/><button aria-label={t("关闭","Close")} onClick={closeSearch}><X size={14}/></button></div><section>{matches.map(r=><button key={r.topic.id} onClick={()=>{locate(r.topic.id);closeSearch();}}>{r.topic.title}</button>)}{!matches.length&&t("没有匹配主题","No matches")}</section></div>}
    {error&&<div className="mm-error" role="alert">{error}<button onClick={()=>setError("")}>{t("关闭","Dismiss")}</button></div>}
    <div className="mm-body">
      <div className="mm-content">
      {mode==="code"&&<LiveCodeSplit key={sheet.id} studyStorage={storage} ref={code} sheet={sheet} workbook={book.current} selectedTopicId={selected?.id??null} canonicalSheet={canonicalSheet} onHistory={undoRedo} onSheetFromCode={commitCodeSheet} onToggleInspector={()=>setPanel(!showInspector)}/>}
      {(mode==="map"||mode==="code")&&<div className="mm-surface" data-relationship-pending={!!pendingRelationship}>
        {layoutError?<div className="mm-empty" role="alert">{layoutError}<button onClick={()=>retry(v=>v+1)}>{t("重试","Retry")}</button></div>:!liveLayout?<div className="mm-empty" role="status">{t("正在布局…","Laying out map…")}</div>:
        <MindMapCanvas sheet={layoutSheet??sheet} takeCenterRequest={takeCenterRequest} indexedTopics={indexedTopics} resources={book.current.resources} layout={liveLayout} layoutReady={measuredSheet.current===sheet&&measuredProjection.current===layoutSheet&&measuredAppearance.current===layoutAppearanceKey} isDark={dark} lang={language} selectedTopicId={selected?.id??null} selectedTopicIds={ids} onSelectionChange={selectCanvasTopics} onSelectTopic={id=>selectCanvasTopics(id?[id]:[])}
          cameraRef={camera} showGrid={grid} zen={zen} onExitZen={()=>setZen(false)} searchQuery={query} focused={!!focusBranch} focusTopicId={focusBranch} studyMode={!!props.studySetId} onRelationshipShortcut={performRelationshipShortcut} onToggleFocus={()=>void toggleFocus()} onFocusSelection={()=>void toggleFocus(true)} filterIds={visibleIds} excerptMatches={display.raw} onClearFilter={()=>{if(excerptFilter)excerptFilter.disable();else mapFilter.reset();setFocusBranch(null);}} inspectorInset={showInspector && floatingInspector?284:0} canvasRefOut={canvas}
          onAddFloatingAt={addFloatingAt} skeletons={skeletons} onAnnotationSelectionChange={setCanvasAnnotation}
          nodeMenuActions={{...clipboardActions,duplicate:()=>void graphActions.duplicate(),copyStyle:()=>void graphActions.copyStyle(),
            pasteStyle:graphActions.canPasteStyle?()=>void graphActions.pasteStyle():undefined,resetStyle:()=>void graphActions.resetStyle(),
            expandSubtree:()=>void graphActions.expandSubtree(),collapseSubtree:()=>void graphActions.collapseSubtree(),
            expandAll:()=>void graphActions.expandAll(),collapseAll:()=>void graphActions.collapseAll(),
            detachFloating:()=>void graphActions.detachFloating(),newSheetFromBranch:()=>void graphActions.newSheetFromBranch(),
            sortSubtopics:order=>void graphActions.sortSubtopics(order),structure:value=>void graphActions.structure(value),
            copyAs:{markdown:()=>void graphActions.copyAs("markdown"),mermaid:()=>void graphActions.copyAs("mermaid"),png:()=>void graphActions.copyAs("png"),svg:()=>void graphActions.copyAs("svg")},
            callout:()=>createToolbarAnnotation("callout"),notes:()=>setDetail("notes"),labels:()=>setDetail("details"),link:()=>setDetail("links"),task:()=>void topicDetails.open("task")}}
          onContextMenuOpen={cancelRelationship} onCancelTool={cancelRelationship} onRenameAnnotation={renameAnnotation} onDeleteAnnotation={deleteAnnotation} onRelationshipAction={changeRelationship} onRelationshipDrag={commitRelationshipDrag} onCalloutDrag={commitCalloutDrag} onResetCalloutPosition={resetCalloutPosition} onRenameTopic={renameTopic} editTopicID={initialTopicID} onTopicEditFinished={finishInitialTopicEdit}
          onToggleCollapse={id=>patch(id,n=>{n.collapsed=!n.collapsed;},["折叠／展开分支","Fold / Unfold Branch"])}
          onResizeTopic={(id,width)=>patch(id,n=>{n.style.fixedWidth=width;})} onMoveFloating={moveFloating} onResizeImage={resizeImage} onBranchClipboard={branchClipboard}
          onReparentTopic={(id,parent)=>edit(s=>moveTopic(s,id,parent),["移动主题","Move Topic"])} onReorderTopic={(id,anchor,placement)=>edit(s=>reorderTopic(s,id,anchor,placement),["调整主题顺序","Reorder Topic"])} onJumpSource={props.onJumpSource?jump:undefined}
          onToggleTask={(id,p)=>edit(s=>editTask(s,id,{progress:p}))}
          onAddChild={id=>add(true,id)} onAddSibling={()=>add(false)} onAddSiblingBefore={()=>add(false,undefined,true)} onAddParent={addParent} onToggleBold={toggleBold} onToggleDescendantCollapse={toggleDescendants} onDeleteTopic={deleteSelected}
          onAddBoundary={()=>createToolbarAnnotation("boundary")} onAddSummary={()=>createToolbarAnnotation("summary")} onAddRelationship={startToolbarRelationship}/>}
        {mode==="map"&&!pitch&&!zen&&props.onOpenTocImport&&props.tocImportDocTitle&&sheet.root.children.length===0&&sheet.floating.length===0&&(
          <button type="button" className="mm-empty-toc-cta" data-control-id="mindmap.empty.tocImport" onClick={props.onOpenTocImport}>
            <Sparkles size={14} aria-hidden="true"/>
            <span>{t("从《","Generate mind map from “")}{props.tocImportDocTitle}{t("》目录一键生成脑图框架","” contents")}</span>
          </button>
        )}
      </div>}
      {mode==="outline"&&<OutlineView key={sheet.id} sheet={sheet} selectedTopicIds={ids} deleteRef={outlineDelete}
        clipboardOwner={{...graphActionOwner,active:()=>mapActive()&&!useAexusStore.getState().headlessHost}}
        displaySheet={display.raw?layoutSheet:undefined} onHiddenEdit={excerptFilter?.disable} studySetId={props.studySetId} allSheets={book.current.sheets} focusId={focusBranch} onNavigateSheet={navigateStudySheet} onEditAll={fn=>mutate(w=>fn(w.sheets))} onSelectMany={list=>select(list,sheet,"projection")} selectedTopicId={selected?.id??null} onSelect={(id,origin)=>select([id],undefined,origin)} onRename={(id,title)=>patch(id,n=>{n.title=title;})} onAddChild={id=>add(true,id)} onToggleCollapse={id=>patch(id,n=>{n.collapsed=!n.collapsed;})} onEdit={edit} onShowMap={showMap} onJumpSource={props.onJumpSource?jump:undefined}/>}
      {mode==="tasks"&&<TaskBoardView key={sheet.id} sheet={sheet} selectedTopicId={selected?.id} onEdit={edit} onToggleTask={(id,p)=>edit(s=>editTask(s,id,{progress:p}))} onShowMap={showMap}/>}
      </div>
      {showInspector&&<Suspense fallback={floatingInspector?null:
        <div aria-hidden="true" style={{flex:"0 0 280px",background:"var(--card-elevated)"}}/>}>
        <FormatInspector key={panelEpoch} initialTab={inspectorTab} sheet={sheet} darkAdaptationRequested={adaptLayout} layout={liveLayout} selectedTopics={selectedTopics} selectedAnnotation={canvasAnnotation} onUpdateAnnotation={updateAnnotation} onDeleteAnnotation={deleteAnnotation} floating={floatingInspector} onSetStructure={setStructure}
          onUpdateTopics={(ids,partial)=>patch(ids,(n,s)=>applyTopicPartial(s,n,partial),undefined,sheet.id)}
          onUpdateTopicStyles={(ids,partial)=>patch(ids,n=>Object.assign(n.style,partial),undefined,sheet.id)}
          onUpdateSheet={partial=>{if(activeSelection.current.sheetId===sheet.id)edit(s=>Object.assign(s,partial));}} onFitMap={()=>camera.current?.fit()}/>
      </Suspense>}
      {props.studySetId&&studyPanel&&<StudyGraphOptionsHost workspaceHost={host} panel={studyPanel} study={props.studySetId} book={book.current} sheet={sheet} selectedIds={ids} mode={mode} grid={grid} focus={focusBranch}
        onGrid={()=>setGrid(v=>!v)} onPanel={setStudyPanel} onClose={()=>setStudyPanel(null)}
        onNavigate={navigateStudySheet} onExitFocus={()=>setFocusBranch(null)}
        onApply={async(before,plan)=>{
          if(plan.workbook!==before&&!await applyLiveWorkbook(before,plan.workbook,props.revision?.()??null))return false;
          const dest=plan.workbook.sheets.find(s=>s.id===plan.sheetId);
          if(!dest)return false;
          select(plan.ids,dest,"projection");return true;
        }}
        onLayout={setStudyGraphLayout}/>}
      {props.studySetId&&studyRecord&&studyRecord.sheetID===sheet.id&&canvasVisible&&<StudyMapRecordEditor key={studyRecord.scene+studyRecord.id} study={props.studySetId} target={studyRecord} book={book.current}
        save={(before,next)=>applyLiveWorkbook(before,next,props.revision?.()??null)} anchor={()=>studyAnchor(studyRecord.scene,studyRecord.id)} close={()=>setStudyRecord(null)} showCard={openCard}/>}
      {filterOpen&&<MapFilter studyScene={!!props.studySetId} filter={mapFilter} onClose={()=>setFilterOpen(false)}/>}
      {detail&&detail!=="insert"&&detail!=="welcome"&&detail!=="gallery"&&<TopicDetailPanel ref={detailRef} key={sheet.id+"."+String(selected?.id)} detail={detail} sheetId={sheet.id} topic={selected} resources={book.current.resources} update={(partial,targetId,targetSheetId)=>{const id=targetId??selected?.id;if(id)patch(id,(n,s)=>applyTopicPartial(s,n,partial),["编辑主题","Edit Topic"],targetSheetId);}} linkTargets={linkTargets} onFollowTopic={id=>{setDetail(null);locate(id);}} onClose={()=>setDetail(null)}/>}
      {detail==="insert"&&<><div className="mm-dismiss" onClick={()=>setDetail(null)}/><MapInsertPanel hasTopic={!!selected} onClose={()=>setDetail(null)} detail={key=>{if(key==="task"||key==="media")void topicDetails.open(key);else setDetail(key);}} annotation={key=>{setDetail(null);if(key==="relationships")startToolbarRelationship();else createToolbarAnnotation(key==="boundaries"?"boundary":"summary");}} callout={()=>{setDetail(null);createToolbarAnnotation("callout");}} float={()=>{setDetail(null);const vp=camera.current?.telemetry();addFloatingAt(vp?{x:(vp.width/2-vp.pan.x)/vp.zoom,y:(vp.height/2-vp.pan.y)/vp.zoom}:{x:0,y:0});}}/></>}
      {annotations&&<MapAnnotations sheet={sheet} selectedIds={ids} initialGroup={annotations} initialItemId={annotationItem} onEdit={edit} onClose={()=>setAnnotations(null)}/>}
    </div>
    <div className="mm-workspace-rule" aria-hidden="true"/>
    <WorkbookSheetsBar book={book.current} activeSheetId={sheet.id} topicCount={rows.length} wordCount={wordCount}
      listOpen={sheetMenu} onListOpen={setSheetMenu} onSelect={changeSheet} onAdd={addSheet} commitInput={()=>commitLiveInput(true)} onError={setError}
      applyPlan={async(before,next,activeSheetId)=>{
        const target=next.sheets.find(s=>s.id===activeSheetId);if(!target)return false;
        if(!await applyLiveWorkbook(before,next,props.revision?.()??null))return false;
        if(activeSelection.current.sheetId!==target.id)select([target.root.id],target);
        return true;
      }}/>
    {(detail==="welcome"||detail==="gallery")&&<MapTemplateGallery key={detail} variant={detail} onChoose={chooseTemplate} onClose={()=>setDetail(null)}/>}
    {topicDetails.view}
    {pitch&&<PresentationView key={panelEpoch} initialNotes={pitchNotes} sheet={sheet} initialId={selected?.id} onExit={()=>setPitch(false)}/>}
  </div>;
});

export const MindMapWorkspace=forwardRef<MindMapWorkspaceHandle,HostProps & {studySetId:string}>(function MindMapWorkspace(props,ref){
  const t=useText(),dbPath=useAexusStore(state=>state.dbPath);
  const session=studySession(props.studySetId);
  const state=useSyncExternalStore(session.subscribe,session.snapshot);
  const waiting=useRef<PresentationRequest|null>(null);
  useLayoutEffect(()=>{
    const capture=(event:WindowEventMap["aexus-presentation"])=>{
      const req=event.detail;if(!isMapRequest(req)||(req.studySetID&&req.studySetID!==props.studySetId)||session.snapshot().book)return;
      if(waiting.current&&waiting.current.id!==req.id)finishPresentation(waiting.current,false,"Request superseded");
      waiting.current=req;
    };
    window.addEventListener("aexus-presentation",capture);
    return()=>{window.removeEventListener("aexus-presentation",capture);if(waiting.current)finishPresentation(waiting.current,false,"Editor closed");waiting.current=null;};
  },[props.studySetId,session]);
  useEffect(()=>{if(!waiting.current||(!state.book&&!state.error))return;const req=waiting.current;waiting.current=null;
    if(state.book)window.dispatchEvent(new CustomEvent("aexus-presentation",{detail:req}));
    else finishPresentation(req,false,state.error);
  },[state.book,state.error]);
  useEffect(()=>{if(!session.snapshot().dirty)void session.load();},[session]);
  return <div className="mm-host">
    <WorkbookRecovery session={session}/>
    {state.book?<WorkbookEditor key={JSON.stringify([dbPath,props.studySetId])} {...props} workbook={state.book} studyStorage={session} onChange={session.setBook} isDirty={()=>session.snapshot().dirty} revision={()=>session.snapshot().revision} flushStorage={session.flush} readCanonicalPublication={session.canonicalPublication} applyStorageResult={session.applyReplacementResult} readLayoutStorage={session.refreshLayout} reloadStorage={async()=>await session.load()?session.snapshot().book:null} ref={ref}/>:!state.error&&<p className="mm-empty" role="status">{t("正在读取工作簿…","Loading workbook…")}</p>}
  </div>;
});
