import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, PointerEvent as Pointer, ReactNode, RefCallback } from "react";
import "./EpubPagination.css";
import "./ReaderPane.css";
import { useEpubInkGeometry } from "./epubInkGeometry";
import { useEpubColumns } from "./epubPagination";
import type { ExcerptPageMargin } from "./ReaderExcerptMenu";
import type { ReaderSelectionOwner, ReaderSelectionToken } from "./readerSelection";
import { readerHighlight } from "./readerHighlight";
import { smoothInkPath, inkHitPolyline } from "./inkGeometry";
import { usePdfPageContent } from "./usePdfPageContent";
import { afterPdfPaint } from "./pdfPresentation";
import { pdfPageSource, type PdfSelectionLines } from "./pdfSelectionLines";
import { useText } from "../../store/i18n";
import { api } from "../../api/tauri";
import { canUseNativeContextMenu, showNativeContextMenu } from "../../api/nativeContextMenu";
import { useAexusStore } from "../../store/useAexusStore";
import { HIGHLIGHT_PALETTE } from "../../types/aexus";
import { isDarkTheme } from "../../types/themePresets";
import type { AexusDocument, CodablePoint, CodableRect, Excerpt, PageAnnotation, PdfExtendedNote, PdfRenderedTile, PdfTextSpan, ReaderToolMode, ThemePreset } from "../../types/aexus";
import { atPointer, bounds, cropDomPage, cropPage, hasUsableOutline, pageRect, rasterPoint, pdfHighlightRuns, projectQuotes, selectionIn } from "./pageGeometry";

export interface ExcerptDraft {
  page: number;
  text: string;
  rects: CodableRect[];
  outline?: CodablePoint[];
  kind: Excerpt["kind"];
  textGeometryAnchor?: Excerpt["textGeometryAnchor"];
  imagePngBase64?: string;
  mediaRange?: { startMs: number; endMs: number };
}
type Point = CodablePoint;
type Gesture = { id: number; tool: ReaderToolMode; points: Point[]; client: Point; scroll: Point; selection: ReaderSelectionToken };
interface PageProps {
  selectionLines:PdfSelectionLines;
  selectionOwner:ReaderSelectionOwner;
  estimatedPdfAspect?:number;
  activePdfPage?:boolean;
  epubSpread?:boolean;textMargin?:boolean;pageMargin?:ExcerptPageMargin;contentGeneration?:number; doc: AexusDocument; index: number; study: string; tool: ReaderToolMode; color: number; penWidth: number;
  annotations: PageAnnotation[]; excerpts: Excerpt[]; draft?: ExcerptDraft | null; activeExcerpt?: string; layerId?: string; referenceLayerId?: string | null; bindsTextboxes?: boolean;
  notes: PdfExtendedNote[]; onEditNote:(note:PdfExtendedNote)=>void;
  onDeleteNote?:(note:PdfExtendedNote)=>void;
  onPick: (item: Excerpt) => void; onDraft: (draft: ExcerptDraft, token: ReaderSelectionToken) => boolean | void;
  onDeleteExcerpt?: (item: Excerpt) => void;
  onOpenCard?: (item: Excerpt) => void;
  onTextbox: (value:PageAnnotation)=>void; onInk: (value: PageAnnotation) => void; onErase: (id: string) => void;
  onNote: (page: number, anchorY: number,anchorX:number,mode?:"embedded"|"margin") => void;
  onError: (error: unknown) => void;
  onRatio?: (heightOverWidth: number, widthPt:number,heightPt:number,matrix?:readonly number[]) => void;
  jumpRect?: CodableRect; jumpKey?: number; jumpColor?: number; jumpQuoteId?: string; jumpInkId?: string;
  jumpMarkerRef?: RefCallback<HTMLSpanElement>;
  imageUrl?: string; children?: ReactNode;
}
export function tileAffine(tile:Pick<PdfRenderedTile,"displayToPage">|null):readonly number[]|undefined{
  const matrix=tile&&"displayToPage" in tile?tile.displayToPage:null;
  return Array.isArray(matrix)&&matrix.length===6&&matrix.every(n=>typeof n==="number"&&Number.isFinite(n))?matrix:undefined;
}
const palette = (index: number) => HIGHLIGHT_PALETTE[index] ?? HIGHLIGHT_PALETTE[0];
const position = (r: CodableRect): CSSProperties => ({
  left: r.x * 100 + "%", top: r.y * 100 + "%", width: r.width * 100 + "%", height: r.height * 100 + "%"
});
const pointString = (points: Point[]) => points.map(p => p.x * 1000 + "," + p.y * 1000).join(" ");
const Ink = memo(function Ink({ a, w, h, scale, theme,matrix }: {matrix?:readonly number[]; a: PageAnnotation; w:number; h:number; scale:number; theme:ThemePreset }) {
  const r = pageRect(a.rect, w, h,matrix);
  const points = a.rect.isNormalized === false ?
    a.points.map(p=>rasterPoint(p,w,h,matrix)) : a.points;
  const highlight=a.kind==="highlighterStroke";
  const color=highlight?readerHighlight(a.colorIndex,theme):palette(a.colorIndex).cardHeader;
  const props = { stroke: color, strokeWidth: (a.lineWidth || 2)*scale, opacity: highlight?Math.max(.25,Math.min(1,a.opacity/.36)):a.opacity, fill: "none",
    style:{mixBlendMode:highlight?(isDarkTheme(theme)?"screen":"multiply"):"normal"} as CSSProperties,
    strokeLinecap: (highlight?"butt":"round") as "butt"|"round", strokeLinejoin: "round" as const, vectorEffect:"non-scaling-stroke" };
  if (a.kind === "textbox") return null;
  if (a.kind === "rect") return <rect {...props} x={r.x*1000} y={r.y*1000} width={r.width*1000} height={r.height*1000}/>;
  if (a.kind === "ellipse") return <ellipse {...props} cx={(r.x+r.width/2)*1000} cy={(r.y+r.height/2)*1000} rx={r.width*500} ry={r.height*500}/>;
  if(a.kind==="arrow"&&points.length>=2){const key="arrow-"+a.id.replace(/[^\w-]/g,"");return <><defs><marker id={key} viewBox="0 0 10 10" refX="8" refY="5" markerWidth="4" markerHeight="4" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 Z" fill={color}/></marker></defs><polyline {...props} points={pointString(points)} markerEnd={"url(#"+key+")"}/></>;}
  if (a.kind === "inkPen" || a.kind === "highlighterStroke") {
    if (points.length === 1) return <ellipse {...props} fill={color} stroke="none" cx={points[0].x * 1000} cy={points[0].y * 1000} rx={(a.lineWidth || 2) * 500 / w} ry={(a.lineWidth || 2) * 500 / h}/>;
    return <path {...props} d={smoothInkPath(points)}/>;
  }
  return <polyline {...props} points={pointString(points)} />;
});
function nearestInk(items: PageAnnotation[], point: Point, box: DOMRect, w:number, h:number,matrix?:readonly number[]) {
  const dist = (a: Point,b:Point) => {
    const dx=(b.x-a.x)*box.width, dy=(b.y-a.y)*box.height;
    const px=(point.x-a.x)*box.width, py=(point.y-a.y)*box.height;
    const t=Math.max(0,Math.min(1,(dx*px+dy*py)/(dx*dx+dy*dy||1)));
    return Math.hypot(px-t*dx,py-t*dy);
  };
  return [...items].reverse().find(item => {
    const r=pageRect(item.rect,w,h,matrix);
    if (item.kind==="textbox") return point.x>=r.x && point.x<=r.x+r.width && point.y>=r.y && point.y<=r.y+r.height;
    if(item.kind==="rect"){const a={x:r.x,y:r.y},b={x:r.x+r.width,y:r.y},c={x:b.x,y:r.y+r.height},d={x:r.x,y:c.y};return [[a,b],[b,c],[c,d],[d,a]].some(([from,to])=>dist(from,to)<6+item.lineWidth/2);}
    if(item.kind==="ellipse"&&r.width>0&&r.height>0)return Math.abs(Math.hypot((point.x-r.x-r.width/2)/(r.width/2),(point.y-r.y-r.height/2)/(r.height/2))-1)*Math.min(r.width*box.width,r.height*box.height)/2<6+item.lineWidth/2;
    const pts=item.rect.isNormalized===false?item.points.map(p=>rasterPoint(p,w,h,matrix)):item.points;
    const visible = item.kind === "inkPen" || item.kind === "highlighterStroke" ? inkHitPolyline(pts, box.width, box.height) : pts;
    const tolerance=item.kind==="highlighterStroke"?Math.max(10,item.lineWidth*box.width/w*.5+4):6+item.lineWidth/2;
    if(!visible.length)return item.kind==="highlighterStroke" && Math.max(r.x-point.x,point.x-r.x-r.width)*box.width<=tolerance
      && Math.max(r.y-point.y,point.y-r.y-r.height)*box.height<=tolerance;
    return visible.some((p,i)=>dist(p,visible[i+1]??p)<=tolerance);
  });
}
export function ReaderPage(props: PageProps) {
  const { doc,index,tool,onError } = props;
  const t=useText();
  const theme = useAexusStore(s=>s.theme);
  const fillStyle=useAexusStore(s=>s.settings["excerpt.fill-style"]??s.settings["reader.readerExcerptFillStyle"]??"borderAndFill");
  const recall=useAexusStore(s=>s.settings["excerpt.recall-mask"]==="true"),expand=useAexusStore(s=>s.settings["excerpt.auto-horizontal-expand"]==="true");
  const opacity=useAexusStore(s=>Number(s.settings["reader.stroke-opacity"])||.92);
  const [revealed,setRevealed]=useState<Set<string>>(new Set());useEffect(()=>{setRevealed(new Set());},[recall,doc.id,index]);
  useEffect(()=>{const reset=(event:Event)=>{if((event as CustomEvent<{documentID:string}>).detail?.documentID===doc.id)setRevealed(new Set());};window.addEventListener("aexus-reader-recall-reset",reset);return()=>window.removeEventListener("aexus-reader-recall-reset",reset);},[doc.id]);
  const annotationsVisible=useAexusStore(s=>(s.settings["reader.shows-annotations"]??s.settings["reader.shows_annotations"])!=="false");
  const paper = useRef<HTMLDivElement>(null), image = useRef<HTMLImageElement>(null);
  const flow=useEpubColumns(paper,Boolean(props.epubSpread),props.pageMargin??(props.textMargin?"right":"none"));
  const press=useRef<PointerEvent|null>(null);
  const gesture = useRef<Gesture | null>(null), draftToken = useRef<ReaderSelectionToken | null>(null);
  const draftSink=useRef(props.onDraft);
  useLayoutEffect(()=>{draftSink.current=props.onDraft;},[props.onDraft]);
  const liveRectRef = useRef<SVGRectElement>(null);
  const livePathRef = useRef<SVGPathElement>(null);
  const generation=props.contentGeneration??0;
  const geometry=useEpubInkGeometry(paper,doc.format==="epub",index,generation);
  const projectedInk=useMemo(()=>props.annotations.map(geometry.project).filter((mark):mark is PageAnnotation=>!!mark),[props.annotations,geometry.revision,doc.format,index]);
  function writeMark(value:PageAnnotation,text=false){try{const mark=geometry.capture(value);if(text)props.onTextbox(mark);else props.onInk(mark);}catch(e){onError(e instanceof Error&&e.message.startsWith("EPUB ")?t("此处尚无可定位的章节文字，请在正文排版完成后重试",e.message):e);}}
  const [decodeError,setDecodeError]=useState<{src:string|null;retry:number;message:string}|null>(null);
  const [retry,setRetry]=useState(0);
  const [size,setSize]=useState({w:0,h:0,dpr:1});
  // Materialized virtual PDFs carry their own durable copy of every page.
  const {sourceId,sourcePage}=pdfPageSource(doc,index);
  const isPdf = doc.format === "pdf", raster = isPdf || doc.format === "image";
  function measurePaper(){
    const el=paper.current;if(!el||el.closest("[data-reader-wheel-zoom]"))return;
    const w=el.clientWidth,h=el.clientHeight,dpr=window.devicePixelRatio||1;
    setSize(s=>s.w===w&&s.h===h&&s.dpr===dpr?s:{w,h,dpr});
  }
  useLayoutEffect(()=>{
    const el=paper.current;if(!el)return;
    measurePaper();
    const observer=new ResizeObserver(measurePaper);
    const port=el.closest(".ar-reader-scroll");
    // During a zoom gesture the existing raster scales with its sheet. Request
    // fresh pixels once for the committed size, not at every intermediate scale.
    observer.observe(el);window.addEventListener("resize",measurePaper);
    port?.addEventListener("aexus-zoom-settled",measurePaper);
    return()=>{observer.disconnect();window.removeEventListener("resize",measurePaper);port?.removeEventListener("aexus-zoom-settled",measurePaper);};
  },[]);
  useLayoutEffect(()=>{
    if(!isPdf)return;
    // A move between displays can change backing pixels without changing CSS dimensions.
    const resolution=window.matchMedia("(resolution: "+size.dpr+"dppx)");
    resolution.addEventListener("change",measurePaper);
    return()=>resolution.removeEventListener("change",measurePaper);
  },[isPdf,size.dpr]);
  const {paintKey,tile,tileUrl,tileGeneration,tileError,spans,textStatus,textGeneration,textError}=
    usePdfPageContent(doc,index,generation,retry,theme,Boolean(props.activePdfPage),size.w,size.dpr,paper,image,
      value=>props.onRatio?.(value.pageHeightPt/value.pageWidthPt,value.pageWidthPt,value.pageHeightPt,tileAffine(value)),onError);
  useLayoutEffect(()=>{measurePaper();},[tile,props.children]);
  useLayoutEffect(()=>{if(!isPdf && size.w>0 && size.h>0)props.onRatio?.(size.h/size.w,size.w,size.h);},[isPdf,size.w,size.h]);
  const displayToPage=tileAffine(tile);
  const w=tile?.pageWidthPt || size.w || 1, h=tile?.pageHeightPt || size.h || 1;
  const [quotes,setQuotes]=useState<Map<string,CodableRect[]>>(new Map());
  useLayoutEffect(()=>{
    if(!raster && paper.current)setQuotes(projectQuotes(paper.current,props.excerpts.filter(e=>e.kind==="text" && e.rects.length>0)));
  },[size.w,size.h,props.excerpts,raster,index,geometry.revision]);
  // Stored text coordinates drift when line wrapping, fonts or the split ratio change.
  const jumpRect=props.jumpInkId&&doc.format==="epub"
    ? projectedInk.find(mark=>mark.id===props.jumpInkId)?.rect
    : (props.jumpQuoteId?quotes.get(props.jumpQuoteId)?.[0]:undefined)??props.jumpRect;
  const excerptRows = useMemo(() => annotationsVisible ? props.excerpts.flatMap(ex => {
    const rects = isPdf && ex.kind==="text"
      ? props.selectionLines.byExcerpt?.get(ex.id) ?? pdfHighlightRuns(ex.rects,spans,w,h,displayToPage)
      : quotes.get(ex.id) ?? ex.rects;
    return rects.map((rect,index)=>({ex,index,box:position(pageRect(rect,w,h,displayToPage))}));
  }) : [], [annotationsVisible,props.excerpts,isPdf,props.selectionLines.byExcerpt,spans,w,h,displayToPage,quotes]);
  const interaction:ReaderToolMode = doc.format==="image" && tool==="selectText"?"ocrBox":tool;
  const src=(isPdf ? tileUrl : props.imageUrl) ?? null;
  const loadError=tileError||(decodeError&&decodeError.retry===retry&&decodeError.src===(src??null)?decodeError.message:"");
  useLayoutEffect(()=>{
    const img=image.current;
    if(!isPdf||!src||!paintKey||!img)return;
    const controller=new AbortController(),{signal}=controller;
    let pending=false;
    const matches=()=>!signal.aborted&&image.current===img&&img.isConnected&&img.dataset.pdfPaintKey===paintKey&&
      (img.currentSrc||img.src)===src&&img.naturalWidth>0&&img.naturalHeight>0;
    async function present(){
      if(pending||signal.aborted||img!.dataset.pdfPaintReady===paintKey)return;
      pending=true;
      try{
        await img!.decode();
      }catch{
        if(!signal.aborted)setDecodeError({src,retry,message:t("无法解码此页图像","This image could not be decoded")});
        pending=false;return;
      }
      try{
        if(!matches())return;
        // A decoded continuous page can move into view in this same update.
        // Publish the paint receipt only once that update has actually finished.
        const painting=afterPdfPaint(img!,signal,performance.now()+8000);
        img!.dataset.pdfDecoded=paintKey;
        await painting;
        if(!matches()||!img!.getBoundingClientRect().width)return;
        img!.dataset.pdfPaintReady=paintKey;
        img!.dispatchEvent(new Event("aexus-pdf-painted",{bubbles:true}));
      }catch{
        // A hidden or detached owner cannot acknowledge a frame. Visibility may resume it.
      }finally{pending=false;}
    }
    delete img.dataset.pdfDecoded;delete img.dataset.pdfPaintReady;
    void present();
    img.addEventListener("load",present);
    document.addEventListener("visibilitychange",present);
    window.addEventListener("pageshow",present);
    return()=>{
      controller.abort();delete img.dataset.pdfDecoded;delete img.dataset.pdfPaintReady;
      img.removeEventListener("load",present);
      document.removeEventListener("visibilitychange",present);
      window.removeEventListener("pageshow",present);
    };
  },[isPdf,src,paintKey,retry]);
  useLayoutEffect(()=>{
    if(isPdf&&loadError)paper.current?.dispatchEvent(new Event("aexus-pdf-paint-error",{bubbles:true}));
  },[isPdf,loadError]);
  function beginSelection() {
    const token=props.selectionOwner.begin();draftToken.current=token;return token;
  }
  function updateLivePreview(pts: Point[], activeTool?: ReaderToolMode, closed = false) {
    const rectEl = liveRectRef.current, pathEl = livePathRef.current;
    if (pts.length <= 1) {
      if (rectEl) rectEl.style.display = "none";
      if (pathEl) pathEl.style.display = "none";
      return;
    }
    const mode = activeTool ?? gesture.current?.tool ?? interaction;
    if (["rectExcerpt", "ocrBox", "shapeRect", "textbox"].includes(mode)) {
      if (pathEl) pathEl.style.display = "none";
      if (rectEl) {
        const box = svgRect(bounds(pts));
        rectEl.setAttribute("class", "ar-region");
        rectEl.setAttribute("x", String(box.x));
        rectEl.setAttribute("y", String(box.y));
        rectEl.setAttribute("width", String(box.width));
        rectEl.setAttribute("height", String(box.height));
        rectEl.style.display = "";
      }
      return;
    }
    const lasso = mode === "lassoExcerpt", hl = mode === "highlighter";
    if (rectEl) rectEl.style.display = "none";
    if (pathEl) {
      // Freehand lasso draws an open dashed contour while dragging and closes softly on release.
      pathEl.setAttribute("d", smoothInkPath(pts, lasso && closed));
      pathEl.setAttribute("fill", lasso && closed ? "var(--selection-fill)" : "none");
      pathEl.setAttribute("stroke", lasso ? "var(--accent)" : hl ? readerHighlight(props.color, theme) : palette(props.color).cardHeader);
      pathEl.setAttribute("stroke-width", String(lasso ? 2 : props.penWidth * (isPdf && size.w && tile ? size.w / w : 1)));
      pathEl.setAttribute("opacity", String(lasso ? 0.95 : hl ? 1 : opacity));
      pathEl.setAttribute("stroke-linecap", hl ? "butt" : "round");
      pathEl.setAttribute("stroke-linejoin", "round");
      if (lasso) pathEl.setAttribute("stroke-dasharray", "5 3");
      else pathEl.removeAttribute("stroke-dasharray");
      if (hl) pathEl.setAttribute("class", "ar-live-highlighter");
      else pathEl.removeAttribute("class");
      pathEl.style.display = "";
    }
  }
  function cancelSelection() {
    const token=draftToken.current;draftToken.current=null;
    if(token)props.selectionOwner.cancel(token);
    gesture.current=null;press.current=null;updateLivePreview([]);
  }
  function pickText() {
    if (tool!=="selectText" || !paper.current) return;
    const selected=selectionIn(paper.current);
    if (selected) {
      const rects=isPdf?pdfHighlightRuns(selected.rects,spans,w,h,displayToPage,true):selected.rects;
      draftSink.current({...selected,rects,page:index,kind:"text"},beginSelection());
    }
  }
  const activeLayer = props.layerId ?? "default";
  const isEditableAnnotation = (a: PageAnnotation) => {
    // Match Swift AexusReaderInkLayers.swift:28-31: unbound textboxes are always editable; other marks only on active layer.
    const layer = a.inkLayerID ?? (a.kind === "textbox" ? null : "default");
    return layer === null || layer === activeLayer;
  };
  function start(e:Pointer<HTMLDivElement>) {
    if (e.button!==0 || !e.isPrimary) return;
    press.current=null;
    const selection=beginSelection();
    const action=isPdf&&tool==="selectText"&&e.altKey?(e.shiftKey?"ocrBox":"rectExcerpt"):interaction;
    if ((e.target as HTMLElement).closest("button,a,input,textarea") && action===interaction) return;
    if (isPdf&&(action==="hand"||action==="selectText")&&!e.currentTarget.closest("[data-space-pan]"))press.current=e.nativeEvent;
    const scroll=e.currentTarget.closest<HTMLElement>(".ar-reader-scroll");
    if(isPdf||action!=="selectText")scroll?.focus({preventScroll:true});
    if (action==="selectText") return;
    if (raster && !image.current?.naturalWidth) return;
    const box=e.currentTarget.getBoundingClientRect();
    const p=atPointer(e.clientX,e.clientY,box);
    if(tool==="textbox"&&annotationsVisible){const hit=[...projectedInk].reverse().find(a=>{if(a.kind!=="textbox"||!isEditableAnnotation(a))return false;const r=pageRect(a.rect,w,h,displayToPage);return p.x>=r.x&&p.y>=r.y&&p.x<=r.x+r.width&&p.y<=r.y+r.height;});if(hit){props.onTextbox(props.annotations.find(a=>a.id===hit.id)??hit);return;}}
    if(tool==="extendNote"){props.onNote(index,p.y,p.x);return;}
    if(tool==="eraser"){
      if(!annotationsVisible)return;
      const hit=nearestInk(projectedInk.filter(isEditableAnnotation),p,box,w,h,displayToPage);
      if(hit) props.onErase(hit.id);
      return;
    }
    if(!raster && tool==="ocrBox") return;
    gesture.current={id:e.pointerId,tool:action,points:[p],client:{x:e.clientX,y:e.clientY},scroll:{x:scroll?.scrollLeft||0,y:scroll?.scrollTop||0},selection};
    e.currentTarget.setPointerCapture(e.pointerId); e.preventDefault();
    updateLivePreview([p], action);
  }
  function move(e:Pointer<HTMLDivElement>) {
    const hold=press.current;
    if(hold&&Math.hypot(e.clientX-hold.clientX,e.clientY-hold.clientY)>4)press.current=null;
    const g=gesture.current;
    if(!g || g.id!==e.pointerId) return;
    if(g.tool==="hand"){
      e.currentTarget.closest(".ar-reader-scroll")?.scrollTo(g.scroll.x+g.client.x-e.clientX,g.scroll.y+g.client.y-e.clientY);return;
    }
    const el=e.currentTarget.getBoundingClientRect(), point=atPointer(e.clientX,e.clientY,el);
    if(["rectExcerpt","ocrBox","shapeRect","shapeArrow","textbox"].includes(g.tool))g.points=[g.points[0],point];
    else {
      const samples = e.nativeEvent.getCoalescedEvents?.() ?? [];
      const minStepPx = g.tool === "lassoExcerpt" ? 2.5 : 0;
      for (const sample of samples.length ? samples : [e.nativeEvent]) {
        const next = atPointer(sample.clientX, sample.clientY, el), last = g.points[g.points.length - 1];
        if (next.x === last.x && next.y === last.y) continue;
        if (minStepPx > 0 && Math.hypot((next.x - last.x) * el.width, (next.y - last.y) * el.height) < minStepPx) continue;
        g.points.push(next);
      }
    }
    updateLivePreview(g.points, g.tool);
  }
  useLayoutEffect(()=>{
    if(!gesture.current && props.draft) updateLivePreview([]);
  },[props.draft]);
  const life = useRef(true);
  useLayoutEffect(()=>{
    life.current=true;gesture.current=null;press.current=null;updateLivePreview([]);
    return()=>{
      life.current=false;
      const token=draftToken.current;draftToken.current=null;
      if(token)props.selectionOwner.cancel(token);
      gesture.current=null;
    };
  },[props.selectionOwner,doc.id,doc.format,sourceId,sourcePage,generation,doc.filePath,doc.fileSize,tool]);
  async function end(e:Pointer<HTMLDivElement>) {
    const hold=press.current;press.current=null;
    if(hold&&hold.pointerId===e.pointerId&&e.timeStamp-hold.timeStamp>=600&&Math.hypot(e.clientX-hold.clientX,e.clientY-hold.clientY)<=4){
      const point=atPointer(hold.clientX,hold.clientY,e.currentTarget.getBoundingClientRect());
      cancelSelection();props.onNote(index,point.y,point.x);return;
    }
    const g=gesture.current;
    if(!g && interaction==="selectText"){ pickText(); return; }
    if(!g || g.id!==e.pointerId) return;
    gesture.current=null;
    const isDraftRegionTool = g.tool==="rectExcerpt" || g.tool==="lassoExcerpt" || g.tool==="ocrBox";
    if (!isDraftRegionTool) updateLivePreview([]);
    if(g.tool==="hand")return;
    const p=atPointer(e.clientX,e.clientY,e.currentTarget.getBoundingClientRect());
    const last=g.points[g.points.length-1],points=last.x===p.x&&last.y===p.y?g.points:[...g.points,p];let rect=bounds(points);
    const strokeLayerID = activeLayer === "default" ? null : activeLayer;
    const base={id:crypto.randomUUID(),documentID:doc.id,studySetID:props.study,pageIndex:index,createdAt:Date.now(),colorIndex:props.color,lineWidth:props.penWidth,opacity,inkLayerID:strokeLayerID};
    if(g.tool==="shapeRect"||g.tool==="shapeArrow"){if(Math.hypot(rect.width*size.w,rect.height*size.h)>=8)writeMark({...base,kind:g.tool==="shapeRect"?"rect":"arrow",points:[g.points[0],p],rect});return;}
    if(g.tool==="textbox"){if(rect.width*size.w<24||rect.height*size.h<18)rect={x:g.points[0].x,y:Math.max(0,g.points[0].y-16/size.h),width:Math.min(1,168/size.w),height:Math.min(1,34/size.h),isNormalized:true};rect.x=Math.min(1-rect.width,rect.x);rect.y=Math.min(1-rect.height,rect.y);writeMark({...base,kind:"textbox",inkLayerID:props.bindsTextboxes?activeLayer:null,points:[],rect,textContent:""},true);return;}
    if(expand&&g.tool==="rectExcerpt"){const lines=spans.filter(s=>s.x<=rect.x+rect.width && s.x+s.width>=rect.x && s.y<=rect.y+rect.height && s.y+s.height>=rect.y);if(lines.length){const left=Math.min(rect.x,...lines.map(s=>s.x)),right=Math.max(rect.x+rect.width,...lines.map(s=>s.x+s.width));rect={...rect,x:left,width:right-left};}}
    if(g.tool==="pen"||g.tool==="highlighter"){
      writeMark({...base,kind:g.tool==="pen"?"inkPen":"highlighterStroke",points,rect,opacity:g.tool==="pen"?opacity:0.36});
      return;
    }
    if(rect.width*size.w<3 || rect.height*size.h<3){ updateLivePreview([]); return; }
    const autoOcr=useAexusStore.getState().studySets.find(study=>study.id===props.study)?.autoOcr ?? false;
    const owns=()=>life.current&&props.selectionOwner.isCurrent(g.selection);
    if(!owns()){ updateLivePreview([]); return; }
    // Keep the drawn region/lasso visible across mouse release while cropping or OCR runs,
    // until React mounts the persistent draft overlay (or cleans up on error/cancel).
    if (g.tool === "lassoExcerpt") {
      if (!hasUsableOutline(points)) { updateLivePreview([]); return; }
      updateLivePreview(points, g.tool, true);
    } else {
      updateLivePreview([{ x: rect.x, y: rect.y }, { x: rect.x + rect.width, y: rect.y + rect.height }], g.tool);
    }
    let accepted = false;
    try {
      if(g.tool==="ocrBox"){
        const result=await api.runOcrOnRegion(sourceId,sourcePage,rect);
        if(!owns())return;
        if(!result.text.trim())throw new Error(t("所选区域没有识别出文字","No text was found in this region"));
        accepted = Boolean(draftSink.current({kind:"ocrText",rects:[rect],text:result.text,page:index},g.selection));
      } else if(image.current || paper.current) {
        // Freehand lasso preserves the exact freehand contour shape (transparent outside the curve)
        // inside a rectangular mind map card; rectangle lasso crops the exact rectangle.
        const isLasso = g.tool === "lassoExcerpt";
        const label = isLasso ? t("套索摘录","Lasso excerpt") : t("区域摘录","Region excerpt");
        const outline = isLasso ? points : undefined;
        const imagePngBase64 = image.current
          ? cropPage(image.current, rect, outline)
          : await cropDomPage(paper.current!, rect, outline);
        if (!owns()) return;
        let text = label+" · "+doc.title+" · p."+(index+1);
        if(raster && autoOcr && (g.tool==="lassoExcerpt"||g.tool==="rectExcerpt")){
          const result=await api.runOcrOnRegion(sourceId,sourcePage,rect).catch(()=>null);
          if(!owns())return;
          if(result?.text.trim()) text=result.text.trim();
        }
        accepted = Boolean(draftSink.current({kind:isLasso?"lassoImage":"rectImage",rects:[rect],outline,text,page:index,imagePngBase64},g.selection));
      }
    }catch(error){if(owns())onError(error);}
    finally{if(!accepted && !gesture.current && draftToken.current===g.selection)updateLivePreview([]);}
  }
  const canvas=useRef<CanvasRenderingContext2D | null>(null);
  const selectionText = useMemo(() => {
    function textStyle(s:PdfTextSpan):CSSProperties {
      const rotated=!!displayToPage && Math.abs(displayToPage[1])>Math.abs(displayToPage[0]);
      const vertical=s.writingDirection?s.writingDirection==="vertical":rotated;
      const fontSize=Math.max(1,vertical?s.width*size.w:s.height*size.h);
      const advance=vertical?s.height*size.h:s.width*size.w;
      canvas.current ??= document.createElement("canvas").getContext("2d");
      if(canvas.current)canvas.current.font=fontSize+"px sans-serif";
      const scale=advance/Math.max(1,canvas.current?.measureText(s.text).width||advance);
      // The invisible selection text advances on the same axis as the displayed PDF row.
      const reversed=!!displayToPage && (vertical?(rotated?displayToPage[1]<0:displayToPage[3]>0)
        :(rotated?displayToPage[1]>0:displayToPage[0]<0));
      const angle=vertical?(reversed?-90:90):(reversed?180:0);
      const x=s.x+(angle===90||angle===180?s.width:0),y=s.y+(angle<0||angle===180?s.height:0);
      return {left:x*100+"%",top:y*100+"%",fontSize,height:fontSize,transform:"rotate("+angle+"deg) scaleX("+scale+")"};
    }
    return spans.map((span,index)=><span key={index} style={textStyle(span)}>{span.text}</span>);
  }, [spans,displayToPage,size.w,size.h]);
  const latestAnnotations = useRef(props.annotations);
  latestAnnotations.current = props.annotations;
  const latestExcerpts = useRef(props.excerpts);
  latestExcerpts.current = props.excerpts;
  const latestNotes = useRef(props.notes);
  latestNotes.current = props.notes;
  function openExcerptContextMenu(ex: Excerpt) {
    void showNativeContextMenu([
      { kind: "item", id: "edit", label: t("打开摘录菜单", "Open Excerpt Menu") },
      ...(ex.text || ex.ocrText ? [{ kind: "item" as const, id: "copy", label: t("复制摘录文本", "Copy Excerpt Text") }] : []),
      ...(ex.linkedNodeID && props.onOpenCard ? [{ kind: "item" as const, id: "card", label: t("在脑图中定位卡片", "Locate Card in Mind Map") }] : []),
      ...(props.onDeleteExcerpt ? [{ kind: "separator" as const }, { kind: "item" as const, id: "delete", label: t("删除摘录", "Delete Excerpt") }] : []),
    ], null).then(res => {
      if (!life.current || !res.handled || !res.selectedId) return;
      const fresh = latestExcerpts.current.find(x => x.id === ex.id);
      if (!fresh) return;
      if (res.selectedId === "edit") props.onPick(fresh);
      else if (res.selectedId === "copy") void navigator.clipboard?.writeText(fresh.text || fresh.ocrText || "");
      else if (res.selectedId === "card") props.onOpenCard?.(fresh);
      else if (res.selectedId === "delete") props.onDeleteExcerpt?.(fresh);
    });
  }
  function handlePageContextMenu(e: React.MouseEvent<HTMLDivElement>) {
    if (!canUseNativeContextMenu()) return;
    const el = paper.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const p = { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height };
    // Match Swift ReaderInkAndSelectionCanvas.swift:872 hit-test priority:
    // 1. Textbox annotation first, 2. Existing excerpt highlight second, 3. Other ink/shape annotations third.
    if (annotationsVisible) {
      for (let i = projectedInk.length - 1; i >= 0; i--) {
        const a = projectedInk[i];
        if (a.kind !== "textbox" || !isEditableAnnotation(a)) continue;
        const b = pageRect(a.rect, w, h, displayToPage);
        if (p.x >= b.x - 0.01 && p.x <= b.x + b.width + 0.01 && p.y >= b.y - 0.01 && p.y <= b.y + b.height + 0.01) {
          e.preventDefault();
          e.stopPropagation();
          void showNativeContextMenu([
            { kind: "item", id: "edit", label: t("编辑文本框", "Edit Textbox") },
            { kind: "item", id: "delete", label: t("删除文本框", "Delete Textbox") },
          ], null).then(res => {
            if (!life.current || !res.handled || !res.selectedId) return;
            const canonical = latestAnnotations.current.find(x => x.id === a.id);
            if (!canonical) return;
            if (res.selectedId === "edit") props.onTextbox(canonical);
            else if (res.selectedId === "delete") props.onErase(canonical.id);
          });
          return;
        }
      }
    }
    for (let i = excerptRows.length - 1; i >= 0; i--) {
      const { ex, box } = excerptRows[i];
      const bx = parseFloat(String(box.left)) / 100;
      const by = parseFloat(String(box.top)) / 100;
      const bw = parseFloat(String(box.width)) / 100;
      const bh = parseFloat(String(box.height)) / 100;
      if (p.x >= bx && p.x <= bx + bw && p.y >= by && p.y <= by + bh) {
        e.preventDefault();
        e.stopPropagation();
        openExcerptContextMenu(ex);
        return;
      }
    }
    const targetStroke = annotationsVisible && nearestInk(
      projectedInk.filter(a=>a.kind==="highlighterStroke"&&isEditableAnnotation(a)),p,r,w,h,displayToPage);
    if(!targetStroke){
      if(!isPdf || window.getSelection()?.toString())return;
      e.preventDefault();e.stopPropagation();
      void showNativeContextMenu([
        {kind:"item",id:"embedded",label:t("在此插入笔记空间","Insert note space here")},
        {kind:"item",id:"margin",label:t("在此添加页边笔记","Add a margin note here")},
      ],null).then(result=>{
        if(!result.handled)return;
        const {selectedId}=result;
        if(life.current&&(selectedId==="embedded"||selectedId==="margin"))props.onNote(index,p.y,p.x,selectedId);
      });
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    void showNativeContextMenu([
      {
        kind: "submenu",
        label: t("更改荧光笔颜色", "Change Highlighter Color"),
        items: HIGHLIGHT_PALETTE.map(sw => ({
          kind: "item" as const,
          id: "color-" + sw.index,
          label: t(sw.name, "Color " + (sw.index + 1)),
          checked: targetStroke.colorIndex === sw.index,
        })),
      },
      { kind: "separator" },
      { kind: "item", id: "delete", label: t("删除高亮笔迹", "Delete Highlighter Stroke") },
    ], null).then(res => {
      if (!life.current || !res.handled || !res.selectedId) return;
      const canonical = latestAnnotations.current.find(x => x.id === targetStroke.id);
      if (!canonical) return;
      if (res.selectedId === "delete") props.onErase(canonical.id);
      else if (res.selectedId.startsWith("color-")) {
        const idx = Number(res.selectedId.slice(6));
        if (Number.isInteger(idx) && idx >= 0 && idx < HIGHLIGHT_PALETTE.length) {
          props.onInk({ ...canonical, colorIndex: idx });
        }
      }
    });
  }
  return <div ref={paper} className={"ar-reader-page ar-tool-"+tool+(props.epubSpread?" ar-epub-flow":"")} data-epub-leaves={props.epubSpread?flow.leaves:undefined} data-epub-stride={props.epubSpread?flow.stride:undefined} data-page-index={index} data-pdf-paint-key={isPdf?paintKey:undefined} data-pdf-primary={isPdf?Boolean(props.activePdfPage):undefined} data-selection-lines-state={isPdf?props.selectionLines.status:undefined} data-selection-lines-error={isPdf?props.selectionLines.error:undefined} data-recall-enabled={recall} data-shows-annotations={annotationsVisible} data-text-status={isPdf?textStatus:"ready"} data-text-error={isPdf&&textStatus==="error"?textError:undefined} data-display-to-page={isPdf?displayToPage?.join(","):undefined} data-paper-width={isPdf?tile?.pageWidthPt:undefined} data-tile-generation={tileGeneration} data-text-generation={textGeneration} data-tile-error={loadError||undefined}
    style={{aspectRatio:isPdf?(tile?tile.pageWidthPt+"/"+tile.pageHeightPt:props.estimatedPdfAspect?"1/"+props.estimatedPdfAspect:undefined):undefined}}
    onDoubleClick={e=>{
      if(!isPdf||tool!=="hand"||e.currentTarget.closest("[data-space-pan]")||(e.target as Element).closest("button"))return;
      const {settings}=useAexusStore.getState();
      if((settings["reader.hand-double-click-note"]??settings["reader.hand_double_click_note"])!=="true")return;
      const point=atPointer(e.clientX,e.clientY,e.currentTarget.getBoundingClientRect());
      props.onNote(index,point.y,point.x);
    }}
    onContextMenu={handlePageContextMenu}
    onPointerDown={start} onPointerMove={move} onPointerUp={end}
    onPointerCancel={cancelSelection} onLostPointerCapture={()=>{if(gesture.current)cancelSelection();}} onKeyUp={e=>{if(e.shiftKey)pickText();}}>
    {src && <img key={isPdf?doc.id+":"+index+":"+generation+":"+retry:retry} data-pdf-paint-key={isPdf?paintKey:undefined} ref={image} crossOrigin={doc.format==="image"?"anonymous":undefined} draggable={false} src={src} onLoad={measurePaper} alt={doc.title+" · "+(index+1)} onError={()=>setDecodeError({src,retry,message:t("无法解码此页图像","This image could not be decoded")})} />}
    {isPdf && !src && !loadError && <div role="status" className="ar-reader-message">{t("正在读取第 ","Loading page ")}{index+1}{t(" 页…","…")}</div>}
    {loadError && <div role="alert" className="ar-reader-message">{loadError}<button onClick={()=>setRetry(v=>v+1)}>{t("重新读取","Retry")}</button></div>}
    {props.children}
    {props.epubSpread && flow.width>0 && Array.from({length:Math.ceil(flow.leaves/2)*2},(_,i)=><span aria-hidden="true" key={i} className="ar-epub-leaf"
      data-epub-leaf={i} data-epub-side={i%2 ? "right" : "left"} data-blank={i>=flow.leaves} style={{left:Math.floor(i/2)*flow.stride+flow.outer+(i%2)*(flow.pageWidth+flow.gutter),top:flow.verticalMargin,width:flow.pageWidth,height:flow.pageHeight}}/>)}
    {isPdf && tile && <div className="ar-pdf-text" style={{pointerEvents:tool==="selectText"?"auto":"none",userSelect:tool==="selectText"?"text":"none"}}>{selectionText}</div>}
    {fillStyle!=="borderOnly" && <span className="ar-excerpt-fills" aria-hidden="true">
      {excerptRows.map(({ex,index,box})=>recall && !revealed.has(ex.id) ? null :
        <span key={ex.id+"-"+index} style={{...box,backgroundColor:readerHighlight(ex.colorIndex,theme,
          ex.id===props.activeExcerpt || fillStyle==="fillOnly",ex.kind==="text"?1:fillStyle==="fillOnly" ? .24 : .16)}}/>)}
    </span>}
    {excerptRows.map(({ex,index,box})=>{
      const masked=recall && !revealed.has(ex.id);
      const label=masked?t("显示遮挡的摘录","Reveal masked excerpt"):ex.text;
      return <button key={ex.id+"-"+index} type="button" tabIndex={index===0?0:-1} aria-label={label} title={label}
        data-excerpt-id={ex.id} data-excerpt-kind={ex.kind} data-fill-style={fillStyle} data-recall-masked={masked}
        className={"ar-highlight"+(ex.id===props.activeExcerpt?" ar-highlight-current":"")}
        style={{...box,"--excerpt-stroke":palette(ex.colorIndex).cardHeader,pointerEvents:tool==="selectText" || tool==="hand" || recall ? "auto":"none"} as CSSProperties}
        onClick={()=>{
          if (!recall) { props.onPick(ex); return; }
          setRevealed(previous=>{
            const next=new Set(previous);
            if (next.has(ex.id)) next.delete(ex.id); else next.add(ex.id);
            return next;
          });
        }}/>;
    })}
    {jumpRect && <span key={props.jumpKey} ref={props.jumpMarkerRef} className="ar-jump-marker"
      data-reader-pulse={props.jumpKey} aria-hidden="true" style={{...position(pageRect(jumpRect,w,h,displayToPage)),
        // Perfectly straight strokes and dots still need a visible navigation target.
        minWidth:props.jumpInkId?4:undefined,minHeight:props.jumpInkId?4:undefined,
        color:props.jumpColor===undefined?undefined:palette(props.jumpColor).cardHeader}}/>}
    {props.notes.map((note,i)=><button type="button" key={note.id} className="ar-note-pin"
      title={note.blocks.map(b=>b.content).filter(Boolean).join("\n") || t("页边笔记","Margin note")}
      aria-label={t("打开页边笔记","Open margin note")+" "+(i+1)} style={{top:Math.max(0,Math.min(97,note.anchorY*100))+"%",left:note.anchorX==null?undefined:Math.min(97,Math.max(0,note.anchorX*100))+"%",insetInlineEnd:note.anchorX==null?undefined:"auto"}}
      onContextMenu={e=>{
        if (!canUseNativeContextMenu()) return;
        e.preventDefault();
        e.stopPropagation();
        void showNativeContextMenu([
          { kind: "item", id: "open", label: t("编辑页边笔记", "Edit Margin Note") },
          ...(props.onDeleteNote ? [{ kind: "separator" as const }, { kind: "item" as const, id: "delete", label: t("删除页边笔记", "Delete Margin Note") }] : []),
        ], null).then(res => {
          if (!life.current || !res.handled || !res.selectedId) return;
          const fresh = latestNotes.current.find(n => n.id === note.id);
          if (!fresh) return;
          if (res.selectedId === "open") props.onEditNote(fresh);
          else if (res.selectedId === "delete") props.onDeleteNote?.(fresh);
        });
      }}
      onClick={()=>props.onEditNote(note)}>✎</button>)}
    <svg className="ar-ink" viewBox="0 0 1000 1000" preserveAspectRatio="none" aria-hidden="true">
      {annotationsVisible && projectedInk.map(a=>a.kind==="textbox"?null:<g key={a.id} data-ink-id={a.id} data-ink-reference={!isEditableAnnotation(a)||undefined} opacity={isEditableAnnotation(a)?undefined:0.35}><Ink a={a} w={w} h={h} matrix={displayToPage} scale={isPdf&&size.w&&tile?size.w/w:1} theme={theme}/></g>)}
      {props.draft && props.draft.page === index && (
        props.draft.kind === "lassoImage" && hasUsableOutline(props.draft.outline) ? (
          <path data-draft-selection="lasso" className="ar-region ar-draft-lasso" d={smoothInkPath(props.draft.outline, true)} vectorEffect="non-scaling-stroke"/>
        ) : ["rectImage", "lassoImage", "ocrText"].includes(props.draft.kind) ? (
          props.draft.rects.map((r, i) => {
            const box = svgRect(pageRect(r, w, h, displayToPage));
            return <rect key={i} data-draft-selection="rect" className="ar-region" x={box.x} y={box.y} width={box.width} height={box.height}/>;
          })
        ) : null
      )}
      <rect ref={liveRectRef} className="ar-region" style={{display:"none"}}/>
      <path ref={livePathRef} style={{display:"none"}} vectorEffect="non-scaling-stroke"/>
    </svg>
    {annotationsVisible && projectedInk.some(a=>a.kind==="textbox") && <div className="ar-ink-textboxes" aria-hidden="true">
      {projectedInk.filter(a=>a.kind==="textbox").map(a=>{
        const r=pageRect(a.rect,w,h,displayToPage);
        const editable=isEditableAnnotation(a);
        const pageScale=isPdf&&size.w&&tile?size.w/w:1;
        return <div key={a.id} className="ar-ink-textbox" data-ink-id={a.id} data-ink-reference={!editable||undefined}
          style={{...position(r),fontSize:Math.max(8,13*pageScale)+"px",color:palette(a.colorIndex).cardHeader,opacity:editable?a.opacity:0.35}}>{a.textContent}</div>;
      })}
    </div>}
  </div>;
}
function svgRect(r:CodableRect) { return {x:r.x*1000,y:r.y*1000,width:r.width*1000,height:r.height*1000}; }
