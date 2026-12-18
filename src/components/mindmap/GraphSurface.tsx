import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ClipboardEvent, KeyboardEvent, MutableRefObject, PointerEvent } from "react";
import { GraphCanvasControls } from "./GraphCanvasControls";
import { GraphContextMenu } from "./GraphContextMenu";
import { buildGraphNodeNativeMenu, GraphNodeContextMenu, type GraphNodeMenuActions } from "./GraphNodeContextMenu";
import { canUseNativeContextMenu, showNativeContextMenu, type NativeMenuSpec } from "../../api/nativeContextMenu";
import { annotationHit, annotationEditorRect, annotationVisible, type GraphAnnotationHit } from "./GraphAnnotationHit";
import { calloutAt as hitCallout } from "./GraphCalloutGeometry";
import { invalidateCalloutTextCache } from "./GraphCalloutPaint";
import { GraphAnnotationEditor } from "./GraphAnnotationEditor";
import { annotationEditorColors } from "./GraphAnnotationSelection";
import { useGraphAnnotationInteraction } from "./useGraphAnnotationInteraction";
import { GraphTopicDetails } from "./GraphTopicDetails";
import { useTopicImages } from "./useTopicImages";
import { useGraphDragMotion } from "./useGraphDragMotion";
import { useGraphKeyboardNavigation } from "./GraphKeyboardNavigation";
import { useGraphRelationshipDrag, type GraphRelationshipDragCommit } from "./useGraphRelationshipDrag";
import { useGraphCalloutDrag, type GraphCalloutDragCommit } from "./useGraphCalloutDrag";
import { createGraphFrame, startGraphSurfaceRenderer, type GraphSurfacePaintRecord } from "./GraphSurfaceRenderer";
import type { DropTarget } from "./GraphSurfaceTransient";
import type { LayoutNode, Sheet, SheetLayout, SkeletonDescriptor, Topic } from "../../types/aexus";
import { between, buildIndex, clampZoom, collapseHandle, withBadgeCounts, widthHandles, resizedWidth, compareTopicLayers, contains, quickAddRect, filterLayout, fitCamera, intersects, sceneBounds, screen, stops, world, MAX_ZOOM, MIN_ZOOM, type Box, type Camera, type Point } from "./GraphSurfaceGeometry";
import { detailBadges, taskPoint, type HoverBadge } from "./GraphSurfacePaint";
import { topicIndex } from "./MapLayoutResources";
import { entries } from "./workbookEditing";
import { topicHasSource } from "./SourceMerge";
import { resolveCanvasPaint } from "./GraphSurfacePalette";
import { imageCorners, placedImage, resizedImage } from "./GraphSurfaceImages";
import { applyCanvasWheel, benchmarkCanvasFrames, inspectCanvasGeometry, performCanvasLive, type CanvasBenchmark, type CanvasBenchmarkOptions, type CanvasKeys, type CanvasLiveAction, type CanvasLiveState, type CanvasSceneGeometry } from "./MapCanvasLive";
import { StandaloneOwnerContext } from "../../store/standaloneOwner";
import { hasInputFocus, hasModalFocus } from "../../store/desktopCommands";
import { useAexusStore } from "../../store/useAexusStore";
import { hasPrimaryModifier } from "../common/ShortcutCatalog";
import { frameOpacity, frameTransition, GraphSurfaceMotion } from "./GraphSurfaceMotion";
import { drawMapMarker } from "./GraphSurfaceMarkers";
import type { BranchClipboard, BranchOperation } from "./GraphSurfaceClipboard";
import "./GraphSurface.css";

function LegendGlyph({ id }: { id: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const c = ref.current;
    if (!c) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    c.width = Math.round(16 * dpr);
    c.height = Math.round(16 * dpr);
    const ctx = c.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, 16, 16);
    drawMapMarker(ctx, id, 0, 0, 16);
  }, [id]);
  return <canvas ref={ref} width={16} height={16} style={{ width: 16, height: 16 }} aria-hidden="true" />;
}

export interface GraphCameraHandle {
  telemetry():CanvasLiveState & {zoom:number;pan:Point;width:number;height:number;visibleNodeIDs:string[];
    paintedSelection:{sheetID:string;selectedNodeIDs:string[];visibleSelectedNodeIDs:string[]}|null};
  canvasAction(action:CanvasLiveAction,argv:readonly string[],signal?:AbortSignal):Promise<CanvasLiveState>;
  sceneGeometry():CanvasSceneGeometry;
  replayLayoutFrames():{layout:SheetLayout;targetLayout:SheetLayout;images:Record<string,Box>};
  branchClipboard(operation:BranchOperation,clipboard:BranchClipboard):void;
  revokeEditor():void;
  commitEditor():boolean;
  editingTopic():{sheetID:string;topicID:string}|null;
  hasPendingInput():boolean;
  motion:{begin():Record<string,number>;end():Record<string,number>;tick(time:number,draw?:boolean):Record<string,unknown>;state():Record<string,number>;decorations():ReturnType<GraphSurfaceMotion["decorations"]>};
  hoverDamage():{sequence:number;fullView:number;rectCount:number;totalArea:number;canvasArea:number};
  benchmarkRender(samples:number,signal?:AbortSignal,options?:CanvasBenchmarkOptions):Promise<CanvasBenchmark>;
  setMinimap(open:boolean):void;
  fit():void;
  center(id?:string):boolean;
  zoomTo(scale:number):void;
}

export interface GraphSurfaceProps {
  resources?:Record<string,string>;
  indexedTopics?:Map<string,Topic>;
  cameraRef?:MutableRefObject<GraphCameraHandle|null>;
  takeCenterRequest?:(sheetID:string,topicID:string)=>boolean;
  sheet:Sheet;
  layout:SheetLayout|null;
  layoutReady?:boolean;
  selectedTopicId:string|null;
  selectedTopicIds?:string[];
  isDark:boolean;
  readOnly?:boolean;
  filterIds?:ReadonlySet<string>|null;
  /** Direct excerpt matches. The displayed filterIds also include ancestors and branch focus. */
  excerptMatches?:ReadonlySet<string>|null;
  onClearFilter?:()=>void;
  inspectorInset?:number;
  lang?:"zh"|"en";
  showGrid?:boolean;
  zen?:boolean;
  onExitZen?:()=>void;
  focused?:boolean;
  focusTopicId?:string|null;
  studyMode?:boolean;
  onRelationshipShortcut?:(key:"l"|"r",source:"dom"|"live")=>boolean;
  onToggleFocus?:()=>void;
  onFocusSelection?:()=>void;
  searchQuery?:string;
  onSelectTopic:(id:string|null)=>void;
  onSelectionChange?:(ids:string[],origin?:"recorded"|"projection")=>void;
  onRenameTopic:(id:string,title:string,original?:string,sheetID?:string)=>void;
  editTopicID?:string|null;
  onTopicEditFinished?:(id:string,save:boolean)=>void;
  onToggleCollapse:(id:string)=>void;
  onContextMenuOpen?:()=>void;
  onCancelTool?:()=>boolean;
  onRenameAnnotation?:(annotation:GraphAnnotationHit,value:string,original?:string,sheetID?:string)=>void;
  onAnnotationSelectionChange?:(annotation:GraphAnnotationHit|null)=>void;
  nodeMenuActions?:GraphNodeMenuActions;
  skeletons?:readonly SkeletonDescriptor[];
  onDeleteAnnotation?:(annotation:GraphAnnotationHit)=>void;
  onRelationshipAction?:(id:string,action:"reverse"|"reset")=>void;
  onRelationshipDrag?:(change:GraphRelationshipDragCommit)=>void;
  onCalloutDrag?:(change:GraphCalloutDragCommit)=>void;
  onResetCalloutPosition?:(id:string)=>void;
  onJumpSource?:(id:string,anchor?:DOMRect)=>void;
  onReparentTopic?:(id:string,parent:string)=>void;
  onReorderTopic?:(id:string,anchorId:string,placement:"before"|"after")=>void;
  onMoveFloating?:(id:string,position:Point)=>void;
  onToggleTask?:(id:string,progress:number)=>void;
  onResizeTopic?:(id:string,width:number|null)=>void;
  onResizeImage?:(id:string,width:number,height:number)=>void;
  onBranchClipboard?:(operation:BranchOperation,clipboard:BranchClipboard)=>void;
  onAddChild?:(parentId?:string)=>void;
  onAddFloatingAt?:(position:Point)=>void;
  onAddSibling?:()=>void;
  onAddSiblingBefore?:()=>void;
  onAddParent?:()=>void;
  onToggleBold?:()=>void;
  onToggleDescendantCollapse?:(id:string)=>void;
  onDeleteTopic?:()=>void;
  onAddBoundary?:()=>void;
  onAddSummary?:()=>void;
  onAddRelationship?:()=>void;
  canvasRefOut?:MutableRefObject<HTMLCanvasElement|null>;
}
type TopicEdit={id:string;text:string;original:string;sheetID:string};
type ContextTarget=GraphAnnotationHit|{kind:"topic";id:string};
type ContextMenuState={point:Point;worldPoint:Point;target:ContextTarget|null;sheetID:string;selection:string[]};
type Gesture = {
  mode:"pan"|"topic"|"marquee"|"resize"|"image"|"relationship"|"callout";
  image?:{rect:Box;corner:number;sheet:Sheet};
  pointer:number; start:Point; at:Point; camera:Camera; offset?:Point;
  id?:string; leftEdge?:boolean; moved:boolean; secondary?:boolean;
};
const startCamera:Camera={x:0,y:0,scale:1};
const POINTER_DRAG_THRESHOLD=3;
const SECONDARY_PAN_THRESHOLD=4;
const emptyNodes:LayoutNode[]=[];

const MinimapNodes=memo(function MinimapNodes({nodes}:{nodes:readonly LayoutNode[]}) {
  return <>{nodes.map(node=><rect key={node.id} x={node.x} y={node.y} width={node.width} height={node.height}
    rx={5} fill={node.effectiveFill} stroke={node.effectiveBorder} strokeWidth={1}/>)}</>;
});

function sameTopicIDs(previous:ReadonlySet<string>|null,ids:ReadonlySet<string>):boolean {
  if(previous===ids)return true;
  if(!previous||previous.size!==ids.size)return false;
  for(const id of ids)if(!previous.has(id))return false;
  return true;
}

export function GraphSurface(props:GraphSurfaceProps) {
  const scope=useContext(StandaloneOwnerContext);
  const {sheet,selectedTopicId,isDark,inspectorInset=0,readOnly=false}=props;
  const wholeLayout=props.layout?.sheetId===sheet.id?props.layout:null;
  // Excerpt projections unfold ancestors for navigation. Reorders still use the workbook topology.
  const sharedTopics=props.excerptMatches==null?props.indexedTopics:undefined;
  const topics=useMemo(()=>sharedTopics??topicIndex(sheet),[sharedTopics,sheet]);
  const layout=useMemo(()=>withBadgeCounts(filterLayout(wholeLayout,sheet,props.filterIds),topics),[wholeLayout,sheet,props.filterIds,topics]);
  const nodes=layout?.nodes??emptyNodes;
  const index=useMemo(()=>buildIndex(nodes),[nodes]);
  const modelTopics=props.indexedTopics??topics;
  const dimmed=useMemo(()=>{
    const fold=(s:string)=>s.normalize("NFD").replace(/\p{M}/gu,"").toLocaleLowerCase();
    const q=fold(props.searchQuery??"");if(!q)return null;
    const ids=new Set<string>();for(const n of nodes){const t=topics.get(n.id);if(!t)continue;
      if(![n.title,t.notes,t.callout,t.link,...t.labels,...t.markers].some(v=>typeof v==="string"&&fold(v).includes(q)))ids.add(n.id);
    }return ids;
  },[props.searchQuery,nodes,topics]);
  const searchMatches=useMemo(()=>dimmed?new Set(nodes.filter(node=>!dimmed.has(node.id)).map(node=>node.id)):null,[dimmed,nodes]);
  const {images,mediaReady}=useTopicImages(sheet,props.resources,topics);
  const bounds=useMemo(()=>layout?sceneBounds(layout,sheet):null,[layout,sheet]);
  const canvas=useRef<HTMLCanvasElement>(null),host=useRef<HTMLDivElement>(null);
  const rootInput=useRef<HTMLTextAreaElement>(null),caretAtEnd=useRef(false);
  const spaceKey=useRef({down:false,panned:false});
  const camera=useRef<Camera>(startCamera);
  const [motion]=useState(()=>new GraphSurfaceMotion());
  const [frames]=useState(createGraphFrame),[moves]=useState(createGraphFrame);
  useLayoutEffect(()=>()=>{frames.cancel();moves.cancel();},[frames,moves]);
  const animateTo=useRef<{camera:Camera;duration:number}|null>(null),renderNow=useRef<(()=>void)|null>(null);
  const lastPaint=useRef<GraphSurfacePaintRecord|null>(null);
  const hitCache=useRef<{frame:SheetLayout;index:ReturnType<typeof buildIndex>}|null>(null);
  const rendered=useRef({sheet,topics:modelTopics,selection:[] as string[]});
  const clipboard=useRef<BranchClipboard>({});
  const [view,setView]=useState<Camera>(startCamera);
  const [size,setSize]=useState({width:0,height:0,dpr:1});
  const [paletteRev,setPaletteRev]=useState(0);
  const [mini,setMini]=useState(false),[zoomMenu,setZoomMenu]=useState(false);
  const [menu,setMenu]=useState<ContextMenuState|null>(null);
  const [detail,setDetail]=useState<string|null>(null);
  const [edit,setEdit]=useState<TopicEdit|null>(null);
  const editing=useRef<TopicEdit|null>(null),composing=useRef(false);
  const [hoverState,setHover]=useState<{id:string|null;badge:HoverBadge|null}>({id:null,badge:null}),hoverRef=useRef(hoverState);
  const {id:hover,badge:hoverBadge}=hoverState;
  const damage=useRef({sequence:0,fullView:0,rectCount:0,totalArea:0});
  const hoverRequests=useRef({full:false,rects:new Map<string,Box>()});
  const renderedScene=useRef<object|null>(null);
  const [gesture,setGesture]=useState<Gesture|null>(null);
  const drag=useRef<Gesture|null>(null);
  const [extra,setExtra]=useState<string[]>([]);
  const selected=useMemo(()=>{
    const ids=props.selectedTopicIds??(selectedTopicId&&extra.includes(selectedTopicId)?extra:[]);
    return new Set([...(selectedTopicId?[selectedTopicId]:[]),...ids].filter(id=>index.byId.has(id)));
  },[props.selectedTopicIds,selectedTopicId,extra,index]);
  const navigation=useGraphKeyboardNavigation({sheet,nodes,topics,selectedIds:selected,selectedId:selectedTopicId});
  const annotations=useGraphAnnotationInteraction({sheet,topics,topicSelectionCount:selected.size,readOnly,
    active:canInteract,clearTopics:()=>choose([]),focusCanvas:()=>canvas.current?.focus({preventScroll:true}),
    rename:props.onRenameAnnotation,remove:props.onDeleteAnnotation});
  const relationshipDrag=useGraphRelationshipDrag({sheet,layout,topics,
    selectedRelationshipId:annotations.selected?.kind==="relationship"?annotations.selected.id:null,readOnly,
    canAct:()=>canInteract()&&!composing.current,
    presentedLayout,
    hitTopic:point=>nodeAt(point)?.id??null,commit:props.onRelationshipDrag});
  const calloutDrag=useGraphCalloutDrag({sheet,layout,topics,readOnly,
    canAct:()=>canInteract()&&!composing.current,
    selectedCallout:()=>{const annotation=annotations.current();return annotation?.kind==="callout"?annotation.id:null;},
    presentedLayout,commit:props.onCalloutDrag});
  useLayoutEffect(()=>{if(gesture?.mode==="relationship"&&!relationshipDrag.preview)updateDrag(null);},[gesture?.mode,relationshipDrag.preview]);
  useLayoutEffect(()=>{if(gesture?.mode==="callout"&&!calloutDrag.preview)updateDrag(null);},[gesture?.mode,calloutDrag.preview]);
  useLayoutEffect(()=>{rendered.current={sheet,topics:modelTopics,selection:[...selected]};},[sheet,modelTopics,selected]);
  useLayoutEffect(()=>{props.onAnnotationSelectionChange?.(annotations.selected);},[annotations.selected,props.onAnnotationSelectionChange]);
  const usable=Math.max(1,size.width-Math.min(inspectorInset,Math.max(0,size.width-120)));
  const zh=props.lang ? props.lang==="zh" : !document.documentElement.lang.toLowerCase().startsWith("en");
  const tr=(cn:string,en:string)=>zh?cn:en;
  const changeCamera=useCallback((next:Camera,animate:boolean|number=false)=>{animateTo.current=animate?{camera:next,duration:typeof animate==="number"?animate:.26}:null;camera.current=next;setView(next);},[]);
  const manual=useRef(false);
  const frame=useRef({key:"",width:0,height:0});
  const zoomHUD=useRef<HTMLSpanElement>(null);
  function showZoom(){
    const el=zoomHUD.current;if(!el||matchMedia("(prefers-reduced-motion: reduce)").matches)return;
    const current=el.getAnimations()[0];
    if(current)current.currentTime=0;
    else el.animate([{opacity:1},{opacity:1,offset:670/850},{opacity:0}],850);
  }
  const zoomTo=useCallback((level:number,anchor:Point,animate=true)=>{
    const c=lastPaint.current?.view??camera.current,wp=world(anchor,c),scale=clampZoom(level);
    showZoom();
    manual.current=true;changeCamera({scale,x:anchor.x-wp.x*scale,y:anchor.y-wp.y*scale},animate);
  },[changeCamera]);
  const commandAnchor=()=>{
    const c=presentedCamera(),n=selectedTopicId?presentedIndex().byId.get(selectedTopicId):undefined;
    if(n){const p=screen({x:n.x+n.width/2,y:n.y+n.height/2},c);if(p.x>=20&&p.x<usable-20&&p.y>=20&&p.y<size.height-20)return p;}
    return {x:usable/2,y:size.height/2};
  };
  const step=(direction:number)=>{
    const scale=camera.current.scale;
    const dst=direction>0?(stops.find(n=>n>scale+.000001)??MAX_ZOOM):([...stops].reverse().find(n=>n<scale-.000001)??MIN_ZOOM);
    zoomTo(dst,commandAnchor());
  };
  const fit=()=>{if(bounds){showZoom();manual.current=false;changeCamera(fitCamera(bounds,usable,size.height,undefined),true);}};
  function centerOn(node:LayoutNode|undefined){
    if(!node){fit();return;}
    const topInset = Math.min(36, Math.max(12, size.height * 0.05));
    const bottomInset = Math.min(76, Math.max(24, size.height * 0.12));
    const usableH = Math.max(1, size.height - topInset - bottomInset);
    const currentScale = presentedCamera().scale;
    const scale = node.height * currentScale > usableH - 16
      ? clampZoom(Math.min(currentScale, Math.max(0.35, (usableH - 24) / Math.max(1, node.height))))
      : currentScale;
    manual.current=true;changeCamera({scale,x:usable/2-(node.x+node.width/2)*scale,y:topInset+usableH/2-(node.y+node.height/2)*scale},true);
  }
  useLayoutEffect(()=>{
    const element=host.current;if(!element)return;
    let dprQuery:MediaQueryList|null=null;
    function watchDpr(){
      dprQuery?.removeEventListener("change",onDprChange);
      dprQuery=window.matchMedia(`(resolution: ${window.devicePixelRatio||1}dppx)`);
      dprQuery.addEventListener("change",onDprChange);
    }
    function onDprChange(){measure();watchDpr();}
    function measure(){const box=element!.getBoundingClientRect();const next={width:Math.round(box.width),height:Math.round(box.height),dpr:window.devicePixelRatio||1};
      setSize(prev=>prev.width===next.width&&prev.height===next.height&&prev.dpr===next.dpr?prev:next);}
    measure();watchDpr();const resize=new ResizeObserver(measure);resize.observe(element);
    window.addEventListener("resize",measure);
    const observer=new MutationObserver(()=>setPaletteRev(r=>r+1));
    let ancestor:HTMLElement|null=element;
    while(ancestor){
      const attrs=ancestor===document.documentElement?["style","class","data-theme","lang"]:["class","data-theme","lang"];
      observer.observe(ancestor,{attributes:true,attributeFilter:attrs});
      ancestor=ancestor.parentElement;
    }
    const invalidateFonts=()=>{invalidateCalloutTextCache();lastPaint.current=null;setPaletteRev(r=>r+1);};
    document.fonts.addEventListener("loading",invalidateFonts);
    document.fonts.addEventListener("loadingdone",invalidateFonts);
    document.fonts.addEventListener("loadingerror",invalidateFonts);
    return ()=>{dprQuery?.removeEventListener("change",onDprChange);resize.disconnect();observer.disconnect();window.removeEventListener("resize",measure);
      document.fonts.removeEventListener("loading",invalidateFonts);document.fonts.removeEventListener("loadingdone",invalidateFonts);document.fonts.removeEventListener("loadingerror",invalidateFonts);};
  },[]);
  useLayoutEffect(()=>{
    if(props.canvasRefOut)props.canvasRefOut.current=canvas.current;
    return ()=>{if(props.canvasRefOut)props.canvasRefOut.current=null;};
  },[props.canvasRefOut]);
  const excerptView=useRef<{sheetID:string;matches:ReadonlySet<string>|null;focusID:string|null;pending:boolean}|null>(null);
  const deferredExcerptFit=useRef<string|null>(null);
  useLayoutEffect(()=>{
    const previous=excerptView.current,matches=props.excerptMatches??null,focusID=props.focusTopicId??null;
    if(matches!==null){
      const changed=!previous||previous.sheetID!==sheet.id||previous.focusID!==focusID||!sameTopicIDs(previous.matches,matches);
      deferredExcerptFit.current=null;
      excerptView.current={sheetID:sheet.id,matches,focusID,pending:changed||previous?.pending===true};
    }else if(previous?.sheetID===sheet.id||deferredExcerptFit.current===sheet.id){
      // Focus or the independent filter may take over before the full sheet is visible.
      // Fit when it clears, so its saved camera cannot restore a cropped excerpt view.
      deferredExcerptFit.current=props.filterIds?sheet.id:null;
      excerptView.current=props.filterIds?null:{sheetID:sheet.id,matches:null,focusID:null,pending:true};
    }else{
      deferredExcerptFit.current=null;excerptView.current=null;
    }
  },[props.excerptMatches,props.filterIds,props.focusTopicId,sheet.id]);
  useLayoutEffect(()=>{
    if(!layout||!bounds||!size.width||!size.height)return;
    const key=sheet.id+"/"+sheet.skeleton,old=frame.current;
    const changedSheet=key!==old.key,changedSize=old.width!==usable||old.height!==size.height;
    if(changedSheet){manual.current=false;updateDrag(null);pointers.current.clear();pinch.current=null;setMenu(null);setDetail(null);editing.current=null;setEdit(null);setExtra([]);}
    // A skeleton change alone does not request another fit for the same excerpt results.
    if((changedSize||(changedSheet&&!excerptView.current))&&!excerptView.current?.pending){
      if(!manual.current){const anchor=index.byId.get(selectedTopicId??sheet.root.id)??nodes[0];changeCamera(fitCamera(bounds,usable,size.height,anchor));}
      else {const c=camera.current;changeCamera({...c,x:c.x+(usable-old.width)/2,y:c.y+(size.height-old.height)/2});}
    }
    frame.current={key,width:usable,height:size.height};
  },[layout,bounds,usable,size,sheet.id,sheet.skeleton,sheet.root.id,index,selectedTopicId,nodes,changeCamera]);
  const cameraApiRef = useRef<GraphCameraHandle | null>(null);
  cameraApiRef.current = (!layout || !bounds || size.width <= 0 || size.height <= 0) ? null : ((): GraphCameraHandle => {
    function matchingPaint() {
      const record=lastPaint.current;
      if(props.layoutReady===false||!record||record.sceneKey!==sceneKey||!mediaReady||!canvas.current||record.sheet!==sheet||record.targetLayout!==layout||record.images!==images||
        record.targetCamera!==camera.current||record.selected!==selected||record.usable!==usable||record.height!==size.height||
        record.pixelWidth!==canvas.current.width||record.pixelHeight!==canvas.current.height||document.fonts.status==="loading")
        return null;
      return record;
    }
    function currentPaint() {
      const record=matchingPaint();
      if(!record)throw new Error("The current map, images, fonts or camera have not finished painting");
      return record;
    }
    function motionState():Record<string,number>{
      const state=motion.telemetry(),input=inlineInput(),origin=canvas.current?.getBoundingClientRect();
      const rect=input?.getBoundingClientRect(),mini=host.current?.querySelector(".gs-minimap")?.getBoundingClientRect();
      const anchor=commandAnchor();
      return {...state,darkAppearance:Number(isDark),commandAnchorX:anchor.x,commandAnchorY:anchor.y,ownsCamera:Number(scope?.active()!==false),editorHasMarkedText:Number(!!input&&composing.current),
        editorTextUTF16Count:input?.value.length??0,editorSelectionLocation:input?.selectionStart??0,editorSelectionLength:input?input.selectionEnd-input.selectionStart:0,
        editorFrameX:origin&&rect?rect.x-origin.x:0,editorFrameY:origin&&rect?rect.y-origin.y:0,editorFrameWidth:rect?.width??0,editorFrameHeight:rect?.height??0,
        minimapX:origin&&mini?mini.x-origin.x:0,minimapY:origin&&mini?mini.y-origin.y:0,minimapWidth:mini?.width??0,minimapHeight:mini?.height??0};
    }
    return {
      telemetry(){
        const frame=lastPaint.current,c=frame&&frame.targetCamera===camera.current?frame.view:camera.current,visible={x:-c.x/c.scale,y:-c.y/c.scale,width:usable/c.scale,height:size.height/c.scale};
        const painted=matchingPaint(),visibleNodeIDs:string[]=[],visibleSelectedNodeIDs:string[]=[];
        for(const node of frame&&frame.targetLayout===layout?frame.layout.nodes:nodes){
          if(frameOpacity(node)<=0||!intersects(node,visible))continue;
          visibleNodeIDs.push(node.id);
          if(painted?.selected.has(node.id))visibleSelectedNodeIDs.push(node.id);
        }
        const paintedSelection=painted?{sheetID:painted.sheet.id,selectedNodeIDs:[...painted.selected],visibleSelectedNodeIDs}:null;
        return {...liveState(),zoom:c.scale,pan:{x:c.x,y:c.y},width:usable,height:size.height,visibleNodeIDs,paintedSelection};
      },
      fit,canvasAction,
      motion:{
        begin(){
          if(scope?.active()===false||!renderNow.current)throw new Error("This map canvas is not active");
          currentPaint();motion.begin();renderNow.current();return motionState();
        },
        end(){motion.end();renderNow.current?.();return motionState();},
        state:motionState,decorations:()=>motion.decorations(),
        tick(time,draw){
          if(scope?.active()===false||!renderNow.current)throw new Error("This map canvas is not active");
          const started=performance.now();motion.advance(time);const updateMilliseconds=performance.now()-started;
          renderNow.current();const state=motionState();
          if(!draw)return {time,motion:state,updateMilliseconds};
          const frame=currentPaint(),target=document.createElement("canvas");
          target.width=Math.ceil(frame.width*2);target.height=Math.ceil(frame.height*2);
          if(target.width*target.height>60000000)throw new Error("Motion bitmap exceeds the pixel budget");
          try{
            const ctx=target.getContext("2d");if(!ctx)throw new Error("No current-frame drawing context");
            const start=performance.now();frame.drawAtScale(ctx,2);ctx.getImageData(0,0,1,1);const duration=performance.now()-start;
            const after=motionState();
            if(Object.keys(state).some(key=>!Number.isFinite(state[key])||after[key]!==state[key])||currentPaint()!==frame)throw new Error("The measured draw changed the sampled map presentation");
            return {time,motion:state,motionAfterDraw:after,drawPreservedPresentation:true,updateMilliseconds,drawMilliseconds:duration,updateAndDrawMilliseconds:updateMilliseconds+duration,
              draw:{failureCode:0,backingScale:2,totalMeasuredFrames:1,warmupFramesPerScenario:0,currentFrameOnly:1,panAmplitudeXPoints:0,panAmplitudeYPoints:0,stationaryP50Milliseconds:duration,
                viewportWidthPoints:frame.width,viewportHeightPoints:frame.height,pixelWidth:target.width,pixelHeight:target.height}};
          }finally{target.width=target.height=0;}
        }
      },
      hoverDamage:()=>({...damage.current,canvasArea:size.width*size.height}),
      revokeEditor(){editing.current=null;composing.current=false;setEdit(null);annotations.revoke();relationshipDrag.cancel();calloutDrag.cancel();
        spaceKey.current={down:false,panned:false};pointers.current.clear();pinch.current=null;updateDrag(null);},
      commitEditor(){if(composing.current||!annotations.commit())return false;finishEdit(true);return true;},
      editingTopic(){
        const topic=editing.current;
        return topic&&topic.sheetID===sheet.id?{sheetID:topic.sheetID,topicID:topic.id}:null;
      },
      hasPendingInput:()=>!!editing.current||!!annotations.editing()||composing.current||!!drag.current||!!pinch.current,
      branchClipboard(operation,buffer){if(!canInteract()||!props.onBranchClipboard||readOnly||editing.current||annotations.editing())throw new Error("No editable branch clipboard responder");props.onBranchClipboard(operation,buffer);},
      replayLayoutFrames(){const record=currentPaint();return {layout:record.layout,targetLayout:record.targetLayout,images:inspectCanvasGeometry(canvas.current!,record,false).images};},
      setMinimap(open){setMini(open);},
      sceneGeometry(){
        const record=currentPaint();
        return inspectCanvasGeometry(canvas.current!,record);
      },
      benchmarkRender(samples,signal,options){
        const record=currentPaint(),element=canvas.current!;
        return benchmarkCanvasFrames(record,samples,()=>element.isConnected&&rendered.current.sheet===record.sheet,signal,options);
      },
      center(id){
        const node=index.byId.get(id??selectedTopicId??sheet.root.id);
        if(!node)return false;
        centerOn(node);return true;
      },
      zoomTo(scale){if(Number.isFinite(scale)&&scale>0)zoomTo(scale,commandAnchor());}
    };
  })();
  const hasCameraSurface = Boolean(layout && bounds && size.width > 0 && size.height > 0);
  useLayoutEffect(()=>{
    const ref=props.cameraRef;
    if(!ref)return;
    if(!hasCameraSurface){ref.current=null;return;}
    ref.current={
      telemetry:()=>cameraApiRef.current!.telemetry(),
      fit:()=>cameraApiRef.current!.fit(),
      canvasAction:(...args)=>cameraApiRef.current!.canvasAction(...args),
      motion:{
        begin:()=>cameraApiRef.current!.motion.begin(),
        end:()=>cameraApiRef.current!.motion.end(),
        state:()=>cameraApiRef.current!.motion.state(),
        decorations:()=>cameraApiRef.current!.motion.decorations(),
        tick:(...args)=>cameraApiRef.current!.motion.tick(...args),
      },
      hoverDamage:()=>cameraApiRef.current!.hoverDamage(),
      revokeEditor:()=>cameraApiRef.current!.revokeEditor(),
      commitEditor:()=>cameraApiRef.current!.commitEditor(),
      editingTopic:()=>cameraApiRef.current!.editingTopic(),
      hasPendingInput:()=>cameraApiRef.current!.hasPendingInput(),
      branchClipboard:(...args)=>cameraApiRef.current!.branchClipboard(...args),
      replayLayoutFrames:()=>cameraApiRef.current!.replayLayoutFrames(),
      setMinimap:(open)=>cameraApiRef.current!.setMinimap(open),
      sceneGeometry:()=>cameraApiRef.current!.sceneGeometry(),
      benchmarkRender:(...args)=>cameraApiRef.current!.benchmarkRender(...args),
      center:(id)=>cameraApiRef.current!.center(id),
      zoomTo:(scale)=>cameraApiRef.current!.zoomTo(scale),
    };
    return ()=>{ref.current=null;};
  },[props.cameraRef,hasCameraSurface]);
  const preFilter=useRef<{sheetId:string;camera:Camera;manual:boolean}|null>(null);
  const previousMatches=useRef<ReadonlySet<string>|null>(null),pendingFilterFit=useRef(false);
  const wasFocused=useRef(!!props.focused);
  useLayoutEffect(()=>{
    const excerpt=excerptView.current;
    if(excerpt){
      // The host uses its raw matches for fit requests, including an empty result.
      preFilter.current=null;previousMatches.current=null;pendingFilterFit.current=false;
      wasFocused.current=!!props.focused;
      if(!excerpt.pending||props.layoutReady===false||!bounds||!nodes.length||
         !host.current?.isConnected||size.width<=1||usable<=1||size.height<=1)return;
      if(excerpt.matches===null)excerptView.current=null;
      else excerpt.pending=false;
      manual.current=false;changeCamera(fitCamera(bounds,usable,size.height,undefined));
      return;
    }
    const ids=props.filterIds??null,previous=previousMatches.current;
    previousMatches.current=ids;
    if(!ids){
      pendingFilterFit.current=false;
      if(preFilter.current?.sheetId===sheet.id){
        changeCamera(preFilter.current.camera);manual.current=preFilter.current.manual;
      }
      preFilter.current=null;return;
    }
    if(!preFilter.current||preFilter.current.sheetId!==sheet.id){
      preFilter.current={sheetId:sheet.id,camera:camera.current,manual:manual.current};pendingFilterFit.current=true;
    }
    if(!sameTopicIDs(previous,ids))pendingFilterFit.current=true;
    if(props.layoutReady===false)return;
    if(pendingFilterFit.current&&bounds&&nodes.length){
      pendingFilterFit.current=false;manual.current=false;changeCamera(fitCamera(bounds,usable,size.height,undefined));
    }
  },[props.excerptMatches,props.filterIds,props.layoutReady,props.focused,props.focusTopicId,sheet.id,bounds,nodes,usable,size.width,size.height,changeCamera]);
  useLayoutEffect(()=>{
    if(wasFocused.current&&!props.focused&&bounds){manual.current=false;changeCamera(fitCamera(bounds,usable,size.height,undefined),true);}
    wasFocused.current=!!props.focused;
  },[props.focused,bounds,usable,size.height,changeCamera]);
  const lastFocus=useRef<string|null>(null);
  useLayoutEffect(()=>{
    if(!selectedTopicId){lastFocus.current=null;return;}
    if(excerptView.current?.pending)return;
    const key=sheet.id+"/"+selectedTopicId,node=index.byId.get(selectedTopicId);
    if(!node || !size.width || !size.height)return;
    // An explicit Study reveal may repeat the same selection or arrive before layout/resize.
    if(props.layoutReady!==false&&usable>1&&size.height>1&&props.takeCenterRequest?.(sheet.id,selectedTopicId)){
      lastFocus.current=key;
      if(!drag.current&&!editing.current)centerOn(node);
      return;
    }
    if(key===lastFocus.current)return;
    lastFocus.current=key;
    if(drag.current)return;
    const c=camera.current,p=screen(node,c);
    // Keep the selected topic clear of the bottom controls and inspector.
    function reveal(start:number,length:number,limit:number) {
      const inset=Math.min(30,limit/4);
      if(length>limit-2*inset)return (limit-length)/2-start;
      return Math.max(inset-start,Math.min(0,limit-inset-start-length));
    }
    const bottomInset=Math.min(76,Math.max(24,size.height*0.12));
    const dx=reveal(p.x,node.width*c.scale,usable),dy=reveal(p.y,node.height*c.scale,Math.max(1,size.height-bottomInset));
    if(Math.abs(dx)>.5||Math.abs(dy)>.5){
      manual.current=true;
      changeCamera({...c,x:c.x+dx,y:c.y+dy},true);
    }
  },[sheet.id,selectedTopicId,index,props.layoutReady,props.takeCenterRequest,usable,size,changeCamera]);
  useEffect(()=>{const input=rootInput.current;if(edit && input){input.focus();if(caretAtEnd.current)input.setSelectionRange(input.value.length,input.value.length);else input.select();}},[edit?.id]);
  useLayoutEffect(()=>{
    const requested=props.editTopicID,node=requested?index.byId.get(requested):undefined;
    if(node&&selectedTopicId===requested&&editing.current?.id!==requested&&scope?.active()!==false)beginEdit(node);
  },[props.editTopicID,selectedTopicId,index,scope]);
  function choose(ids:string[],lead?:string,origin?:"recorded"|"projection"){
    annotations.clear();
    const unique=Array.from(new Set(ids));
    if(lead&&unique.includes(lead)){unique.splice(unique.indexOf(lead),1);unique.unshift(lead);}
    setExtra(unique);
    if(props.onSelectionChange)props.onSelectionChange(unique,origin);
    else props.onSelectTopic(lead && unique.includes(lead)?lead:unique[unique.length-1]??null);
  }
  function toggleTopic(id:string){
    if(!selected.has(id)){choose([...selected,id],id);return;}
    const remaining=[...selected].filter(candidate=>candidate!==id);
    const primary=selectedTopicId!==id&&selectedTopicId&&selected.has(selectedTopicId)?selectedTopicId:undefined;
    // A filtered tree preserves model preorder. Neither layout order nor topicIndex insertion order does.
    const lead=primary??(remaining.length<2?remaining[0]:
      entries(sheet).find(({topic})=>topic.id!==id&&selected.has(topic.id))?.topic.id);
    choose(remaining,lead);
  }
  function beginEdit(n:LayoutNode,initial?:string){
    if(!canInteract()||readOnly||composing.current)return;
    annotations.clear();caretAtEnd.current=initial!==undefined;
    const original=topics.get(n.id)?.title??n.title;
    const value={id:n.id,text:initial??original,original,sheetID:sheet.id};editing.current=value;setEdit(value);setMenu(null);setDetail(null);setZoomMenu(false);
  }
  function finishEdit(save:boolean){
    const current=editing.current;if(!current||composing.current)return;
    editing.current=null;setEdit(null);composing.current=false;
    if(save&&scope?.active()!==false&&current.sheetID===sheet.id&&topics.get(current.id)?.title===current.original&&current.text!==current.original)
      props.onRenameTopic(current.id,current.text,current.original,current.sheetID);
    props.onTopicEditFinished?.(current.id,save);
  }
  function local(client:Point){
    const r=canvas.current!.getBoundingClientRect();return {x:client.x-r.left,y:client.y-r.top};
  }
  function canInteract(){
    const element=host.current;
    return scope?.active()!==false&&!!element?.isConnected&&!element.closest(".mm-workspace")?.querySelector("[data-map-topic-details][open]");
  }
  function presentedCamera(){return lastPaint.current?.view??camera.current;}
  function presentedLayout(){const painted=lastPaint.current;return painted?.sheet.id===sheet.id?painted.layout:layout;}
  function presentedIndex(){
    const frame=lastPaint.current?.layout;
    if(!frame||frame===layout||frame.nodes===layout?.nodes||frame.sheetId!==sheet.id)return index;
    const cached=hitCache.current;if(cached?.frame===frame)return cached.index;
    const next=buildIndex(frame.nodes.filter(n=>topics.has(n.id)&&frameOpacity(n)>0&&frameTransition(n)?.phase!=="retiring"));hitCache.current={frame,index:next};return next;
  }
  function hasSource(node:LayoutNode|undefined){return !!node&&(node.hasSource||topicHasSource(topics.get(node.id)));}
  function calloutAt(point:Point,c=presentedCamera()):GraphAnnotationHit|null{
    const shown=presentedLayout();if(!shown)return null;
    const item=hitCallout({callouts:shown.callouts??[],owners:presentedIndex().byId,point,zoom:c.scale,
      selectedOwnerIds:selected,hoverOwnerId:hoverRef.current.id,
      isInteractive:(record,owner)=>annotationVisible(record)&&annotationVisible(owner)&&!!topics.get(record.topicId)?.callout?.trim()});
    return item?{kind:"callout",id:item.topicId}:null;
  }
  function annotationAt(point:Point,c=presentedCamera()){
    const painted=lastPaint.current,shown=painted?.sheet.id===sheet.id?painted.layout:layout,ctx=canvas.current?.getContext("2d");
    return shown&&ctx?annotationHit(ctx,shown,sheet,topics,point,c.scale):null;
  }
  function beginAnnotation(annotation:GraphAnnotationHit){
    if(!canInteract()||readOnly||composing.current)return;
    finishEdit(true);setMenu(null);setDetail(null);setZoomMenu(false);annotations.begin(annotation);
  }
  function nodeAt(at:Point):LayoutNode|undefined {
    const shown=presentedIndex();let found:LayoutNode|undefined;
    for(const node of shown.near(at)){
      if(!contains(node,at))continue;
      const order=found?compareTopicLayers(node,found,selected,hoverRef.current.id):1;
      if(!found||order>0||order===0&&(shown.ranks.get(node.id)??0)>=(shown.ranks.get(found.id)??0))found=node;
    }
    return found;
  }
  const lastDrop=useRef<string|null>(null);
  // Build once per dragged subtree, even when a zoomed-out pointer radius
  // intersects thousands of descendants. Consult the unfiltered topology.
  const movingId=gesture?.mode==="topic"&&gesture.moved?gesture.id:null;
  const forbidden=useMemo(()=>{
    if(!movingId)return null;
    const blocked=new Set<string>(),pending=[movingId];
    while(pending.length){
      const key=pending.pop()!;
      if(blocked.has(key))continue;
      blocked.add(key);
      const topic=modelTopics.get(key);
      if(topic)for(const child of topic.children)pending.push(child.id);
    }
    return blocked;
  },[movingId,modelTopics]);
  function validDrop(id:string,at:Point,scale=presentedCamera().scale,previous:string|null=null):DropTarget|null{
    if(!props.onReparentTopic&&!props.onReorderTopic)return null;
    const shown=presentedIndex(),radius=32/scale;
    let best=Infinity,hit:LayoutNode|undefined,prior:LayoutNode|undefined,priorDistance=Infinity;
    for(const n of shown.inRect({x:at.x-radius,y:at.y-radius,width:2*radius,height:2*radius})){
      if(!index.byId.has(n.id))continue;
      if(id===movingId&&forbidden){
        if(forbidden.has(n.id))continue;
      }else{
        // Pointerup can beat the first coalesced move.
        let parent:LayoutNode|undefined=n,remaining=index.byId.size;
        while(parent&&parent.id!==id&&remaining-- > 0)parent=parent.parentId?index.byId.get(parent.parentId):undefined;
        if(parent)continue;
      }
      const distance=Math.hypot(Math.max(0,n.x-at.x,at.x-n.x-n.width),Math.max(0,n.y-at.y,at.y-n.y-n.height));
      const score=distance+.001*Math.hypot(n.x+n.width/2-at.x,n.y+n.height/2-at.y);
      if(n.id===previous){prior=n;priorDistance=distance;}
      if(score<best||(score===best&&hit&&n.id<hit.id)){best=score;hit=n;}
    }
    if(prior&&priorDistance<=radius&&priorDistance<=best+5/scale)hit=prior;
    else if(best>radius)return null;
    if(!hit)return null;
    const parent=hit.parentId?index.byId.get(hit.parentId):undefined;
    if(parent&&props.onReorderTopic){
      const s=parent.resolvedSkeleton;
      const horizontal=["organization","organizationUp","timelineHorizontal","timelineHorizontalUp","timelineHorizontalDown",
        "fishboneLeft","fishboneRight","matrix","treeTableVertical"].includes(s);
      const size=horizontal?hit.width:hit.height;
      const delta=(horizontal?at.x-hit.x:at.y-hit.y)-size/2;
      if(Math.abs(delta)>size*.36){
        const reverse=s==="fishboneRight"||(s==="counterclockwise"?hit.side>0:
          (s==="clockwise"||s==="mindmap"&&parent.id===sheet.root.id)&&hit.side<0);
        const leading=delta<0;
        return {target:hit.id,side:leading!==reverse?"before":"after",horizontal,leading};
      }
    }
    return props.onReparentTopic?{target:hit.id,side:"child"}:null;
  }
  const dragged=gesture?.mode==="topic"&&gesture.moved&&gesture.id&&gesture.offset?
    {id:gesture.id,at:world(gesture.at,view),offset:gesture.offset}:null;
  const drop=dragged?validDrop(dragged.id,dragged.at,view.scale,lastDrop.current):null;
  useLayoutEffect(()=>{lastDrop.current=drop?.target??null;},[drop?.target]);
  const collapsedDrop=drop?.side==="child"?index.byId.get(drop.target):undefined;
  useGraphDragMotion({
    sheetId:sheet.id,active:!!gesture&&!readOnly&&gesture.moved&&(gesture.mode==="topic"||gesture.mode==="marquee"||gesture.mode==="relationship"||gesture.mode==="callout"),
    point:gesture?.at??null,viewport:{width:usable,height:size.height},
    canAct:()=>canInteract()&&!composing.current&&!readOnly&&rendered.current.sheet.id===sheet.id&&
      !!drag.current?.moved&&(drag.current.mode==="topic"||drag.current.mode==="marquee"||drag.current.mode==="relationship"||drag.current.mode==="callout"),
    pan(dx,dy){
      const current=drag.current;if(!current)return;
      const previous=camera.current,next={...previous,x:previous.x+dx,y:previous.y+dy};
      manual.current=true;
      if(current.mode==="marquee"){
        const anchor=world(current.start,current.camera);
        updateDrag({...current,start:screen(anchor,next),camera:next});
      }
      if(current.mode==="relationship")relationshipDrag.move({pointerId:current.pointer,screen:current.at,point:world(current.at,next)});
      if(current.mode==="callout")calloutDrag.move({pointerId:current.pointer,screen:current.at,point:world(current.at,next)});
      changeCamera(next);
    },
    collapsedTarget:collapsedDrop?.collapsed&&collapsedDrop.childCount>0?collapsedDrop.id:null,
    expand(id){const topic=topics.get(id);if(topic?.collapsed&&topic.children.length)props.onToggleCollapse(id);},
  });
  function badgeAt(node:LayoutNode,p:Point){
    return detailBadges(node,topics.get(node.id)).find(b=>Math.abs(p.x-b.x)<=8 && Math.abs(p.y-b.y)<=9);
  }
  function resizeAt(n:LayoutNode,p:Point,scale:number){
    if(!resize||selected.size!==1||!selected.has(n.id)||editing.current?.id===n.id||scale<=.3)return -1;
    return widthHandles(n,scale).findIndex(h=>contains(h,p,4/scale));
  }
  function collapseAt(n:LayoutNode,p:Point){
    return !readOnly&&n.childCount&&(selected.has(n.id)||hoverRef.current.id===n.id||n.collapsed)&&contains(collapseHandle(n),p,3);
  }
  function quickAddAt(n:LayoutNode,p:Point,scale:number){
    return quickAdd&&editing.current?.id!==n.id&&scale>.35&&contains(quickAddRect(n),p,3);
  }
  function taskAt(n:LayoutNode,p:Point){
    if(readOnly||!props.onToggleTask||n.taskProgress==null)return false;
    const task=taskPoint(n,topics.get(n.id));
    return Math.abs(p.x-task.x)<9&&Math.abs(p.y-task.y)<9;
  }
  function requestHover(id:string|null,badge:typeof hoverBadge=null){
    const previous=hoverRef.current;
    if(id===previous.id && badge===previous.badge)return;
    hoverRef.current={id,badge};
    const c=camera.current,dpr=size.dpr,full=motion.running||!!drag.current||!!pinch.current||!lastPaint.current||lastPaint.current.view!==c;
    const rects:Box[]=[];
    if(full)rects.push({x:0,y:0,width:size.width,height:size.height});
    else for(const affected of previous.id===id?[id]:[previous.id,id]){
      const n=affected?index.byId.get(affected):undefined;if(!n)continue;
      const bubble=(presentedLayout()?.callouts??[]).find(item=>item.topicId===n.id)?.bounds;
      const add=quickAddRect(n);
      const handle=n.childCount?collapseHandle(n):null;
      let minX=Math.min(n.x,add.x),minY=Math.min(n.y,add.y);
      let maxX=Math.max(n.x+n.width,add.x+add.width),maxY=Math.max(n.y+n.height,add.y+add.height);
      if(bubble){minX=Math.min(minX,bubble.x);minY=Math.min(minY,bubble.y);maxX=Math.max(maxX,bubble.x+bubble.width);maxY=Math.max(maxY,bubble.y+bubble.height);}
      if(handle){minX=Math.min(minX,handle.x);minY=Math.min(minY,handle.y);maxX=Math.max(maxX,handle.x+handle.width);maxY=Math.max(maxY,handle.y+handle.height);}
      const box={x:minX,y:minY,width:maxX-minX,height:maxY-minY};
      const p=screen(box,c),pad=16*c.scale+10;
      const x=Math.max(0,Math.floor((p.x-pad)*dpr)/dpr),y=Math.max(0,Math.floor((p.y-pad)*dpr)/dpr);
      const right=Math.min(size.width,Math.ceil((p.x+box.width*c.scale+pad)*dpr)/dpr),bottom=Math.min(size.height,Math.ceil((p.y+box.height*c.scale+pad)*dpr)/dpr);
      if(right>x&&bottom>y){
        const rect={x,y,width:right-x,height:bottom-y};
        hoverRequests.current.rects.set(n.id,rect);
        rects.push(rect);
      }
    }
    damage.current={sequence:damage.current.sequence+1,fullView:Number(full),rectCount:rects.length,totalArea:rects.reduce((sum,b)=>sum+b.width*b.height,0)};
    hoverRequests.current.full||=full;setHover(hoverRef.current);
  }
  const imagePreview=gesture?.mode==="image"&&gesture.image&&gesture.id?{id:gesture.id,rect:resizedImage(gesture.image.rect,gesture.image.corner,(gesture.at.x-gesture.start.x)/gesture.camera.scale,(gesture.at.y-gesture.start.y)/gesture.camera.scale)}:null;
  const marquee=gesture?.mode==="marquee"&&gesture.moved?between(world(gesture.start,view),world(gesture.at,view)):null;
  const quickAdd=!readOnly && !!props.onAddChild,imageHandles=!readOnly && !!props.onResizeImage,resize=!readOnly && !!props.onResizeTopic;
  const palette=useRef<(ReturnType<typeof resolveCanvasPaint>&{accent:string})|null>(null);
  useLayoutEffect(()=>{
    if(!host.current)return;
    const styles=getComputedStyle(host.current);
    palette.current={...resolveCanvasPaint(sheet,layout,styles,isDark),accent:styles.getPropertyValue("--accent").trim()||"#458ff4"};
  },[sheet,layout,isDark,paletteRev]);
  const sceneKey=useMemo(()=>({}),[size,usable,view,sheet,layout,props.layoutReady,topics,images,dimmed,mediaReady,props.showGrid,quickAdd,imageHandles,resize,selected,edit?.id,annotations.selected,annotations.draft?.annotation,isDark,gesture,relationshipDrag.preview,calloutDrag.preview,paletteRev,index]);
  useLayoutEffect(()=>{
    const el=canvas.current,colors=palette.current;
    if(!el||!colors||!size.width||!size.height)return;
    return startGraphSurfaceRenderer({
      sceneKey,sheet,layout,relationshipPreview:relationshipDrag.preview,calloutPreview:calloutDrag.preview,topics,index,view,viewport:{...size,usable},
      paint:{...colors,images,grid:!!props.showGrid,quickAdd,selected,searchMatches,selectedAnnotation:annotations.selected,editingAnnotation:annotations.draft?.annotation,relationshipTarget:relationshipDrag.preview?.targetID,hover,hoverBadge,imageHandles,imagePreview,editing:edit?.id??null,resize,drag:dragged,marquee},
      mediaReady,feedback:{dimmed,drop},
      resizing:gesture?.mode==="resize"&&gesture.id&&gesture.moved?{
        nodeId:gesture.id,start:gesture.start,at:gesture.at,leftEdge:!!gesture.leftEdge,
      }:null,
    },{
      canvas:el,frames,motion,animateTo,lastPaint,renderedScene,hoverRequests,zoomHUD:zoomHUD.current,
      editor:{input:rootInput,topic:editing,positionAnnotation(presentation,presented){
        const annotation=annotations.draft?.annotation,ctx=canvas.current?.getContext("2d");
        const rect=annotation&&ctx&&presentation?annotationEditorRect(ctx,presentation,sheet,topics,annotation,presented.scale):null;
        if(rect)annotations.editorRef.current?.position({...screen(rect,presented),width:rect.width*presented.scale,height:rect.height*presented.scale},presented.scale);
      }},renderNow,
    });
  },[sceneKey,hover,hoverBadge]);
  useEffect(()=>{
    const el=canvas.current;if(!el)return;
    function wheel(e:WheelEvent){
      if(!canInteract()||composing.current||!e.cancelable)return;
      e.preventDefault();setMenu(null);setZoomMenu(false);
      const zoom=e.ctrlKey||e.metaKey,shift=!zoom&&e.shiftKey&&!e.deltaX;
      // Windows Chromium/WebView2 reports mouse-wheel ticks in pixel mode (deltaMode=0) with |deltaY|≈100–120.
      const discretePixelZoom=zoom && e.deltaMode===0 && Math.abs(e.deltaY)>=48;
      const discrete=e.deltaMode===1 || discretePixelZoom;
      // Interrupt a tween at its displayed frame. changeCamera clears animateTo synchronously,
      // so further precise deltas before the next paint accumulate on the updated camera.
      const c=!discrete&&animateTo.current?(lastPaint.current?.view??motion.camera):camera.current;
      const unit=e.deltaMode===1?(zoom ? .038/.008 : 12):e.deltaMode===2?size.height:1;
      const rawDx=(shift?e.deltaY:e.deltaX)*unit;
      const rawDy=discretePixelZoom ? Math.sign(e.deltaY)*Math.min(20, Math.abs(e.deltaY)*0.18) : (shift?0:e.deltaY)*unit;
      if(zoom)showZoom();
      manual.current=true;changeCamera(applyCanvasWheel(c,rawDx,rawDy,local({x:e.clientX,y:e.clientY}),zoom),discrete ? .14 : false);
    }
    el.addEventListener("wheel",wheel,{passive:false});return ()=>el.removeEventListener("wheel",wheel);
  },[size.height,changeCamera,scope,motion]);
  useEffect(()=>{
    if(!menu&&!zoomMenu&&!detail)return;
    function close(e:globalThis.PointerEvent){if(scope?.active()===false)return;if(!(e.target instanceof Element)||!host.current?.contains(e.target)||!e.target.closest(".gs-menu,.gs-hud,.gs-detail")){setMenu(null);setZoomMenu(false);setDetail(null);}}
    function escape(e:globalThis.KeyboardEvent){
      if(scope?.active()===false||e.key!=="Escape"||e.defaultPrevented||composing.current||e.isComposing||e.keyCode===229)return;
      if(!(e.target instanceof Element)||!host.current?.contains(e.target)||e.target.closest(".gs-context,.gs-zoom,.gs-editor,input,textarea,select,[contenteditable=true],[contenteditable=plaintext-only]"))return;
      e.preventDefault();e.stopPropagation();setMenu(null);setZoomMenu(false);setDetail(null);canvas.current?.focus({preventScroll:true});
    }
    window.addEventListener("pointerdown",close,true);window.addEventListener("keydown",escape,true);
    return ()=>{window.removeEventListener("pointerdown",close,true);window.removeEventListener("keydown",escape,true);};
  },[menu,zoomMenu,detail,scope]);
  const pointers=useRef(new Map<number,Point>()),pinch=useRef<{distance:number;center:Point;camera:Camera}|null>(null);
  const secondaryContext=useRef(false);
  const menuPaste = props.nodeMenuActions?.paste ?? (props.onBranchClipboard && clipboard.current.value?.topics.length
    ? () => props.onBranchClipboard?.("paste", clipboard.current) : undefined);
  function openContextMenu(at:Point){
    if(!canInteract()||composing.current)return;
    if(!annotations.commit())return;
    navigation.reset();finishEdit(true);props.onContextMenuOpen?.();
    const c=presentedCamera(),point=world(at,c),callout=calloutAt(point,c),node=callout?undefined:nodeAt(point);
    const annotation=callout??(node?null:annotationAt(point,c));
    const target:ContextTarget|null=node?{kind:"topic",id:node.id}:annotation;
    if(node)choose(selected.has(node.id)?[...selected]:[node.id],node.id,"projection");
    else if(annotation)annotations.select(annotation);
    const selection=node?[node.id,...(selected.has(node.id)?[...selected].filter(id=>id!==node.id):[])]:annotation?[]:[...selected];
    setZoomMenu(false);

    if (canUseNativeContextMenu()) {
      const cmdKey = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" as const : "Ctrl+" as const;
      const selectionCount = selection.length;
      const sheetID = sheet.id;
      const guard = () =>
        canInteract() &&
        rendered.current.sheet.id === sheetID &&
        selection.length === rendered.current.selection.length &&
        selection.every((id, idx) => rendered.current.selection[idx] === id);

      const specs: NativeMenuSpec[] = [];
      const handlers = new Map<string, () => void>();
      const pushItem = (id: string, label: string, fn?: () => void, accelerator?: string, enabled?: boolean) => {
        const isEnabled = enabled ?? Boolean(fn);
        if (isEnabled && fn) handlers.set(id, fn);
        specs.push({ kind: "item", id, label, enabled: isEnabled, accelerator });
      };

      if (annotation) {
        if (!readOnly) {
          pushItem(
            "ann-edit",
            annotation.kind === "relationship" ? tr("编辑联系文字", "Edit Label")
              : annotation.kind === "summary" ? tr("编辑概要", "Edit Summary")
              : annotation.kind === "callout" ? tr("编辑标注", "Edit Callout")
              : tr("编辑标题", "Edit Title"),
            () => beginAnnotation(annotation),
          );
          if (annotation.kind === "relationship" && props.onRelationshipAction) {
            pushItem("ann-rev", tr("反转方向", "Reverse Direction"), () => props.onRelationshipAction?.(annotation.id, "reverse"));
            pushItem("ann-reset", tr("重置控制点", "Reset Control Points"), () => props.onRelationshipAction?.(annotation.id, "reset"));
          }
          if (annotation.kind === "callout" && props.onResetCalloutPosition) {
            pushItem("ann-reset-pos", tr("重置位置", "Reset Position"), () => props.onResetCalloutPosition?.(annotation.id));
          }
          specs.push({ kind: "separator" });
          pushItem(
            "ann-del",
            annotation.kind === "boundary" ? tr("删除外框", "Delete Boundary")
              : annotation.kind === "summary" ? tr("删除概要", "Delete Summary")
              : annotation.kind === "callout" ? tr("删除标注", "Delete Callout")
              : tr("删除联系", "Delete Relationship"),
            () => { annotations.remove(annotation); },
          );
        }
      } else if (node) {
        const built = buildGraphNodeNativeMenu({
          menuNode: node,
          topic: topics.get(node.id),
          selectionCount,
          rootID: sheet.root.id,
          sheetSkeleton: sheet.skeleton,
          skeletons: props.skeletons,
          readOnly,
          focusID: props.focusTopicId,
          text: tr,
          command: cmdKey,
          selectionGuard: guard,
          onDismiss: dismissMenu,
          actions: {
            copy: props.onBranchClipboard ? () => props.onBranchClipboard?.("copy", clipboard.current) : undefined,
            cut: props.onBranchClipboard ? () => { if (node.id !== sheet.root.id || selectionCount > 1) props.onBranchClipboard?.("cut", clipboard.current); } : undefined,
            paste: menuPaste,
            child: props.onAddChild ? () => props.onAddChild?.(node.id) : undefined,
            sibling: props.onAddSibling,
            siblingBefore: props.onAddSiblingBefore,
            parent: props.onAddParent,
            focus: props.onFocusSelection ?? props.onToggleFocus,
            collapse: () => props.onToggleCollapse(node.id),
            boundary: props.onAddBoundary,
            summary: props.onAddSummary,
            relationship: props.onAddRelationship,
            delete: props.onDeleteTopic,
            ...props.nodeMenuActions,
          },
        });
        specs.push(...built.specs);
        built.handlers.forEach((fn, k) => handlers.set(k, () => { if (guard()) fn(); }));
      } else {
        // Empty canvas native NSMenu matching Swift MapCanvasInteraction.swift
        if (!readOnly && props.onAddFloatingAt) {
          pushItem("canvas-float", tr("插入自由主题", "Insert Floating Topic"), () => props.onAddFloatingAt?.(point));
        }
        if (!readOnly && menuPaste) pushItem("canvas-paste", tr("粘贴", "Paste"), () => { if (guard()) menuPaste(); }, cmdKey + "V");
        if (specs.length > 0) specs.push({ kind: "separator" });
        pushItem("canvas-fit", tr("适应窗口", "Fit Map"), fit, cmdKey + "0");
        pushItem("canvas-100", tr("实际大小 (100%)", "Actual Size (100%)"), () => zoomTo(1, commandAnchor(), true), (cmdKey === "⌘" ? "⇧⌘0" : "Ctrl+Shift+0"));
        if (!readOnly && (props.nodeMenuActions?.expandAll || props.nodeMenuActions?.collapseAll)) {
          specs.push({ kind: "separator" });
          if (props.nodeMenuActions?.expandAll) pushItem("canvas-expand", tr("展开全部", "Expand All"), props.nodeMenuActions.expandAll);
          if (props.nodeMenuActions?.collapseAll) pushItem("canvas-collapse", tr("折叠全部", "Collapse All"), props.nodeMenuActions.collapseAll);
        }
        if (props.focusTopicId && props.onToggleFocus) {
          specs.push({ kind: "separator" });
          pushItem("canvas-unfocus", tr("显示完整导图", "Show Full Map"), props.onToggleFocus);
        }
      }

      if (specs.length > 0) {
        void showNativeContextMenu(specs, null).then(result => {
          if (!result.handled) {
            setMenu({ point: at, worldPoint: point, target, sheetID, selection });
            return;
          }
          if (result.selectedId) {
            handlers.get(result.selectedId)?.();
          }
        });
        return;
      }
    }

    setMenu({point:at,worldPoint:point,target,sheetID:sheet.id,selection});
  }
  function updateDrag(next:Gesture|null){
    if(!next){moves.cancel();lastDrop.current=null;}
    drag.current=next;setGesture(next);
  }
  // Coalesce native samples, not the gesture's final commit. Use the latest
  // committed view and callbacks even if React updated between two samples.
  const moveHandler=useRef(applyMove);
  useLayoutEffect(()=>{moveHandler.current=applyMove;});
  useLayoutEffect(()=>()=>{
    moves.cancel();pointers.current.clear();pinch.current=null;drag.current=null;lastDrop.current=null;
  },[moves,sheet.id]);
  function down(e:PointerEvent<HTMLCanvasElement>){
    if(!canInteract()||composing.current||e.button>2)return;
    moves.cancel();lastDrop.current=null;
    secondaryContext.current=false;
    if(!annotations.commit())return;
    navigation.reset();finishEdit(true);e.currentTarget.focus({preventScroll:true});setZoomMenu(false);setMenu(null);
    const at=local({x:e.clientX,y:e.clientY}),c=presentedCamera(),p=world(at,c);
    changeCamera(c);
    if(e.nativeEvent.isTrusted)e.currentTarget.setPointerCapture(e.pointerId);
    pointers.current.set(e.pointerId,at);
    if(pointers.current.size===2){
      relationshipDrag.cancel();calloutDrag.cancel();
      const [a,b]=[...pointers.current.values()];pinch.current={camera:c,center:{x:(a.x+b.x)/2,y:(a.y+b.y)/2},distance:Math.max(1,Math.hypot(b.x-a.x,b.y-a.y))};updateDrag(null);return;
    }
    const make=(mode:Gesture["mode"],id?:string,leftEdge?:boolean)=>updateDrag({mode,pointer:e.pointerId,start:at,at,camera:c,id,leftEdge,moved:false});
    if(e.button===2){
      updateDrag({mode:"pan",pointer:e.pointerId,start:at,at,camera:c,moved:false,secondary:true});return;
    }
    if(e.button===1||e.altKey||spaceKey.current.down){if(spaceKey.current.down)spaceKey.current.panned=true;make("pan");return;}
    const showing=presentedIndex(),bucket=showing.near(p);
    for(let i=bucket.length-1;i>=0;i--){
      const n=bucket[i];
      if(collapseAt(n,p)){props.onToggleCollapse(n.id);return;}
    }
    const hovered=hover?showing.byId.get(hover):undefined;
    if(hovered&&quickAddAt(hovered,p,c.scale)){props.onAddChild?.(hovered.id);return;}
    if(props.onResizeImage&&!readOnly){
      let best:{id:string;rect:Box;corner:number;distance:number}|undefined;
      for(const id of selected){const n=showing.byId.get(id);if(!n)continue;const rect=placedImage(n,images.get(id));if(!rect)continue;
        for(const [i,corner] of imageCorners(rect).entries()){
          const dx=corner.x-p.x,dy=corner.y-p.y,distance=dx*dx+dy*dy;
          if(Math.abs(dx)<=7/c.scale&&Math.abs(dy)<=7/c.scale&&(!best||distance<best.distance))best={id,rect,corner:i,distance};
        }
      }
      if(best){updateDrag({mode:"image",pointer:e.pointerId,start:at,at,camera:c,id:best.id,image:{rect:best.rect,corner:best.corner,sheet},moved:false});return;}
    }
    for(let i=bucket.length-1;i>=0;i--){
      const n=bucket[i];
      const handle=resizeAt(n,p,c.scale);
      if(handle>=0){make("resize",n.id,handle===0);return;}
    }
    if(relationshipDrag.begin({pointerId:e.pointerId,screen:at,point:p,zoom:c.scale})){make("relationship");return;}
    const callout=calloutAt(p,c);
    if(callout){
      if(annotations.select(callout)&&calloutDrag.begin({topicId:callout.id,pointerId:e.pointerId,screen:at,point:p}))make("callout",callout.id);
      return;
    }
    const node=nodeAt(p),multi=e.metaKey||e.ctrlKey||e.shiftKey;
    if(!node){const annotation=annotationAt(p,c);if(annotation){annotations.select(annotation);return;}}
    annotations.clear();
    if(node){
      if(multi){toggleTopic(node.id);return;}
      const topic=topics.get(node.id);
      if(props.onToggleTask&&taskAt(node,p)){
        choose([node.id],node.id);props.onToggleTask(node.id,node.taskProgress===100?0:100);return;
      }
      const badge=badgeAt(node,p);
      if(badge){
        const target=badge.kind==="topicLink"&&topic?.link?topic.link.trim().slice(7):"";
        const linked=target&&(index.byId.get(target)??nodes.find(n=>n.id.toLowerCase()===target.toLowerCase()));
        if(linked){choose([linked.id]);centerOn(linked);}
        else{
          const jumpBadge=badge.kind==="notes"&&hasSource(node)&&Boolean(props.onJumpSource);
          choose([node.id],node.id,jumpBadge?"projection":undefined);
          if(jumpBadge)props.onJumpSource?.(node.id,new DOMRect(e.clientX,e.clientY,1,1));
          else setDetail(node.id);
        }
        return;
      }
      choose([node.id],node.id);
      if(!readOnly && node.id!==sheet.root.id && (props.onReparentTopic||props.onReorderTopic||props.onMoveFloating)){
        updateDrag({mode:"topic",pointer:e.pointerId,start:at,at,camera:c,id:node.id,moved:false,
          offset:{x:p.x-node.x,y:p.y-node.y}});return;
      }
      make("pan");return;
    }
    if(!multi)choose([]);
    if(!readOnly && (multi || e.pointerType!=="touch")){make("marquee");return;}
    make("pan");
  }
  function move(e:PointerEvent<HTMLCanvasElement>){
    const pointerId=e.pointerId,at=local({x:e.clientX,y:e.clientY});
    if(pointers.current.has(pointerId))pointers.current.set(pointerId,at);
    const d=drag.current;
    if(!pinch.current&&!d){applyMove(pointerId,at);return;}
    if(!pinch.current&&d?.pointer!==pointerId)return;
    // Remember a threshold crossing even if the pointer returns before rAF.
    if(d&&!d.moved&&Math.hypot(at.x-d.start.x,at.y-d.start.y)>(d.secondary?SECONDARY_PAN_THRESHOLD:POINTER_DRAG_THRESHOLD))
      drag.current={...d,moved:true};
    moves.schedule(()=>moveHandler.current(pointerId,at));
  }
  function applyMove(pointerId:number,at:Point){
    if(!canInteract())return;
    const c=presentedCamera();
    if(pinch.current && pointers.current.size>=2){
      const [a,b]=[...pointers.current.values()],start=pinch.current,ratio=Math.hypot(b.x-a.x,b.y-a.y)/start.distance;
      const scale=clampZoom(start.camera.scale*ratio),anchor=world(start.center,start.camera);
      showZoom();
      manual.current=true;changeCamera({x:(a.x+b.x)/2-anchor.x*scale,y:(a.y+b.y)/2-anchor.y*scale,scale});return;
    }
    const d=drag.current;
    if(!d||d.pointer!==pointerId){
      const p=world(at,c),shown=presentedIndex(),old=hoverRef.current.id;
      const previous=old?shown.byId.get(old):null;
      if(previous&&quickAddAt(previous,p,c.scale))return requestHover(previous.id,"quickAdd");
      for(const n of shown.near(p)){
        if(collapseAt(n,p))return requestHover(n.id,"collapse");
        if(resizeAt(n,p,c.scale)>=0)return requestHover(n.id,"resize");
      }
      const hit=nodeAt(p);
      // Keep the disclosure alive across the narrow gap before the '+' handle.
      if(!hit&&previous&&quickAdd&&c.scale>.35&&contains(previous,p,5))return requestHover(previous.id);
      requestHover(hit?.id??null,hit?(taskAt(hit,p)?"task":badgeAt(hit,p)?.kind):null);return;
    }
    if(d.mode==="relationship"){
      relationshipDrag.move({pointerId,screen:at,point:world(at,c)});
      const current=relationshipDrag.current();updateDrag(current?{...d,at,moved:current.moved}:null);return;
    }
    if(d.mode==="callout"){
      calloutDrag.move({pointerId,screen:at,point:world(at,c)});
      const current=calloutDrag.current();updateDrag(current?{...d,at,moved:current.moved}:null);return;
    }
    const dx=at.x-d.start.x,dy=at.y-d.start.y;
    const moved=d.moved||Math.hypot(dx,dy)>(d.secondary?SECONDARY_PAN_THRESHOLD:POINTER_DRAG_THRESHOLD);if(!moved)return;
    if(d.mode==="pan"){if(spaceKey.current.down)spaceKey.current.panned=true;manual.current=true;changeCamera({...d.camera,x:d.camera.x+dx,y:d.camera.y+dy});}
    updateDrag({...d,at,moved});
  }
  function up(e:PointerEvent<HTMLCanvasElement>,cancelled=false){
    const pointerId=e.pointerId;
    const active=drag.current;
    if(pinch.current||active?.pointer===pointerId)moves.cancel();
    // A pointerup can carry the only sample beyond the drag threshold.
    if(!cancelled&&canInteract()&&(pinch.current||active?.pointer===pointerId&&active.mode==="pan")){
      const end=local({x:e.clientX,y:e.clientY});
      if(pointers.current.has(pointerId))pointers.current.set(pointerId,end);
      applyMove(pointerId,end);
    }
    pointers.current.delete(pointerId);
    if(pinch.current){if(pointers.current.size<2)pinch.current=null;updateDrag(null);return;}
    const d=drag.current;
    if(!d||d.pointer!==pointerId)return;
    const previous=lastDrop.current;
    updateDrag(null);
    if(d.mode==="relationship"){
      if(cancelled)relationshipDrag.cancel(e.pointerId);
      else{const at=local({x:e.clientX,y:e.clientY});relationshipDrag.move({pointerId:e.pointerId,screen:at,point:world(at,presentedCamera())});relationshipDrag.end(e.pointerId);}
      return;
    }
    if(d.mode==="callout"){
      if(cancelled)calloutDrag.cancel(e.pointerId);
      else{const at=local({x:e.clientX,y:e.clientY});calloutDrag.move({pointerId:e.pointerId,screen:at,point:world(at,presentedCamera())});calloutDrag.end(e.pointerId);}
      return;
    }
    if(d.secondary){
      secondaryContext.current=true;
      if(!cancelled&&!d.moved)openContextMenu(local({x:e.clientX,y:e.clientY}));
      return;
    }
    if(!canInteract()||cancelled||readOnly||d.mode==="pan")return;
    const at=local({x:e.clientX,y:e.clientY}),p=world(at,presentedCamera());
    if(!d.moved&&Math.hypot(at.x-d.start.x,at.y-d.start.y)<=POINTER_DRAG_THRESHOLD)return;
    if(d.mode==="marquee"){const rect=between(world(d.start,d.camera),p),ids=index.inRect(rect).map(n=>n.id);choose([...selected,...ids]);}
    if(d.mode==="resize"&&d.id){
      const n=index.byId.get(d.id);if(!n)return;
      const width=resizedWidth(n.width,at.x-d.start.x,d.camera.scale,!!d.leftEdge);
      if(Math.abs(width-n.width)>2)props.onResizeTopic?.(d.id,width);
    }
    if(d.mode==="image"&&d.id&&d.image&&sheet===d.image.sheet){
      const rect=resizedImage(d.image.rect,d.image.corner,(at.x-d.start.x)/d.camera.scale,(at.y-d.start.y)/d.camera.scale);
      if(Math.abs(rect.width-d.image.rect.width)>.01||Math.abs(rect.height-d.image.rect.height)>.01)props.onResizeImage?.(d.id,rect.width,rect.height);
    }
    if(d.mode==="topic"&&d.id){
      const target=validDrop(d.id,p,presentedCamera().scale,previous);
      if(target?.side==="child")props.onReparentTopic?.(d.id,target.target);
      else if(target)props.onReorderTopic?.(d.id,target.target,target.side);
      else if(!nodeAt(p) && (sheet.options.freePosition||sheet.floating.some(t=>t.id===d.id))){
        const node=index.byId.get(d.id);if(node){const start=world(d.start,d.camera);props.onMoveFloating?.(d.id,{x:node.x+node.width/2+p.x-start.x,y:node.y+node.height/2+p.y-start.y});}
      }
    }
  }
  function performKey(e:CanvasKeys&{repeat?:boolean;code?:string},source:"dom"|"live"):boolean{
    if(e.key==="Escape"&&(drag.current||pinch.current)){
      relationshipDrag.cancel();calloutDrag.cancel();
      secondaryContext.current=!!drag.current?.secondary;pointers.current.clear();pinch.current=null;updateDrag(null);return true;
    }
    if(editing.current||annotations.editing()||menu||zoomMenu)return false;
    if(e.key==="Escape"&&props.onCancelTool?.())return true;
    const annotation=annotations.current(),unmodified=!e.ctrlKey&&!e.metaKey&&!e.shiftKey&&!e.altKey;
    if(annotation){
      if(unmodified&&e.key==="Escape"){annotations.clear();return true;}
      if(unmodified&&(e.key==="Delete"||e.key==="Backspace")){if(!readOnly)annotations.remove(annotation);return true;}
      if(!e.ctrlKey&&!e.metaKey&&e.key==="Enter"){beginAnnotation(annotation);return true;}
      if(e.key==="Tab")return true;
    }
    if(e.key==="Escape"&&props.focused&&props.onToggleFocus){props.onToggleFocus();return true;}
    if(e.key==="Escape"&&unmodified&&props.zen&&props.onExitZen){props.onExitZen();return true;}
    if(e.key==="Escape"&&!e.ctrlKey&&!e.metaKey&&!e.shiftKey&&!e.altKey){choose([sheet.root.id]);return true;}
    if(e.key===" "&&!e.ctrlKey&&!e.metaKey&&!e.shiftKey&&!e.altKey){
      if(!spaceKey.current.down)spaceKey.current={down:true,panned:false};
      return true;
    }
    if(!e.ctrlKey&&!e.metaKey&&!e.altKey&&(e.key==="ContextMenu"||(e.shiftKey&&e.key==="F10"))){openContextMenu(commandAnchor());return true;}
    const mod=hasPrimaryModifier(e,useAexusStore.getState().platform),node=selectedTopicId?index.byId.get(selectedTopicId):undefined;
    let action:(()=>void)|undefined;
    if(mod&&(e.key==="0"||e.key===")"||e.code==="Digit0")){
      if(e.shiftKey&&!e.altKey)zoomTo(1,commandAnchor());else if(!e.shiftKey&&!e.altKey)fit();else return false;
      return true;
    }
    if(e.altKey&&!mod&&!readOnly&&node?.parentId&&(e.key==="ArrowUp"||e.key==="ArrowDown")&&props.onReorderTopic){
      const siblings=modelTopics.get(node.parentId)?.children??[],i=siblings.findIndex(t=>t.id===node.id);
      const target=siblings[i+(e.key==="ArrowUp"?-1:1)];
      if(!target)return false;props.onReorderTopic(node.id,target.id,e.key==="ArrowUp"?"before":"after");return true;
    }
    if(mod&&e.altKey&&!e.shiftKey){
      const isCopy=e.key.toLowerCase()==="c"||e.code==="KeyC";
      const isPaste=e.key.toLowerCase()==="v"||e.code==="KeyV";
      const styleAction=isCopy?props.nodeMenuActions?.copyStyle:isPaste&&!readOnly?props.nodeMenuActions?.pasteStyle:undefined;
      if(styleAction){styleAction();return true;}
    }
    if(e.altKey&&!(e.key==="Enter"&&!mod))return false;
    if(mod){
      if(e.key===";"&&!e.shiftKey&&!e.altKey)action=props.onFocusSelection??props.onToggleFocus;
      const operation=({c:"copy",x:"cut",v:"paste"} as Record<string,BranchOperation>)[e.key.toLowerCase()];
      if(operation&&!e.shiftKey&&(operation==="copy"||!readOnly)){
        action=(source==="dom"?props.nodeMenuActions?.[operation]:undefined)??(props.onBranchClipboard?()=>{if(operation!=="cut"||[...selected].some(id=>id!==sheet.root.id))props.onBranchClipboard?.(operation,clipboard.current);}:undefined);
      }
      if(!readOnly&&(e.key==="/"||e.key==="?")){
        if(node){if(e.shiftKey)props.onToggleDescendantCollapse?.(node.id);else props.onToggleCollapse(node.id);}
        return true;
      }
      if(!readOnly&&!e.shiftKey&&e.key.toLowerCase()==="d")action=props.nodeMenuActions?.duplicate;
      if(!readOnly&&((e.key.toLowerCase()==="l"&&!e.shiftKey)||(e.key.toLowerCase()==="r"&&e.shiftKey)))
        return props.onRelationshipShortcut?.(e.shiftKey?"r":"l",source)??false;
      if(!readOnly&&node){
        if(e.key.toLowerCase()==="b")action=e.shiftKey?props.onAddBoundary:props.onToggleBold;
        if(e.key==="]"&&!e.shiftKey)action=props.onAddSummary;
        if(e.key==="Enter"&&!e.shiftKey)action=props.onAddParent;
      }
      if(e.key==="="||e.key==="+")action=()=>step(1);
      if(e.key==="-")action=()=>step(-1);
      if(e.key.toLowerCase()==="a"&&!readOnly)action=()=>choose(nodes.map(n=>n.id),node?.id);
    }else if(e.key.startsWith("Arrow")){
      const next=navigation.destination(e.key,e.shiftKey);
      // Selection reveal already pans by the minimum needed to clear the inspector.
      if(next)action=()=>choose(next.ids,next.id);
    }else if(node){
      if(!readOnly){
        if(e.key==="F2")action=()=>beginEdit(node);
        if(e.key===" "&&!e.shiftKey)action=()=>{if(!spaceKey.current.down)spaceKey.current={down:true,panned:false};};
        if(!action&&Array.from(e.key).length===1&&e.key!==" "&&!/[\u0000-\u001f\u007f-\u009f\uf700-\uf8ff]/.test(e.key)&&!e.altKey)action=()=>beginEdit(node,e.key);
        if(e.key==="Enter")action=e.shiftKey||e.altKey?props.onAddSiblingBefore:props.onAddSibling;
        if(e.key==="Tab")action=e.shiftKey?props.onAddParent:props.onAddChild;
        if((e.key==="Delete"||e.key==="Backspace")&&!e.shiftKey&&node.id!==sheet.root.id)action=props.onDeleteTopic;
      }
    }
    if(!action)return false;
    action();return true;
  }
  function releaseKey(e:CanvasKeys){
    if(e.key!==" "||!spaceKey.current.down)return false;
    const state=spaceKey.current;spaceKey.current={down:false,panned:false};
    const node=selectedTopicId?presentedIndex().byId.get(selectedTopicId):undefined;
    if(!state.panned&&node)beginEdit(node);return true;
  }
  function key(e:KeyboardEvent<HTMLCanvasElement>){
    if(!canInteract()||e.defaultPrevented||e.nativeEvent.keyCode===229)return;
    if(!e.nativeEvent.isComposing&&performKey(e,"dom")){e.preventDefault();e.stopPropagation();}
  }
  const selectAllTopicsRef = useRef<() => void>(() => {});
  selectAllTopicsRef.current = () => {
    if (readOnly || !canInteract() || hasModalFocus() || hasInputFocus()) return;
    if (!canvas.current?.offsetWidth) return;
    const active = presentedIndex();
    const node = selectedTopicId ? active.byId.get(selectedTopicId) : undefined;
    choose(Array.from(active.byId.keys()), node?.id);
  };
  useEffect(() => {
    const onMenu = (event: Event) => {
      if ((event as CustomEvent<string>).detail !== "edit.select_all") return;
      selectAllTopicsRef.current();
    };
    window.addEventListener("aexus-menu-action", onMenu);
    return () => window.removeEventListener("aexus-menu-action", onMenu);
  }, []);
  function systemClipboard(event:ClipboardEvent<HTMLCanvasElement>,operation:BranchOperation){
    if(event.defaultPrevented||!canInteract()||editing.current||annotations.editing()||menu||zoomMenu||
      (readOnly&&operation!=="copy")||document.activeElement!==event.currentTarget)return;
    const action=props.nodeMenuActions?.[operation];
    if(!action)return;
    event.preventDefault();event.stopPropagation();action();
  }
  function inlineInput():HTMLTextAreaElement|null {
    return rootInput.current??host.current?.querySelector<HTMLTextAreaElement>(".gs-annotation-editor")??null;
  }
  function liveState():CanvasLiveState {
    const element=host.current,input=inlineInput();
    return {showMinimap:!!element?.querySelector(".gs-minimap"),
      editingID:input?.dataset.topicId??input?.dataset.annotationId??null,
      detailsTopicID:element?.querySelector<HTMLElement>(".gs-detail")?.dataset.topicId??null,
      selectedNodeIDs:[...rendered.current.selection]};
  }
  function insertEditorText(text:string) {
    if(annotations.editing()){
      const editor=annotations.editorRef.current;
      if(!editor?.active())throw new Error("No unmarked annotation editor is active");
      editor.insert(text);return;
    }
    const element=rootInput.current,value=editing.current;
    if(!element||!value||composing.current||element!==document.activeElement)throw new Error("No unmarked topic title editor is active");
    element.setRangeText(text,element.selectionStart,element.selectionEnd,"end");
    const next={...value,text:element.value};editing.current=next;setEdit(next);
  }
  function editorShortcut(keys:CanvasKeys):boolean {
    if(composing.current)return false;
    const count=Number(keys.metaKey)+Number(keys.ctrlKey)+Number(keys.shiftKey)+Number(keys.altKey);
    if(keys.key==="Enter"&&count===1){insertEditorText("\n");return true;}
    if(keys.key==="Tab"&&(!count||(keys.shiftKey&&count===1))){
      const current=editing.current;
      const add=keys.shiftKey?props.onAddParent:props.onAddChild;
      if(current&&!add)return false;
      const stillSelected=!!current&&current.id===selectedTopicId&&topics.has(current.id);
      finishEdit(true);canvas.current?.focus({preventScroll:true});
      if(stillSelected)add?.();return true;
    }
    if(count===0&&(keys.key==="Escape"||keys.key==="Enter")){
      finishEdit(keys.key==="Enter");canvas.current?.focus({preventScroll:true});return true;
    }
    return false;
  }
  function liveKey(keys:CanvasKeys):boolean {
    if(!canInteract())return false;
    if(annotations.editing())return annotations.editorRef.current?.key(keys)??false;
    const input=rootInput.current;
    if(!input||document.activeElement!==input){
      if(keys.key==="Escape"&&(detail||menu||zoomMenu)){setDetail(null);setMenu(null);setZoomMenu(false);return true;}
      return performKey(keys,"live");
    }
    if(editorShortcut(keys))return true;
    if(composing.current||keys.altKey)return false;
    const mod=keys.metaKey||keys.ctrlKey,start=input.selectionStart,end=input.selectionEnd;
    if(mod&&keys.key.toLowerCase()==="a"){input.select();return true;}
    if(mod)return false;
    if(keys.key==="Backspace"||keys.key==="Delete"){
      if(start===end){
        const before=[...input.value.slice(0,start)].pop()?.length??0,after=[...input.value.slice(start)][0]?.length??0;
        input.setSelectionRange(keys.key==="Backspace"?start-before:start,keys.key==="Delete"?end+after:end);
      }
      insertEditorText("");return true;
    }
    if(keys.key.length===1){insertEditorText(keys.key);return true;}
    return false;
  }
  function canvasAction(action:CanvasLiveAction,argv:readonly string[],signal?:AbortSignal):Promise<CanvasLiveState> {
    const element=canvas.current;
    if(!element||!layout)throw new Error("The map canvas is not ready");
    const origin=element.getBoundingClientRect();
    const pointFor=(p:Point)=>{const v=screen(p,presentedCamera());return {x:v.x+origin.left,y:v.y+origin.top};};
    const worldAt=(p:Point)=>world({x:p.x-origin.left,y:p.y-origin.top},presentedCamera());
    return performCanvasLive({
      canvas:element,editor:inlineInput(),
      active:()=>canInteract()&&host.current?.contains(element)===true&&rendered.current.sheet.id===sheet.id,
      busy:()=>!!drag.current||!!pinch.current||composing.current,
      state:liveState,minimap:()=>setMini(v=>!v),
      details(){
        const id=selectedTopicId;
        if(!id||!index.byId.has(id))throw new Error("Select a visible topic first");
        setDetail(id);return id;
      },
      topic(selector){
        let id=selector==="root"?sheet.root.id:selector;
        if(!topics.has(id)){
          const matches=[...topics.values()].filter(t=>t.id.toLowerCase()===selector.toLowerCase()||t.foreignID===selector||t.title===selector);
          if(matches.length!==1)throw new Error(matches.length?"Topic title is ambiguous":"Topic not found in the active sheet");
          id=matches[0].id;
        }
        const node=presentedIndex().byId.get(id);
        if(!node)throw new Error("Topic is not in the visible layout");
        const middle={x:node.x+node.width/2,y:node.y+node.height/2};
        if(calloutAt(middle)||nodeAt(middle)?.id!==id)throw new Error("This topic is obscured by another canvas item");
        return {id,point:pointFor(middle)};
      },
      floatingTarget(){
        const candidates=[[usable-24,size.height-24],[24,size.height-24],[usable-24,24],[24,24]];
        for(const [x,y] of candidates){
          const p={x:origin.left+x,y:origin.top+y};
          const point=worldAt(p),radius=32/presentedCamera().scale;
          const nearby=presentedIndex().inRect({x:point.x-radius,y:point.y-radius,width:radius*2,height:radius*2});
          if(!nearby.length&&!calloutAt(point)&&!annotationAt(point)&&document.elementFromPoint(p.x,p.y)===element)return p;
        }
        throw new Error("No exposed empty canvas corner for a floating topic");
      },
      checkDrop(id,target,p){
        if(readOnly||id===sheet.root.id)throw new Error("This topic cannot be dragged");
        if(target==="floating"){
          if(!props.onMoveFloating||!(sheet.options.freePosition||sheet.floating.some(t=>t.id===id)))throw new Error("Free positioning is not enabled for this topic");
          const expected=worldAt(p);
          return ()=>{const pos=rendered.current.sheet.floating.find(t=>t.id===id)?.position;return !!pos&&Math.abs(pos.x-expected.x)<1&&Math.abs(pos.y-expected.y)<1;};
        }
        const drop=validDrop(id,worldAt(p));
        if(!drop||drop.target!==target||drop.side!=="child")throw new Error("Invalid or unsupported drop target");
        return ()=>rendered.current.topics.get(target)?.children.some(t=>t.id===id)===true;
      },
      checkDouble(p){
        const point=worldAt(p),callout=calloutAt(point),node=callout?null:nodeAt(point);
        const annotation=callout??(!node?annotationAt(point):null);
        if(readOnly||(!node&&!annotation&&!props.onAddFloatingAt))throw new Error("No editable canvas item or floating insertion target at this point");
        if(annotation){
          if(!props.onRenameAnnotation)throw new Error("This annotation has no editable text responder");
          return ()=>{const draft=annotations.editing();return draft?.sheetID===sheet.id&&draft.annotation.kind===annotation.kind&&draft.annotation.id===annotation.id&&annotations.editorRef.current?.active()===true;};
        }
        const before=new Set(sheet.floating.map(t=>t.id));
        return ()=>node?liveState().editingID===node.id:rendered.current.sheet.floating.some(t=>!before.has(t.id));
      },
      key:liveKey,insert:insertEditorText
    },action,argv,signal);
  }
  const editingNode=edit?index.byId.get(edit.id):undefined,editAt=editingNode?screen(editingNode,view):null;
  const miniBounds=bounds?{x:bounds.x-20,y:bounds.y-20,width:bounds.width+40,height:bounds.height+40}:null;
  const detailTopic=detail?topics.get(detail):undefined;
  const selectedNode=selectedTopicId?index.byId.get(selectedTopicId):undefined;
  const menuNode=menu?.target?.kind==="topic"?index.byId.get(menu.target.id):undefined;
  const menuAnnotation=menu?.target&&menu.target.kind!=="topic"?menu.target:null;
  function dismissMenu(){setMenu(null);canvas.current?.focus({preventScroll:true});}
  const command=(label:string,action?:()=>void)=>action?<button key={label} type="button" role="menuitem" onClick={()=>{dismissMenu();action();}}>{label}</button>:null;
  const insetStyle={right:size.width-usable+12};
  const annotationDraft=annotations.draft,annotationContext=canvas.current?.getContext("2d");
  const annotationLayout=presentedLayout(),annotationCamera=presentedCamera();
  const annotationBounds=annotationDraft&&annotationLayout&&annotationContext?annotationEditorRect(annotationContext,annotationLayout,sheet,topics,annotationDraft.annotation,annotationCamera.scale):null;
  const annotationAtScreen=annotationBounds?{...screen(annotationBounds,annotationCamera),width:annotationBounds.width*annotationCamera.scale,height:annotationBounds.height*annotationCamera.scale}:null;
  const annotationColors=annotationEditorColors(annotationDraft?.annotation??null,sheet,annotationLayout,{paper:palette.current?.paper??"var(--card-bg)",ink:palette.current?.ink??"var(--primary-text)",dark:isDark},topics);
  useLayoutEffect(()=>{if(annotationDraft&&!annotationBounds)annotations.cancel();},[annotationDraft?.annotation,!!annotationBounds]);
  const legendMarkers = useMemo(() => {
    if (!sheet.showLegend) return [];
    const seen = new Set<string>();
    for (const topic of topics.values()) {
      for (const m of topic.markers) seen.add(m);
    }
    return [...seen];
  }, [sheet.showLegend, topics]);
  const modifyingWorkbook=!!edit || !!annotationDraft || (!!gesture?.moved && (gesture.mode==="topic"||gesture.mode==="resize"||gesture.mode==="image"||gesture.mode==="relationship"||gesture.mode==="callout"));
  return <div ref={host} className="gs-surface" data-graph-surface="" data-selected-annotation-kind={annotations.selected?.kind} data-selected-annotation-id={annotations.selected?.id} data-workbook-editing={modifyingWorkbook?"true":undefined}>
    <canvas ref={canvas} tabIndex={0} className="gs-canvas" style={{cursor:gesture?.mode==="image"?(gesture.image?.corner===0||gesture.image?.corner===2?"nwse-resize":"nesw-resize"):gesture?.mode==="resize"?"ew-resize":gesture?.mode==="pan"&&gesture.moved?"grabbing":dragged?"grabbing":hoverBadge==="resize"?"ew-resize":hoverBadge?"pointer":"default"}}
      aria-label={tr("脑图画布","Mind map canvas")+(selectedNode?" · "+selectedNode.title:"")}
      onPointerDown={down} onPointerMove={move} onPointerUp={e=>up(e)} onPointerCancel={e=>up(e,true)}
      onLostPointerCapture={e=>{
        if(pinch.current||drag.current?.pointer===e.pointerId)moves.cancel();
        pointers.current.delete(e.pointerId);if(pointers.current.size<2)pinch.current=null;relationshipDrag.cancel(e.pointerId);calloutDrag.cancel(e.pointerId);
        if(drag.current?.pointer===e.pointerId){secondaryContext.current=!!drag.current.secondary;updateDrag(null);}
      }}
      onPointerLeave={()=>{if(!drag.current)requestHover(null);}} onKeyDown={key}
      onCopy={event=>systemClipboard(event,"copy")} onCut={event=>systemClipboard(event,"cut")} onPaste={event=>systemClipboard(event,"paste")}
      onKeyUp={e=>{if(canInteract()&&releaseKey(e)){e.preventDefault();e.stopPropagation();}}}
      onBlur={()=>{spaceKey.current={down:false,panned:false};}}
      onDoubleClick={e=>{if(!canInteract())return;
        const c=presentedCamera(),p=world(local({x:e.clientX,y:e.clientY}),c),callout=calloutAt(p);
        for(const n of presentedIndex().near(p)){
          if(collapseAt(n,p))return;
          if(resizeAt(n,p,c.scale)>=0){props.onResizeTopic?.(n.id,null);return;}
        }
        if(callout){beginAnnotation(callout);return;}const node=nodeAt(p);
        if(node)beginEdit(node);else{const annotation=annotationAt(p);if(annotation)beginAnnotation(annotation);else if(!readOnly)props.onAddFloatingAt?.(p);}}}
      onContextMenu={e=>{
        e.preventDefault();
        if(drag.current?.secondary)return;
        if(e.button===2&&secondaryContext.current){secondaryContext.current=false;return;}
        openContextMenu(local({x:e.clientX,y:e.clientY}));
      }}>
      {sheet.root.title}
    </canvas>
    {!layout&&<div role="status" className="gs-loading">{tr("正在布局脑图…","Laying out mind map…")}</div>}
    {layout && props.filterIds && !nodes.length && <div role="status" className="gs-filter-empty">
      <strong>{tr("没有符合当前筛选条件的卡片","No cards match these filters")}</strong>
      {props.onClearFilter&&<button type="button" onClick={props.onClearFilter}>{tr("清空筛选","Clear filters")}</button>}
    </div>}
    {edit && editingNode && editAt && <textarea ref={rootInput} data-topic-id={edit.id} className="gs-editor" aria-label={tr("主题名称","Topic title")}
      style={{left:editAt.x,top:editAt.y,width:Math.max(44,editingNode.width*view.scale),height:Math.max(25,editingNode.height*view.scale),fontSize:Math.min(100,Math.max(10,editingNode.fontSize*view.scale))}}
      value={edit.text} onChange={e=>{const next={...edit,text:e.target.value};editing.current=next;setEdit(next);}}
      onCompositionStart={e=>{composing.current=true;e.currentTarget.dataset.composing="true";}} onCompositionEnd={e=>{
        composing.current=false;e.currentTarget.dataset.composing="false";
        const current=editing.current;if(current){const next={...current,text:e.currentTarget.value};editing.current=next;setEdit(next);}
        if(document.activeElement!==e.currentTarget)finishEdit(true);
      }}
      onBlur={e=>{const input=e.currentTarget;if(composing.current){queueMicrotask(()=>{if(composing.current&&editing.current&&input.isConnected&&rootInput.current===input&&scope?.active()!==false)input.focus({preventScroll:true});});}else finishEdit(true);}}
      onKeyDown={e=>{e.stopPropagation();if(scope?.active()===false||e.nativeEvent.isComposing||e.nativeEvent.keyCode===229||composing.current)return;if(editorShortcut(e))e.preventDefault();}}/>}
    {annotationDraft&&annotationAtScreen&&<GraphAnnotationEditor ref={annotations.editorRef} annotation={annotationDraft.annotation} rect={annotationAtScreen}
      value={annotationDraft.value} zoom={annotationCamera.scale} viewportWidth={usable} background={annotationColors.background}
      foreground={annotationColors.foreground} accent={palette.current?.accent??"var(--accent)"}
      onChange={annotations.change} onCommit={annotations.finish} onCancel={annotations.cancel} onCompositionChange={value=>{composing.current=value;}}/>}
    {menu&&<GraphContextMenu point={menu.point} width={usable} height={size.height} label={tr("脑图操作","Mind map actions")} onDismiss={dismissMenu}>
      {menuAnnotation&&<>
        {!readOnly&&command(menuAnnotation.kind==="relationship"?tr("编辑联系文字","Edit Label"):menuAnnotation.kind==="summary"?tr("编辑概要","Edit Summary"):menuAnnotation.kind==="callout"?tr("编辑标注","Edit Callout"):tr("编辑标题","Edit Title"),()=>beginAnnotation(menuAnnotation))}
        {!readOnly&&menuAnnotation.kind==="relationship"&&<>
          {command(tr("反转方向","Reverse Direction"),props.onRelationshipAction?()=>props.onRelationshipAction?.(menuAnnotation.id,"reverse"):undefined)}
          {command(tr("重置控制点","Reset Control Points"),props.onRelationshipAction?()=>props.onRelationshipAction?.(menuAnnotation.id,"reset"):undefined)}
        </>}
        {!readOnly&&menuAnnotation.kind==="callout"&&command(tr("重置位置","Reset Position"),props.onResetCalloutPosition?()=>props.onResetCalloutPosition?.(menuAnnotation.id):undefined)}
        {!readOnly&&<hr/>}
        {!readOnly&&command(menuAnnotation.kind==="boundary"?tr("删除外框","Delete Boundary"):menuAnnotation.kind==="summary"?tr("删除概要","Delete Summary"):menuAnnotation.kind==="callout"?tr("删除标注","Delete Callout"):tr("删除联系","Delete Relationship"),()=>{annotations.remove(menuAnnotation);})}
      </>}
      {menuNode&&<GraphNodeContextMenu key={menuNode.id} menuNode={menuNode} topic={topics.get(menuNode.id)}
        selectionCount={selected.size} rootID={sheet.root.id} sheetSkeleton={sheet.skeleton} skeletons={props.skeletons} readOnly={readOnly}
        focusID={props.focusTopicId} text={tr} command={/Mac|iPhone|iPad/.test(navigator.platform)?"⌘":"Ctrl+"}
        selectionGuard={()=>canInteract()&&rendered.current.sheet.id===menu.sheetID&&menu.selection.length===rendered.current.selection.length&&menu.selection.every((id,index)=>rendered.current.selection[index]===id)}
        onDismiss={dismissMenu} actions={{
          copy:props.onBranchClipboard?()=>props.onBranchClipboard?.("copy",clipboard.current):undefined,
          cut:props.onBranchClipboard?()=>{if(menuNode.id!==sheet.root.id||selected.size>1)props.onBranchClipboard?.("cut",clipboard.current);}:undefined,
          paste:menuPaste,
          child:props.onAddChild?()=>props.onAddChild?.(menuNode.id):undefined,
          sibling:props.onAddSibling,siblingBefore:props.onAddSiblingBefore,parent:props.onAddParent,
          focus:props.onFocusSelection??props.onToggleFocus,collapse:()=>props.onToggleCollapse(menuNode.id),
          boundary:props.onAddBoundary,summary:props.onAddSummary,relationship:props.onAddRelationship,delete:props.onDeleteTopic,
          ...props.nodeMenuActions,
        }}/>}
      {!menu.target&&!readOnly&&command(tr("新建浮动卡片","New floating card"),props.onAddFloatingAt?()=>props.onAddFloatingAt?.(menu.worldPoint):undefined)}
      {!menu.target&&!readOnly&&command(tr("粘贴","Paste"),menuPaste)}
      {!menu.target&&command(tr("适应窗口","Fit map"),fit)}
      {!menu.target&&!readOnly&&props.nodeMenuActions?.expandAll&&command(tr("展开全部","Expand All"),props.nodeMenuActions.expandAll)}
      {!menu.target&&!readOnly&&props.nodeMenuActions?.collapseAll&&command(tr("折叠全部","Collapse All"),props.nodeMenuActions.collapseAll)}
    </GraphContextMenu>}
    {detailTopic&&<GraphTopicDetails topic={detailTopic} resources={props.resources} right={insetStyle.right} text={tr}
      onClose={()=>{setDetail(null);canvas.current?.focus({preventScroll:true});}}
      onJumpSource={props.onJumpSource&&hasSource(index.byId.get(detailTopic.id))?anchor=>props.onJumpSource?.(detailTopic.id,anchor):undefined}/>}
    {mini&&miniBounds&&<svg className="gs-minimap" style={insetStyle} role="img" aria-label={tr("脑图导航，点击定位","Map overview, click to navigate")}
      viewBox={[miniBounds.x,miniBounds.y,miniBounds.width,miniBounds.height].join(" ")}
      onPointerDown={e=>{const svg=e.currentTarget,matrix=svg.getScreenCTM();if(!matrix)return;const p=new DOMPoint(e.clientX,e.clientY).matrixTransform(matrix.inverse()),c=camera.current;
        manual.current=true;changeCamera({...c,x:usable/2-p.x*c.scale,y:size.height/2-p.y*c.scale});}}>
      <MinimapNodes nodes={nodes}/>
      <rect x={-view.x/view.scale} y={-view.y/view.scale} width={usable/view.scale} height={size.height/view.scale} fill="var(--selection-fill)" stroke="var(--accent)" strokeWidth={1.4} vectorEffect="non-scaling-stroke"/>
    </svg>}
    {sheet.showLegend && legendMarkers.length > 0 && <aside className="gs-marker-legend" aria-label={tr("图标图例","Marker legend")}>
      <strong>{tr("图例","Legend")}</strong>
      <ul>{legendMarkers.map(id => <li key={id}><LegendGlyph id={id}/><span>{id.replace(/^priority-/, tr("优先级 ","Priority ")).replace(/^task-/, tr("进度 · ","Task · ")).replace(/^flag-/, tr("旗帜 · ","Flag · ")).replace(/^star-?/, tr("星标 ","Star ")).replace(/^smiley-/, tr("表情 · ","Face · ")).replace(/^symbol-/, tr("符号 · ","Symbol · ")).replace(/^arrow-/, tr("箭头 · ","Arrow · "))}</span></li>)}</ul>
    </aside>}
    <span className="gs-zoom-flash" ref={zoomHUD} aria-hidden="true"/>
    {layout&&<GraphCanvasControls scale={view.scale} usableWidth={usable} height={size.height}
      right={size.width-usable+(inspectorInset>0?10:12)} edgeInset={inspectorInset>0?10:12}
      minimap={mini} focused={!!props.focused} hasSelection={!!selectedNode} zoomOpen={zoomMenu} text={tr}
      onToggleFocus={props.onToggleFocus} onToggleMinimap={()=>setMini(value=>!value)} onZoomOpen={setZoomMenu}
      onStep={step} onZoom={(scale,animate)=>zoomTo(scale,commandAnchor(),animate)} onFit={fit}/>}
  </div>;
}
