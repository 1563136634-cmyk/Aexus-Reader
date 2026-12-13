import type { LayoutCallout, LayoutEdge, LayoutNode, LayoutRelationship, Sheet, SheetLayout, Topic } from "../../types/aexus";
import { splitClozes } from "../review/ReviewContent";
import { drawMapFormula } from "./GraphSurfaceFormula";
import { drawMapMarker, drawMapSticker } from "./GraphSurfaceMarkers";
import { frameOpacity, frameTransition } from "./GraphSurfaceMotion";
import { paintCallout } from "./GraphCalloutPaint";
import { taskProgressPercent } from "./TaskProgressValue";
import type { GraphAnnotationHit } from "./GraphAnnotationHit";
import { annotationSummaryFill, paintAnnotationArrow as arrow, paintAnnotationSelection, paintAnnotationSummaryLabel, traceAnnotationBoundary as boundaryPath, traceAnnotationSummary } from "./GraphAnnotationSelection";
import { paintDropCue, type GraphSurfaceTransient, type HoverProgress } from "./GraphSurfaceTransient";
import { imageCorners, placedImage, topicAttachment } from "./GraphSurfaceImages";
import { collapseHandle, widthHandles, type PresentedNode, compareTopicLayers, quickAddRect, intersects, type buildIndex, type Box, type Camera, type Point } from "./GraphSurfaceGeometry";

type Context = CanvasRenderingContext2D;
import { boundaryLabelRect, labelFont, labelRect, relationshipAnchor, systemFont } from "./GraphSurfaceLabels";
export { relationshipAnchor } from "./GraphSurfaceLabels";

export interface PaintOptions {
  transparentBackground?:boolean;
  index?:ReturnType<typeof buildIndex>;
  searchOpacity?:ReadonlyMap<string,number>;dropCue?:GraphSurfaceTransient["cue"];ghostAlpha?:number;
  quickAdd?:boolean;hoverBadge?:HoverBadge|null;hoverProgress?:ReadonlyMap<string,HoverProgress>;
  relationshipTarget?:string|null;
  calloutFill:string;calloutText:string;searchMatches?:ReadonlySet<string>|null;
  imageHandles?:boolean;imagePreview?:{id:string;rect:Box}|null;
  images?:ReadonlyMap<string,HTMLImageElement>;
  width:number; height:number; camera:Camera; viewport:Box; paper:string; ink:string; accent:string; dark:boolean; grid:boolean;
  selected:Set<string>; selectedAnnotation?:GraphAnnotationHit|null; editingAnnotation?:GraphAnnotationHit|null; hover:string|null; drop:string|null; editing:string|null; resize:boolean;
  drag?:{id:string;at:Point;offset:Point}|null; marquee?:Box|null;
}
// Active CanvasTokens.Selection, expressed in CSS points before camera scaling.
const selectionRing={outset:2.5,haloWidth:5.5,haloAlpha:.18,activeWidth:2,
  hoverWidth:1.4,hoverAlpha:.42,relationshipFillAlpha:.10};
function linePattern(value:string|undefined,width:number):number[] {
  if(value?.includes("dash")) return [width*3.5,width*2.3];
  if(value?.includes("dot")) return [.1,Math.max(width*2.4,2)];
  return [];
}
function round(ctx:Context,b:Box,radius:number) { ctx.beginPath();ctx.roundRect(b.x,b.y,b.width,b.height,Math.max(0,Math.min(radius,b.width/2,b.height/2))); }
function topicPath(ctx:Context,b:Box,value:string) {
  const {x,y,width:w,height:h}=b,shape=value.toLowerCase(),m=x+w/2,n=y+h/2;
  ctx.beginPath();
  if(/ellipse|oval|circle/.test(shape)){ctx.ellipse(m,n,w/2,h/2,0,0,Math.PI*2);return;}
  if(/diamond|rhombus/.test(shape)){ctx.moveTo(m,y);ctx.lineTo(x+w,n);ctx.lineTo(m,y+h);ctx.lineTo(x,n);ctx.closePath();return;}
  const cut=Math.min(h/4,w/5);
  if(shape==="parallelogram"||shape==="hexagon"){
    ctx.moveTo(x+cut,y);ctx.lineTo(x+w-(shape==="hexagon"?cut:0),y);
    if(shape==="hexagon")ctx.lineTo(x+w,n);
    ctx.lineTo(x+w-cut,y+h);ctx.lineTo(x+(shape==="hexagon"?cut:0),y+h);
    if(shape==="hexagon")ctx.lineTo(x,n);ctx.closePath();return;
  }
  if(shape==="bracket"){
    const e=Math.min(9,w*.15);
    ctx.moveTo(x+e,y);ctx.lineTo(x,y);ctx.lineTo(x,y+h);ctx.lineTo(x+e,y+h);
    ctx.moveTo(x+w-e,y);ctx.lineTo(x+w,y);ctx.lineTo(x+w,y+h);ctx.lineTo(x+w-e,y+h);return;
  }
  if(shape==="cloud"){
    ctx.moveTo(x+.09*w,y+.68*h);
    const segments=[[0,.68,0,.21,.15,.21],[.13,-.01,.31,-.03,.38,.12],[.43,-.02,.58,-.03,.65,.12],[.72,-.03,.89,.01,.87,.21],[1.04,.20,1.03,.62,.92,.69],[.96,.91,.78,1.01,.68,.89],[.62,1.03,.45,1.02,.40,.89],[.31,1.02,.09,.98,.09,.68]];
    for(const [a,b,c,d,e,f] of segments)ctx.bezierCurveTo(x+a*w,y+b*h,x+c*w,y+d*h,x+e*w,y+f*h);
    ctx.closePath();return;
  }
  if(shape==="callout"){
    const tail=Math.min(9,h*.24),bottom=y+h-tail,r=Math.min(7,h*.18),anchor=x+Math.min(18,w*.28);
    ctx.moveTo(x+r,y);ctx.arcTo(x+w,y,x+w,bottom,r);ctx.arcTo(x+w,bottom,x,bottom,r);
    ctx.lineTo(anchor+tail*1.5,bottom);ctx.lineTo(anchor,y+h);ctx.lineTo(anchor,bottom);
    ctx.arcTo(x,bottom,x,y,r);ctx.arcTo(x,y,x+w,y,r);ctx.closePath();return;
  }
  if(shape==="underline"||shape==="line"){ctx.moveTo(x,y+h);ctx.lineTo(x+w,y+h);return;}
  if(shape.includes("rect")&&!shape.includes("round")){ctx.rect(x,y,w,h);return;}
  ctx.roundRect(x,y,w,h,/pill|capsule/.test(shape)?h/2:Math.min(9,h/3));
}
function cubic(points:Point[],t:number):Point {
  const [a,b,c,d]=points,u=1-t;
  return {x:u*u*u*a.x+3*u*u*t*b.x+3*u*t*t*c.x+t*t*t*d.x,y:u*u*u*a.y+3*u*u*t*b.y+3*u*t*t*c.y+t*t*t*d.y};
}
function branch(ctx:Context,e:LayoutEdge,topic:Topic|undefined,dark:boolean,opacity=frameOpacity(e)) {
  const points=e.points,style=topic?.style;
  if(points.length<2 || e.width<=0 || e.dash==="none")return;
  const first=points[0],last=points[points.length-1];
  const cubicEdge=points.length===4 && (e.kind==="bezier"||e.kind==="cubic"||e.kind==="brace");
  const routing=style?.lineStyle;
  const freeRoute=e.kind==="bezier" || e.kind==="cubic";
  const straight=freeRoute && (routing==="straight"||routing==="line");
  const elbow=freeRoute && (routing==="elbow"||routing==="orthogonal");
  const curve=cubicEdge&&!straight&&!elbow;
  const mid=(first.x+last.x)/2;
  const path=straight?[first,last]:elbow?[first,{x:mid,y:first.y},{x:mid,y:last.y},last]:points;
  let samples:Point[]=path;
  if(curve&&(e.tapered||style?.handDrawn))samples=Array.from({length:25},(_,i)=>cubic(points,i/24));
  if(style?.handDrawn) {
    const drawn:Point[]=[samples[0]];
    for(let i=1;i<samples.length;i++){
      const a=samples[i-1],b=samples[i],dx=b.x-a.x,dy=b.y-a.y,len=Math.hypot(dx,dy);
      const count=curve?1:Math.min(36,Math.max(1,Math.ceil(len/5)));
      for(let k=1;k<=count;k++){
        const t=k/count,phase=curve?i/(samples.length-1):t;
        const wobble=Math.sin(phase*Math.PI*6)*Math.sin(phase*Math.PI)*.85/(len||1);
        drawn.push({x:a.x+t*dx-dy*wobble,y:a.y+t*dy+dx*wobble});
      }
    }
    samples=drawn;
  }
  ctx.save();
  ctx.globalAlpha*=opacity;ctx.strokeStyle=e.color;ctx.lineWidth=e.width;ctx.setLineDash(linePattern(e.dash,e.width));
  if(e.tapered && !ctx.getLineDash().length){
    const left:Point[]=[],right:Point[]=[],lengths=[0];
    for(let i=1;i<samples.length;i++)lengths.push(lengths[i-1]+Math.hypot(samples[i].x-samples[i-1].x,samples[i].y-samples[i-1].y));
    const total=lengths[lengths.length-1]||1;
    for(let i=0;i<samples.length;i++){
      const p=samples[i],prev=samples[Math.max(0,i-1)],next=samples[Math.min(samples.length-1,i+1)];
      const dx=next.x-prev.x,dy=next.y-prev.y,ratio=e.width*(1-.675*lengths[i]/total)/(Math.hypot(dx,dy)||1);
      left.push({x:p.x-dy*ratio,y:p.y+dx*ratio});right.push({x:p.x+dy*ratio,y:p.y-dx*ratio});
    }
    ctx.beginPath();ctx.moveTo(left[0].x,left[0].y);
    for(const p of [...left.slice(1),...right.reverse()])ctx.lineTo(p.x,p.y);
    ctx.closePath();ctx.fillStyle=e.color;ctx.fill();
  }else{
    ctx.beginPath();ctx.moveTo(first.x,first.y);
    if(curve && !style?.handDrawn)ctx.bezierCurveTo(points[1].x,points[1].y,points[2].x,points[2].y,last.x,last.y);
    else for(const p of samples.slice(1))ctx.lineTo(p.x,p.y);
    if(e.kind==="matrix"){
      const header=e.fromId===e.toId;
      ctx.fillStyle=e.color;ctx.globalAlpha=opacity*(header?(dark ? .18 : .1):(dark ? .065 : .038));ctx.fill();
      ctx.globalAlpha=opacity*(header ? .45 : .24);ctx.lineWidth=.8;
    }
    ctx.stroke();
  }
  ctx.restore();
}
interface Rail {x:number;top:number;bottom:number;color?:string;opacity:number}
interface BranchStroke {edge:LayoutEdge;opacity:number;bounds:Box}
interface PaintGeometry {
  sheet:Sheet;
  nodes:LayoutNode[];
  rails:Map<string,Rail>;
  strokes:BranchStroke[];
  relationshipShapes:Map<string,string|null|undefined>;
  summaries:ReadonlyMap<string,Sheet["summaries"][number]>;
}
const paintGeometryCache=new WeakMap<SheetLayout["edges"],PaintGeometry>();
const calloutGeometryCache=new WeakMap<LayoutCallout[],ReadonlyMap<string,LayoutCallout>>();
const noCallouts:ReadonlyMap<string,LayoutCallout>=new Map();
function calloutGeometry(layout:SheetLayout):ReadonlyMap<string,LayoutCallout>{
  const records=layout.callouts;if(!records?.length)return noCallouts;
  let cached=calloutGeometryCache.get(records);
  if(!cached){cached=new Map(records.map(item=>[item.topicId,item]));calloutGeometryCache.set(records,cached);}
  return cached;
}
function paintGeometry(layout:SheetLayout,sheet:Sheet){
  const cached=paintGeometryCache.get(layout.edges);
  if(cached?.sheet===sheet&&cached.nodes===layout.nodes)return cached;
  const rails=new Map<string,Rail>(),strokes:BranchStroke[]=[];
  const owners=new Map(layout.nodes.map(n=>[n.id,n]));
  for(const edge of layout.edges){
    const opacity=frameOpacity(edge),node=owners.get(edge.fromId);
    let stroke=edge;
    if(edge.kind==="tree" && edge.points.length===3 && node){
      const end=edge.points[2],left=node.resolvedSkeleton==="treeLeft";
      const inset=Math.min(node.width*.35,sheet.options.compact?10:15);
      const x=left?node.x+node.width-inset:node.x+inset,top=node.y+node.height;
      if(end.y>top && (left?end.x<x-1:end.x>x+1)){
        const rail=rails.get(node.id);
        if(rail){rail.bottom=Math.max(rail.bottom,end.y);rail.opacity=Math.max(rail.opacity,opacity);}
        else rails.set(node.id,{x,top,bottom:end.y,color:node.id===sheet.root.id?undefined:node.branchColor,opacity});
        stroke={...edge,points:[{x,y:end.y},end]};
      }
    }
    if(stroke.points.length<2 || stroke.width<=0 || stroke.dash==="none")continue;
    let minX=Infinity,minY=Infinity,maxX=-Infinity,maxY=-Infinity;
    for(const point of stroke.points){
      minX=Math.min(minX,point.x);minY=Math.min(minY,point.y);
      maxX=Math.max(maxX,point.x);maxY=Math.max(maxY,point.y);
    }
    // All Bézier controls, the full tapered width and hand-drawn displacement enclose the painted path.
    const pad=stroke.width+1;
    strokes.push({edge:stroke,opacity,bounds:{x:minX-pad,y:minY-pad,width:maxX-minX+2*pad,height:maxY-minY+2*pad}});
  }
  const summaries=new Map<string,Sheet["summaries"][number]>();
  // Preserve the original first match for imported sheets with duplicate IDs.
  for(const item of sheet.summaries)if(!summaries.has(item.id))summaries.set(item.id,item);
  const geometry={sheet,nodes:layout.nodes,rails,strokes,summaries,relationshipShapes:new Map(sheet.relationships.map(r=>[r.id,r.lineShape]))};
  paintGeometryCache.set(layout.edges,geometry);
  return geometry;
}
function branches(ctx:Context,{rails,strokes}:PaintGeometry,topics:Map<string,Topic>,o:PaintOptions,v:Box){
  ctx.save();ctx.lineWidth=Math.max(.85/o.camera.scale,1.8);
  const pad=ctx.lineWidth/2;
  for(const rail of rails.values()){
    if(rail.x+pad<v.x || rail.x-pad>v.x+v.width || rail.bottom+pad<v.y || rail.top-pad>v.y+v.height)continue;
    ctx.globalAlpha=.72*rail.opacity;ctx.beginPath();ctx.moveTo(rail.x,rail.top);ctx.lineTo(rail.x,rail.bottom);ctx.strokeStyle=rail.color??o.ink;ctx.stroke();
  }
  ctx.restore();
  for(const {edge,opacity,bounds} of strokes)if(opacity>0 && intersects(bounds,v))branch(ctx,edge,topics.get(edge.toId),o.dark,opacity);
}
function label(ctx:Context,text:string,x:number,y:number,bg:string,ink:string,stroke?:string,rect=labelRect(ctx,text,{x,y}),weight=550,shadowAlpha=0,strokeAlpha=1,lineWidth=.9) {
  ctx.font=labelFont(weight);round(ctx,rect,6);
  ctx.save();if(shadowAlpha){ctx.shadowColor="rgba(0,0,0,"+shadowAlpha+")";ctx.shadowBlur=3;ctx.shadowOffsetY=1;}
  ctx.fillStyle=bg;ctx.fill();ctx.restore();
  if(stroke){ctx.save();ctx.globalAlpha*=strokeAlpha;ctx.strokeStyle=stroke;ctx.lineWidth=lineWidth;ctx.stroke();ctx.restore();}
  ctx.fillStyle=ink;ctx.textAlign="center";ctx.textBaseline="middle";ctx.fillText(text,x,y);
}
function relationship(ctx:Context,r:LayoutRelationship,o:PaintOptions,lineShape?:string){
  ctx.strokeStyle=r.lineColor;ctx.lineWidth=Math.max(.85/o.camera.scale,r.lineWidth);ctx.setLineDash(r.lineStyle==="solid"?[]:(r.lineStyle==="dot"||r.lineStyle==="dotted")?[1.5,4]:[6,4]);
  const straight=lineShape==="straight"||r.lineStyle==="straight";
  ctx.beginPath();ctx.moveTo(r.p0.x,r.p0.y);
  if(straight)ctx.lineTo(r.p3.x,r.p3.y);else ctx.bezierCurveTo(r.c1.x,r.c1.y,r.c2.x,r.c2.y,r.p3.x,r.p3.y);
  ctx.stroke();ctx.setLineDash([]);arrow(ctx,r.p0,straight?r.p3:r.c1,r.startArrow,r.lineColor,Math.max(.85/o.camera.scale,r.lineWidth));arrow(ctx,r.p3,straight?r.p0:r.c2,r.endArrow,r.lineColor,Math.max(.85/o.camera.scale,r.lineWidth));
  if(r.title&&!(o.editingAnnotation?.kind==="relationship"&&o.editingAnnotation.id===r.id)){const rect=relationshipAnchor(ctx,r,straight);label(ctx,r.title,rect.x+rect.width/2,rect.y+rect.height/2,o.paper,o.ink,r.lineColor,rect,500,o.dark ? .30 : .09,.42,Math.max(.75/o.camera.scale,1));}
}
function wrap(ctx:Context,value:string,maxWidth:number,rows:number) {
  const result:string[]=[];
  function push(line:string){result.push(line);}
  outer:for(const paragraph of value.split(/\r?\n/)){
    // Shape the whole run first. Summing isolated glyph advances loses kerning
    // and can push the last CJK glyph onto a second line in a mixed-script title.
    if(ctx.measureText(paragraph).width<=maxWidth+Math.max(1,maxWidth*.025)){
      push(paragraph);if(result.length>=rows)break;continue;
    }
    let line="";
    for(const ch of paragraph) {
      const candidate=line+ch;
      if(line && ctx.measureText(candidate).width>maxWidth+1){push(line);line="";if(result.length>=rows)break outer;}
      line+=ch;
    }
    push(line);if(result.length>=rows)break;
  }
  return result;
}
export type HoverBadge=BadgeKind|"collapse"|"quickAdd"|"resize"|"task";
export type BadgeKind = "notes"|"link"|"topicLink"|"attachment";
function contentArea(node:LayoutNode):Box {
  const px=node.depth===0?24:15,py=node.depth===0?14:9;
  const r=node.textContentRect;
  const x=Math.max(px,r?.x??px),y=Math.max(py,r?.y??py);
  const right=Math.min(node.width-px,r?r.x+r.width:node.width-px);
  const bottom=Math.min(node.height-py,r?r.y+r.height:node.height-py);
  return {x:node.x+x,y:node.y+y,width:Math.max(1,right-x),height:Math.max(1,bottom-y)};
}
function titleRow(node:LayoutNode,topic?:Topic):Box {
  const area=contentArea(node),task=topic?.task;
  const metadata=task && (taskProgressPercent(task.progress)>0 || task.start || task.due || task.assignee) ? 18 : 0;
  const labels=node.labels.length?19:0,formula=node.equation?(node.fontSize||14)+8:0;
  return {...area,height:Math.max(1,area.height-labels-formula-metadata)};
}
export function detailBadges(n:LayoutNode,topic?:Topic){
  const kinds:BadgeKind[]=[];
  if(topic?.notes || n.notesPreview)kinds.push("notes");
  if(topic?.link?.trim())kinds.push(/^xmind:#/i.test(topic.link.trim())?"topicLink":"link");
  if(topicAttachment(topic))kinds.push("attachment");
  if(!kinds.length)return [];
  const content=contentArea(n),image=n.imageRect;
  const right=image && n.x+image.x>=content.x+content.width-1?content.x+content.width:n.x+n.width-10;
  const row=titleRow(n,topic),start=Math.max(content.x,right-(kinds.length*16-4)),y=row.y+row.height/2;
  return kinds.map((kind,i)=>({kind,x:start+6+i*16,y}));
}
export function taskPoint(n:LayoutNode,t?:Topic):Point {
  const row=titleRow(n,t),sticker=t?.sticker?.trim();
  const stickerOffset=sticker?Math.min(24,Math.max(16,row.height-2))+5:0;
  return {x:row.x+(sticker?stickerOffset+7.5:4),y:row.y+row.height/2};
}
function readableInk(fill:string,fallback:string) {
  if(!/^#[\da-f]{6}$/i.test(fill))return fallback;
  const [r,g,b]=[1,3,5].map(i=>parseInt(fill.slice(i,i+2),16)/255).map(c=>c<=.04045?c/12.92:((c+.055)/1.055)**2.4);
  const luminance=r*.2126+g*.7152+b*.0722;
  const darkL=.2126*((23/255+.055)/1.055)**2.4+.7152*((23/255+.055)/1.055)**2.4+.0722*((27/255+.055)/1.055)**2.4;
  const darkContrast=(Math.max(luminance,darkL)+.05)/(Math.min(luminance,darkL)+.05);
  const whiteContrast=1.05/(luminance+.05);
  if(Math.max(darkContrast,whiteContrast)>=4.5)return darkContrast>=whiteContrast?"#17171b":"#fff";
  return (luminance+.05)/.05>=whiteContrast?"#000":"#fff";
}
function badgeGlyph(ctx:Context,x:number,y:number,kind:BadgeKind,color:string) {
  ctx.save();ctx.translate(x-6,y-6);ctx.scale(12/14,12/13);ctx.strokeStyle=color;ctx.lineWidth=1.15;ctx.setLineDash([]);
  ctx.beginPath();
  if(kind==="notes"){
    ctx.moveTo(8.5,1.5);ctx.lineTo(3.5,1.5);ctx.quadraticCurveTo(2,1.5,2,3);ctx.lineTo(2,10.5);
    ctx.quadraticCurveTo(2,12,3.5,12);ctx.lineTo(10.5,12);ctx.quadraticCurveTo(12,12,12,10.5);ctx.lineTo(12,5);ctx.closePath();
    ctx.moveTo(8.5,1.5);ctx.lineTo(8.5,5);ctx.lineTo(12,5);ctx.moveTo(4.5,7.5);ctx.lineTo(9.5,7.5);ctx.moveTo(4.5,9.5);ctx.lineTo(8,9.5);
  }else if(kind==="attachment"){
    ctx.moveTo(10.5,5.2);ctx.lineTo(5.4,10.3);ctx.quadraticCurveTo(3.2,11.2,3.1,8);ctx.lineTo(8.4,2.7);
    ctx.quadraticCurveTo(11.2,2,11.4,5.7);ctx.lineTo(6.7,10.4);
  }else if(kind==="topicLink"){
    ctx.roundRect(2,2,10,9,2);ctx.moveTo(4.5,6.5);ctx.lineTo(9.5,6.5);ctx.moveTo(7.5,4.3);ctx.lineTo(9.8,6.5);ctx.lineTo(7.5,8.7);
  }else{
    ctx.moveTo(6,2.5);ctx.lineTo(3.5,2.5);ctx.quadraticCurveTo(2,2.5,2,4);ctx.lineTo(2,10);
    ctx.quadraticCurveTo(2,11.5,3.5,11.5);ctx.lineTo(9.5,11.5);ctx.quadraticCurveTo(11,11.5,11,10);ctx.lineTo(11,7.5);
    ctx.moveTo(6.5,7);ctx.lineTo(12,1.5);ctx.moveTo(8,1.5);ctx.lineTo(12,1.5);ctx.lineTo(12,5.5);
  }
  ctx.stroke();ctx.restore();
}
function drawTopicBadges(ctx:Context,n:LayoutNode,t:Topic|undefined,o:PaintOptions) {
  if(o.camera.scale<=.26&&!o.selected.has(n.id)&&!o.searchMatches?.has(n.id)&&n.depth!==0)return;
  const opacity=ctx.globalAlpha*frameOpacity(n)*(o.selected.has(n.id)?1:o.searchOpacity?.get(n.id)??1);if(opacity<=0)return;
  const ink=t?.style?.textColor||n.effectiveText,hovered=o.hover===n.id;
  for(const badge of detailBadges(n,t)){
    const color=badge.kind==="notes"||/^(white|#fff(?:fff)?)$/i.test(ink)?ink:badge.kind==="link"?o.accent:badge.kind==="topicLink"?"#af52de":"#ff9500";
    const active=hovered&&o.hoverBadge===badge.kind;
    ctx.save();
    if(active){
      ctx.globalAlpha=opacity*.12;round(ctx,{x:badge.x-8.5,y:badge.y-8.5,width:17,height:17},3.5);
      ctx.fillStyle=color;ctx.fill();
    }
    ctx.globalAlpha=opacity*(active ? .96 : badge.kind==="notes" ? .62 : .78);
    badgeGlyph(ctx,badge.x,badge.y,badge.kind,color);ctx.restore();
  }
}
function drawTopic(ctx:Context,n:PresentedNode,t:Topic|undefined,defaultFont:string|undefined,o:PaintOptions) {
  const {x,y,width:w,height:h}=n, selected=o.selected.has(n.id),drop=o.drop===n.id;
  const hover=o.hoverProgress?.get(n.id),hovered=hover?.alpha??Number(o.hover===n.id);
  const scale=o.camera.scale,style=t?.style,plain=/^(none|plain|text|underline|line|bracket)$/.test(n.shape);
  const ink=style?.textColor || n.effectiveText;
  const opacity=ctx.globalAlpha*frameOpacity(n)*(o.selected.has(n.id)?1:o.searchOpacity?.get(n.id)??1);if(opacity<=0)return;
  ctx.save();ctx.globalAlpha=opacity;topicPath(ctx,n,n.shape);
  if(!plain){
    ctx.save();ctx.globalAlpha=opacity*Math.max(0,Math.min(n.fillOpacity??1,1));
    if(style?.shadow??(n.depth<2)){ctx.shadowColor=o.dark?"rgba(0,0,0,.22)":"rgba(0,0,0,.09)";ctx.shadowBlur=n.depth===0?8:4;ctx.shadowOffsetY=n.depth===0?2:1;}
    ctx.fillStyle=n.effectiveFill;ctx.fill();ctx.restore();
  }
  if(!/^(none|plain|text)$/.test(n.shape)&&n.borderWidth>0){
    const underline=n.shape==="underline"||n.shape==="line";
    const width=style?.borderWidth ?? (underline?Math.max(.85/scale,Math.min(4,style?.lineWidth??1)):Math.max(.75/scale,n.borderWidth));
    ctx.save();ctx.strokeStyle=underline?n.branchColor:n.effectiveBorder;
    ctx.globalAlpha=opacity*(underline ? .92 : style?.border ? 1 : n.depth===0 ? .25 : n.depth===1 ? .88 : .58);
    ctx.lineWidth=width;ctx.setLineDash(linePattern(n.borderDash,width));ctx.stroke();ctx.restore();
  }
  const relationshipTarget=o.relationshipTarget===n.id,match=o.searchMatches?.has(n.id);
  if(o.editing!==n.id&&(selected||hovered||match||drop||relationshipTarget)){
    const pad=selectionRing.outset/scale,b={x:x-pad,y:y-pad,width:w+2*pad,height:h+2*pad};
    const active=selected||drop||relationshipTarget;
    topicPath(ctx,b,plain?"rounded":n.shape);ctx.strokeStyle=match?(o.dark?"#ff9f0a":"#ff9500"):o.accent;
    if(relationshipTarget){ctx.globalAlpha=opacity*selectionRing.relationshipFillAlpha;ctx.fillStyle=o.accent;ctx.fill();}
    if(active){ctx.globalAlpha=opacity*selectionRing.haloAlpha;ctx.lineWidth=selectionRing.haloWidth/scale;ctx.stroke();}
    ctx.globalAlpha=opacity*(active||match?1:selectionRing.hoverAlpha*hovered);
    ctx.lineWidth=(active?selectionRing.activeWidth:selectionRing.hoverWidth)/scale;ctx.stroke();ctx.globalAlpha=opacity;
    if(selected&&o.resize&&o.selected.size===1&&scale>.3){
      ctx.fillStyle=o.accent;
      for(const handle of widthHandles(n,scale)){
        round(ctx,handle,handle.width/2);ctx.fill();
        ctx.strokeStyle=o.paper;ctx.lineWidth=.9/scale;ctx.stroke();
      }
    }
  }
  const details=scale>.26||selected||match||n.depth===0;
  const image=o.images?.get(n.id),rect=o.imagePreview?.id===n.id?o.imagePreview.rect:placedImage(n,image);
  if(image&&rect&&o.editing!==n.id&&(details||scale>=.14&&Math.min(rect.width,rect.height)*scale>=16)){
    ctx.drawImage(image,rect.x,rect.y,rect.width,rect.height);
    if(selected&&o.imageHandles){
      ctx.save();ctx.strokeStyle=o.accent;ctx.lineWidth=1/scale;ctx.strokeRect(rect.x,rect.y,rect.width,rect.height);
      const side=7/scale;ctx.fillStyle=o.paper;
      for(const p of imageCorners(rect)){round(ctx,{x:p.x-side/2,y:p.y-side/2,width:side,height:side},1.5/scale);ctx.fill();ctx.stroke();}
      ctx.restore();
    }
  }
  if(!details){ctx.restore();return;}
  {
    const font=n.fontSize||14,area=contentArea(n),badges=detailBadges(n,t);
    const optical=n.titleWidthScale,titleScale=typeof optical==="number"&&Number.isFinite(optical)&&optical>0?optical:1;
    const badgeWidth=badges.length?badges.length*16+2:0;
    const family=(style?.fontName||defaultFont||"").replace(/["\\]/g,"");
    const weights:Record<string,string>={ultralight:"100",thin:"200",light:"300",normal:"400",regular:"400",medium:"500",semibold:"600",bold:"700",heavy:"800",black:"900"};
    const weight=style?.fontWeight && (weights[style.fontWeight.toLowerCase()] || (/^[1-9]00$/.test(style.fontWeight)?style.fontWeight:null)) || (style?.bold===true?"700":style?.bold===false?"400":n.depth===0?"700":n.depth===1?"600":"400");
    ctx.font=(n.italic?"italic ":"")+weight+" "+font+"px "+(family?'"'+family+'", ':"")+systemFont;
    const task=n.taskProgress!=null,taskSpace=task?18:0,row=titleRow(n,t),sticker=t?.sticker?.trim();
    const stickerSize=sticker?Math.min(24,Math.max(16,row.height-2)):0;
    const titleLeft=area.x+(sticker?stickerSize+5:0)+taskSpace;
    const remaining=Math.max(1,area.width-(titleLeft-area.x)-badgeWidth);
    const centerY=row.y+row.height/2;
    if(sticker)drawMapSticker(ctx,sticker,area.x,centerY-stickerSize/2,stickerSize);
    if(task){
      const p=taskPoint(n,t),progress=Math.max(0,Math.min(100,n.taskProgress??0));
      ctx.save();
      round(ctx,{x:p.x-7.5,y:p.y-7.5,width:15,height:15},4);
      ctx.fillStyle=progress===100?o.accent:o.paper;ctx.fill();ctx.strokeStyle=progress>0?o.accent:ink;ctx.lineWidth=1.3;ctx.stroke();
      if(progress===100){ctx.strokeStyle="#fff";ctx.beginPath();ctx.moveTo(p.x-4,p.y);ctx.lineTo(p.x-1,p.y+3);ctx.lineTo(p.x+4.5,p.y-3.5);ctx.stroke();}
      else if(progress>0){ctx.beginPath();ctx.moveTo(p.x,p.y);ctx.arc(p.x,p.y,4.8,-Math.PI/2,-Math.PI/2+2*Math.PI*progress/100);ctx.closePath();ctx.fillStyle=o.accent;ctx.fill();}
      ctx.restore();
    }
    const parts=splitClozes(n.title),spans:{start:number;end:number}[]=[];
    let title="";
    for(const part of parts){
      const start=title.length;
      const chunk=style?.textCase==="capitalize"||style?.textCase==="title"?part.text.replace(/(^|[\s-])(\p{L})/gu,(_m,sep:string,ch:string)=>sep+ch.toLocaleUpperCase()):part.text;
      title+=chunk;
      if(part.group!==undefined)spans.push({start,end:title.length});
    }
    const align=n.textAlignment,alignX=(width:number,space:number)=>align==="right"?space-width:align==="center"?(space-width)/2:0;
    const markers=n.markers.slice(0,8),markerWidth=markers.length*15;
    let textX=titleLeft,maxW=remaining,textTop=row.y,textHeight=row.height;
    if(markers.length&&remaining-markerWidth<72){
      const perRow=Math.max(1,Math.floor((remaining+2)/15)),rows=Math.ceil(markers.length/perRow);
      markers.forEach((marker,i)=>{
        const r=Math.floor(i/perRow),col=i%perRow,rowItems=Math.min(perRow,markers.length-r*perRow);
        drawMapMarker(ctx,marker,titleLeft+alignX(rowItems*15-2,remaining)+15*col,row.y+16*r,13);
      });
      textTop+=rows*16+2;textHeight=Math.max(1,textHeight-rows*16-2);
    }else if(markers.length){
      const titleWidth=Math.min(remaining-markerWidth,Math.ceil(ctx.measureText(title).width*titleScale));
      const start=titleLeft+alignX(markerWidth+titleWidth,remaining);
      markers.forEach((marker,i)=>drawMapMarker(ctx,marker,start+15*i,centerY-6.5,13));
      textX=start+markerWidth;maxW=Math.max(1,titleWidth);
    }
    const lineH=font*1.32;
    const lines=wrap(ctx,title,maxW/titleScale,Math.max(1,Math.floor((textHeight+1)/lineH)));
    let cy=textTop+(textHeight-lines.length*lineH)/2+lineH/2+(titleScale!==1?font*.075:0),cursor=0;
    ctx.fillStyle=ink;ctx.textBaseline="middle";ctx.textAlign="left";
    if(o.editing!==n.id)for(const line of lines){
      const measured=ctx.measureText(line).width*titleScale,lw=Math.min(measured,maxW),ratio=titleScale*(measured?lw/measured:1);
      const lx=textX+alignX(lw,maxW),start=title.indexOf(line,cursor);
      if(start>=0){
        const end=start+line.length;
        for(const span of spans){
          const a=Math.max(start,span.start),b=Math.min(end,span.end);if(a>=b)continue;
          const x1=lx+ctx.measureText(line.slice(0,a-start)).width*ratio;
          const x2=lx+ctx.measureText(line.slice(0,b-start)).width*ratio;
          ctx.save();ctx.fillStyle=o.accent;ctx.globalAlpha=opacity*(o.dark ? .32 : .19);
          round(ctx,{x:x1-.8,y:cy-font*.57,width:x2-x1+1.6,height:font*1.16},3);ctx.fill();
          ctx.globalAlpha=opacity*.8;ctx.fillRect(x1,cy+font*.48,x2-x1,Math.max(.8,font*.07));ctx.restore();
        }
        cursor=end;
      }
      ctx.save();
      if(task && n.taskProgress===100 && !style?.textColor)ctx.globalAlpha=opacity*.62;
      ctx.save();ctx.translate(lx,cy);ctx.scale(titleScale,1);ctx.fillText(line,0,0,maxW/titleScale);ctx.restore();
      const strike=n.strikethrough||(task&&n.taskProgress===100&&style?.strikethrough==null);
      if(n.underline||strike){ctx.lineWidth=1;ctx.strokeStyle=ink;ctx.beginPath();
        for(const off of [...(n.underline?[font*.47]:[]),...(strike?[0]:[])]){ctx.moveTo(lx,cy+off);ctx.lineTo(lx+lw,cy+off);}
        ctx.stroke();}
      ctx.restore();cy+=lineH;
    }
    const tags=n.labels,labelsHeight=tags.length?19:0;
    if(n.equation&&o.editing!==n.id){
      drawMapFormula(ctx,n.equation,{x:area.x,y:area.y+area.height-labelsHeight-font,width:area.width,height:font},ink);
    }
    if(tags.length){
      let tx=area.x;const ty=area.y+area.height-16;
      ctx.font="500 10px "+systemFont;
      const shown=tags.length>1&&area.width<64?[tags.length+" labels"]:tags.length>2&&area.width<80?[tags[0],"+"+(tags.length-1)]:[...tags.slice(0,2),...(tags.length>2?["+"+(tags.length-2)]:[])];
      shown.forEach((tag,i)=>{
        const reserve=(shown.length-i-1)*28,tw=Math.min(Math.max(1,area.x+area.width-tx-reserve),Math.max(24,Math.min(140,Math.ceil(ctx.measureText(tag).width)+12)));
        round(ctx,{x:tx,y:ty,width:tw,height:16},4.5);ctx.fillStyle=o.dark?"rgba(255,255,255,.12)":"rgba(0,0,0,.06)";ctx.fill();
        ctx.save();ctx.globalAlpha=opacity*.28;ctx.strokeStyle=n.effectiveBorder;ctx.lineWidth=Math.max(.7,.75/scale);ctx.stroke();ctx.restore();
        ctx.fillStyle=ink;ctx.fillText(tag,tx+5,ty+8,Math.max(1,tw-10));tx+=tw+4;
      });
    }
  }
  if(t?.task && o.editing!==n.id){
    const due=t.task.due?.trim(),assignee=t.task.assignee?.trim(),pills=[...(due?[{text:due,color:o.dark?"#ff9f0a":"#a05106"}]:[]),...(assignee?[{text:"@"+assignee,color:o.dark?o.ink:n.branchColor}]:[])];
    let tx=x+4;
    ctx.font="500 9.5px "+systemFont;ctx.textBaseline="middle";ctx.textAlign="left";
    for(const pill of pills){
      const width=Math.ceil(ctx.measureText(pill.text).width)+10,ty=y+h+3;
      round(ctx,{x:tx,y:ty,width,height:15},4);ctx.fillStyle=o.paper;ctx.fill();
      ctx.save();ctx.fillStyle=pill.color;ctx.globalAlpha=opacity*(o.dark ? .24 : .13);ctx.fill();ctx.strokeStyle=pill.color;ctx.globalAlpha=opacity*.28;ctx.lineWidth=.7;ctx.stroke();ctx.restore();
      ctx.fillStyle=pill.color;ctx.fillText(pill.text,tx+5,ty+7.5);tx+=width+4;
    }
  }
  const fraction=n.collapseFraction??Number(n.collapsed);
  if(n.childCount&&(hovered||selected||n.collapsed||fraction>.001)){
    const box=collapseHandle(n),cx=box.x+box.width/2,cy=box.y+box.height/2;
    const hot=hover?.collapse??0,filled=fraction>.5;
    const alpha=opacity*(selected||n.collapsed||fraction>.001?1:hovered);
    const pulse=n.collapsePulse??0,boost=(1+.08*pulse)*(1+.12*hot);
    ctx.save();ctx.globalAlpha=alpha;ctx.translate(cx,cy);ctx.rotate(pulse*(n.collapsed ? .055 : -.055));ctx.scale(boost,boost);
    round(ctx,{...box,x:-box.width/2,y:-box.height/2},box.height/2);
    ctx.strokeStyle=o.paper;ctx.lineWidth=Math.max(1.5/scale,2.2);ctx.stroke();
    ctx.fillStyle=filled?n.branchColor:o.paper;ctx.fill();
    if(hot&&!filled){ctx.fillStyle=o.accent;ctx.globalAlpha=alpha*.12*hot;ctx.fill();ctx.globalAlpha=alpha;}
    ctx.strokeStyle=filled?n.branchColor:selected||hot>.25?o.accent:o.dark?"#ffffff5c":"#00000047";
    ctx.lineWidth=Math.max(.75/scale,1.1);ctx.stroke();
    if(fraction<1){
      ctx.globalAlpha=alpha*(1-fraction);ctx.strokeStyle=selected||hot>.25?o.accent:o.ink;
      ctx.beginPath();ctx.moveTo(-3,0);ctx.lineTo(3,0);ctx.stroke();
    }
    if(fraction>0){
      const count=n.descendantCount??n.childCount;
      ctx.globalAlpha=alpha*fraction;ctx.fillStyle=filled?readableInk(n.branchColor,"#fff"):n.branchColor;
      ctx.font="600 9.5px "+systemFont;ctx.textAlign="center";ctx.textBaseline="middle";
      ctx.fillText(count>99?"99+":String(count),0,0);
    }
    ctx.restore();
  }
  if(o.quickAdd&&hovered&&o.editing!==n.id&&scale>.35){
    const box=quickAddRect(n),arm=box.width*.26,hot=hover?.quickAdd??0,alpha=opacity*hovered;
    ctx.save();ctx.globalAlpha=alpha;ctx.translate(box.x+box.width/2,box.y+box.height/2);if(hot)ctx.scale(1+.1*hot,1+.1*hot);
    ctx.beginPath();ctx.arc(0,0,box.width/2,0,Math.PI*2);ctx.fillStyle=o.paper;ctx.fill();
    if(hot){ctx.fillStyle=o.accent;ctx.globalAlpha=alpha*.16*hot;ctx.fill();}
    ctx.strokeStyle=o.accent;ctx.lineWidth=Math.max(.85/scale,1.1);ctx.globalAlpha=alpha*(.85+.15*hot);ctx.stroke();
    ctx.globalAlpha=alpha;ctx.beginPath();ctx.lineWidth=Math.max(1/scale,1.3);
    ctx.moveTo(-arm,0);ctx.lineTo(arm,0);ctx.moveTo(0,-arm);ctx.lineTo(0,arm);ctx.stroke();
    ctx.restore();
  }
  ctx.restore();
}
export function paintScene(ctx:Context,sheet:Sheet,layout:SheetLayout|null,topics:Map<string,Topic>,o:PaintOptions,branchViewport=o.viewport,screenClip?:Box) {
  if(!o.transparentBackground){
    // Replace the previous frame even when the workbook specifies translucent paper.
    ctx.save();ctx.globalCompositeOperation="copy";ctx.fillStyle=o.paper;
    if(screenClip)ctx.fillRect(screenClip.x,screenClip.y,screenClip.width,screenClip.height);
    else ctx.fillRect(0,0,o.width,o.height);
    ctx.restore();
  }
  const {x,y,scale}=o.camera;
  if(o.grid && scale>.35){
    const step=24*scale;
    paintDotGrid(ctx,o.width,o.height,x,y,step,o.dark,screenClip);
  }
  if(!layout)return;
  ctx.save();ctx.translate(x,y);ctx.scale(scale,scale);ctx.lineCap="round";ctx.lineJoin="round";
  const annPad=64/scale;
  for(const boundary of layout.boundaries){
    const b=boundary,opacity=frameOpacity(b);if(!opacity)continue;
    if(!intersects({x:b.x-annPad,y:b.y-annPad-28,width:b.width+2*annPad,height:b.height+2*annPad+28},o.viewport))continue;
    ctx.save();ctx.globalAlpha=opacity;boundaryPath(ctx,b,b.shape);
    ctx.fillStyle=b.fillColor;
    ctx.save();if(/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(b.fillColor))ctx.globalAlpha=opacity*(o.dark ? 0.14 : 0.08);ctx.fill();ctx.restore();
    ctx.save();ctx.strokeStyle=b.borderColor;ctx.globalAlpha=opacity*.88;ctx.lineWidth=Math.max(.85/scale,b.borderWidth);
    const dash=b.lineStyle==="solid"?[]:b.lineStyle==="dot"||b.lineStyle==="dotted"?[1.5,4]:[6,4];
    ctx.setLineDash(dash);if(b.borderWidth>0)ctx.stroke();ctx.restore();
    if(b.title.trim()&&!(o.editingAnnotation?.kind==="boundary"&&o.editingAnnotation.id===b.id)){const rect=boundaryLabelRect(ctx,b);
      label(ctx,b.title.trim(),rect.x+rect.width/2,rect.y+rect.height/2,b.borderColor,readableInk(b.borderColor,o.ink),undefined,rect,600,o.dark ? .25 : .10);}
    ctx.restore();
  }
  const geometry=paintGeometry(layout,sheet);
  branches(ctx,geometry,topics,o,branchViewport);
  for(const s of layout.summaries){
    const opacity=frameOpacity(s);if(!opacity)continue;
    const minX=Math.min(s.braceX,s.labelX)-annPad-220,maxX=Math.max(s.braceX,s.labelX)+annPad+220;
    const minY=Math.min(s.braceY1,s.braceY2,s.labelY)-annPad-24,maxY=Math.max(s.braceY1,s.braceY2,s.labelY)+annPad+24;
    if(!intersects({x:minX,y:minY,width:maxX-minX,height:maxY-minY},o.viewport))continue;
    ctx.save();ctx.globalAlpha=opacity;
    ctx.strokeStyle=s.lineColor;ctx.lineWidth=Math.max(.85/scale,1.8);traceAnnotationSummary(ctx,s);ctx.stroke();
    const model=geometry.summaries.get(s.id);
    if(!(o.editingAnnotation?.kind==="summary"&&o.editingAnnotation.id===s.id))paintAnnotationSummaryLabel(ctx,s,model?.topicStyle?.fill??annotationSummaryFill(o.dark),model?.topicStyle?.textColor??o.ink,model?.topicStyle?.border??s.lineColor,scale);
    ctx.restore();
  }
  for(const r of layout.relationships){
    const opacity=frameOpacity(r);if(!opacity)continue;
    const minX=Math.min(r.p0.x,r.c1.x,r.c2.x,r.p3.x)-annPad-120,maxX=Math.max(r.p0.x,r.c1.x,r.c2.x,r.p3.x)+annPad+120;
    const minY=Math.min(r.p0.y,r.c1.y,r.c2.y,r.p3.y)-annPad-40,maxY=Math.max(r.p0.y,r.c1.y,r.c2.y,r.p3.y)+annPad+40;
    if(!intersects({x:minX,y:minY,width:maxX-minX,height:maxY-minY},o.viewport))continue;
    const shape=geometry.relationshipShapes.get(r.id)??undefined;
    ctx.save();ctx.globalAlpha=opacity;relationship(ctx,r,o,shape);ctx.restore();
  }
  if(o.selectedAnnotation)paintAnnotationSelection(ctx,o.selectedAnnotation,layout,sheet,topics,scale,o.accent,{paper:o.paper,ink:o.ink,dark:o.dark,editing:o.editingAnnotation});
  const callouts=calloutGeometry(layout),calloutPadding=6/scale;
  // Never use the final spatial index for interpolated or retiring nodes.
  // Callouts can be visible even when their owner is outside the viewport.
  const area={x:o.viewport.x-calloutPadding,y:o.viewport.y-calloutPadding,
    width:o.viewport.width+2*calloutPadding,height:o.viewport.height+2*calloutPadding};
  const candidates=o.index ? o.index.inRect(o.viewport,24) : layout.nodes.filter(node=>{
    if(intersects({x:node.x-24,y:node.y-24,width:node.width+48,height:node.height+48},o.viewport))return true;
    const callout=callouts.get(node.id);
    return !!callout&&intersects(callout.bounds,area);
  });
  if(o.index&&callouts.size){
    const visible=new Set(candidates);
    for(const [id,callout] of callouts){
      if(!intersects(callout.bounds,area))continue;
      const owner=o.index.byId.get(id);
      if(owner&&!visible.has(owner))candidates.push(owner);
    }
  }
  const phase=(node:LayoutNode)=>frameTransition(node)?.phase==="retiring"?0:frameTransition(node)?.phase==="entering"?1:2;
  const rank=o.index?.ranks;
  candidates.sort((a,b)=>phase(a)-phase(b)||(phase(a)===1?b.depth-a.depth:compareTopicLayers(a,b,o.selected,o.hover))
    ||(rank&&callouts.size?rank.get(a.id)!-rank.get(b.id)!:0));
  for(const node of candidates){
    const topic=topics.get(node.id);drawTopic(ctx,node,topic,sheet.globalFont??undefined,o);
    const callout=callouts.get(node.id);
    if(callout)paintCallout(ctx,callout,node,topic,{palette:o,zoom:scale,viewport:o.viewport,accent:o.accent,dark:o.dark,
      selected:o.selectedAnnotation?.kind==="callout"&&o.selectedAnnotation.id===node.id,
      editing:o.editingAnnotation?.kind==="callout"&&o.editingAnnotation.id===node.id,
      showDetails:scale>.26||node.id===sheet.root.id||o.selected.has(node.id)||!!o.searchMatches?.has(node.id),
      opacity:Math.min(frameOpacity(node),frameOpacity(callout))*(o.searchOpacity?.get(node.id)??1)});
    drawTopicBadges(ctx,node,topic,o);
  }
  if(o.dropCue)paintDropCue(ctx,o.dropCue,scale,o.accent);
  if(o.drag){
    const n=o.index?.byId.get(o.drag.id)??layout.nodes.find(node=>node.id===o.drag?.id);
    if(n){
      // The painter uses world coordinates. Translate by the displacement
      // from this frame's node origin, not by the absolute ghost origin.
      const dx=o.drag.at.x-o.drag.offset.x-n.x,dy=o.drag.at.y-o.drag.offset.y-n.y;
      ctx.save();
      ctx.globalAlpha=o.ghostAlpha??.72;
      ctx.translate(dx+20/scale,dy+26/scale);
      drawTopic(ctx,n,topics.get(n.id),sheet.globalFont??undefined,o);
      drawTopicBadges(ctx,n,topics.get(n.id),o);
      ctx.restore();
    }
  }
  if(o.marquee){const b=o.marquee;ctx.fillStyle=o.accent;ctx.globalAlpha=.12;ctx.fillRect(b.x,b.y,b.width,b.height);
    ctx.globalAlpha=.8;ctx.lineWidth=1/scale;ctx.strokeStyle=o.accent;ctx.strokeRect(b.x,b.y,b.width,b.height);}
  ctx.restore();
}

function paintDotGrid(ctx: Context, width: number, height: number, x: number, y: number, step: number, dark: boolean, clip?: Box) {
  let gridStep = step;
  if (!(gridStep > 0)) return;
  while (gridStep < 16) gridStep *= 2;
  const dpr = Math.max(1, ctx.getTransform().a || 1);
  const dot = Math.max(1, Math.round(dpr)) / dpr;
  const minX = clip ? Math.max(0, clip.x - dot) : 0;
  const minY = clip ? Math.max(0, clip.y - dot) : 0;
  const maxX = clip ? Math.min(width, clip.x + clip.width + dot) : width;
  const maxY = clip ? Math.min(height, clip.y + clip.height + dot) : height;
  if (minX > maxX || minY > maxY) return;
  let startX = ((x % gridStep) + gridStep) % gridStep;
  let startY = ((y % gridStep) + gridStep) % gridStep;
  if (startX < minX) startX += Math.ceil((minX - startX) / gridStep) * gridStep;
  if (startY < minY) startY += Math.ceil((minY - startY) / gridStep) * gridStep;
  ctx.save();
  ctx.fillStyle = dark ? "rgba(255,255,255,.12)" : "rgba(0,0,0,.12)";
  ctx.beginPath();
  for (let gx = startX; gx <= maxX; gx += gridStep) {
    const px = Math.round(gx * dpr) / dpr;
    for (let gy = startY; gy <= maxY; gy += gridStep) {
      ctx.rect(px, Math.round(gy * dpr) / dpr, dot, dot);
    }
  }
  ctx.fill();
  ctx.restore();
}
