import type { LayoutNode, Sheet, SheetLayout, Topic } from "../../types/aexus";
import { fixedBoundaryRect } from "./workbookEditing";
import { annotationSummaryTextRect,boundaryLabelRect,labelContext,relationPoint,relationshipAnchor } from "./GraphSurfaceLabels";

export interface Point { x: number; y: number }
export interface Box extends Point { width: number; height: number }
export interface Camera extends Point { scale: number }
export interface PresentedNode extends LayoutNode {
  descendantCount?:number;
  collapseFraction?:number;
  collapsePulse?:number;
}
export const MIN_ZOOM = .002;
export const MAX_ZOOM = 4;
export const stops = [MIN_ZOOM, .005, .01, .02, .05, .1, .25, .5, .75, 1, 1.25, 1.5, 2, 3, MAX_ZOOM];
export const world = (p: Point, c: Camera): Point => ({ x: (p.x-c.x)/c.scale, y: (p.y-c.y)/c.scale });
export const screen = (p: Point, c: Camera): Point => ({ x: p.x*c.scale+c.x, y: p.y*c.scale+c.y });
export const clampZoom = (value: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value));
export const intersects = (a: Box, b: Box) => a.x <= b.x+b.width && a.x+a.width >= b.x && a.y <= b.y+b.height && a.y+a.height >= b.y;
export const contains = (b: Box,p: Point,pad=0) => p.x>=b.x-pad && p.x<=b.x+b.width+pad && p.y>=b.y-pad && p.y<=b.y+b.height+pad;
export const between = (a:Point,b:Point):Box => ({x:Math.min(a.x,b.x),y:Math.min(a.y,b.y),width:Math.abs(a.x-b.x),height:Math.abs(a.y-b.y)});

export function filterLayout(layout:SheetLayout|null,sheet:Sheet,ids:ReadonlySet<string>|null|undefined):SheetLayout|null {
  if(!layout||!ids)return layout;
  const groups=(records:{id:string;topics:string[]}[])=>new Set(records.filter(r=>r.topics.length>0&&r.topics.every(id=>ids.has(id))).map(r=>r.id));
  const boundaries=groups(sheet.boundaries),summaries=groups(sheet.summaries);
  for(const frame of sheet.boundaries)if(!frame.topics.length&&fixedBoundaryRect(frame))boundaries.add(frame.id);
  return {...layout,nodes:layout.nodes.filter(n=>ids.has(n.id)),edges:layout.edges.filter(e=>ids.has(e.fromId)&&ids.has(e.toId)),
    boundaries:layout.boundaries.filter(b=>boundaries.has(b.id)),summaries:layout.summaries.filter(s=>summaries.has(s.id)),
    relationships:layout.relationships.filter(r=>ids.has(r.sourceId)&&ids.has(r.targetId)),
    callouts:(layout.callouts??[]).filter(item=>ids.has(item.topicId))};
}
export function sceneBounds(layout:SheetLayout,sheet?:Sheet): Box {
  // Rust's bounds include solver overscan. Measure visible geometry once so the
  // camera also accounts for labels and curves outside the topic rectangles.
  let left=Infinity,top=Infinity,right=-Infinity,bottom=-Infinity;
  function extend(x:number,y:number,w=0,h=0) {
    left=Math.min(left,x); top=Math.min(top,y); right=Math.max(right,x+w); bottom=Math.max(bottom,y+h);
  }
  // Native worldBounds unions paintBounds (MapCanvasAnnotations.swift).
  // This reserves room for a hover handle or badge before either is revealed.
  for(const n of layout.nodes){
    const inset=24;
    extend(n.x-inset,n.y-inset,n.width+2*inset,n.height+2*inset);
    if(n.childCount){const handle=collapseHandle(n);extend(handle.x-4,handle.y-4,handle.width+8,handle.height+8);}
    const add=quickAddRect(n);extend(add.x-3,add.y-3,add.width+6,add.height+6);
  }
  const ctx=labelContext(),models=new Map(sheet?.relationships.map(r=>[r.id,r]));
  for(const b of layout.boundaries){
    extend(b.x-1,b.y-1,b.width+2,b.height+2);
    if(b.title.trim()){const rect=boundaryLabelRect(ctx,b);extend(rect.x,rect.y,rect.width,rect.height);}
  }
  for(const r of layout.relationships){
    const straight=models.get(r.id)?.lineShape==="straight"||r.lineStyle==="straight";
    for(let i=0;i<=16;i++){const p=relationPoint(r,straight,i/16),pad=straight?12:0;extend(p.x-pad,p.y-pad,pad*2,pad*2);}
    if(r.title){const pill=relationshipAnchor(ctx,r,straight);extend(pill.x-1,pill.y-.5,pill.width+2,pill.height+1);}
  }
  for(const s of layout.summaries) {
    const left=s.labelX<s.braceX;extend(s.braceX-(left?26:2),s.braceY1-2,28,s.braceY2-s.braceY1+4);
    if(s.title){const b=annotationSummaryTextRect(ctx,s);extend(b.x-7,b.y-4,b.width+14,b.height+8);}
  }
  for(const item of layout.callouts??[]){const b=item.bounds;extend(b.x,b.y,b.width,b.height);}
  for(const edge of layout.edges)if(edge.kind==="matrix")for(const p of edge.points)extend(p.x,p.y);
  return Number.isFinite(left) ? {x:left,y:top,width:Math.max(1,right-left),height:Math.max(1,bottom-top)} : {x:0,y:0,width:1,height:1};
}
export function fitCamera(bounds:Box,width:number,height:number,opening:LayoutNode|undefined):Camera {
  // Reserve safe vertical chrome insets for the bottom zoom HUD and sheet bar so fitted nodes are never clipped.
  const topInset = Math.min(36, Math.max(12, height * 0.05));
  const bottomInset = Math.min(76, Math.max(24, height * 0.12));
  const usableHeight = Math.max(1, height - topInset - bottomInset);
  const fit=clampZoom(Math.min(1.15,Math.max(1,width-96)/bounds.width,Math.max(1,usableHeight-24)/bounds.height));
  const scale=opening ? Math.max(.65,fit) : fit;
  let x=(width-bounds.width*scale)/2-bounds.x*scale;
  let y=topInset+(usableHeight-bounds.height*scale)/2-bounds.y*scale;
  if(opening && fit<scale) {
    if(bounds.width*scale>width-96) x=width/2-(opening.x+opening.width/2)*scale;
    if(bounds.height*scale>usableHeight-24) y=topInset+usableHeight/2-(opening.y+opening.height/2)*scale;
    const margin=Math.min(56,Math.min(width,usableHeight)/5);
    if((bounds.y+bounds.height-opening.y-opening.height)>(opening.y-bounds.y)*2 && bounds.height*scale>usableHeight-24) y=Math.max(topInset,margin)-opening.y*scale;
    if((bounds.x+bounds.width-opening.x-opening.width)>(opening.x-bounds.x)*2 && bounds.width*scale>width-96) x=margin-opening.x*scale;
  }
  return {x,y,scale};
}

// Only collapsed subtrees need counting. Their hidden descendants are disjoint.
export function withBadgeCounts(layout:SheetLayout|null,topics:ReadonlyMap<string,Topic>) {
  if(!layout?.nodes.some(n=>n.collapsed&&n.childCount))return layout;
  return {...layout,nodes:layout.nodes.map(node=>{
    if(!node.collapsed||!node.childCount)return node;
    const children=topics.get(node.id)?.children;
    if(!children?.length)return node;
    const pending=children.slice();
    for(let i=0;i<pending.length;i++)for(const child of pending[i].children)pending.push(child);
    return {...node,descendantCount:pending.length};
  })};
}

function outerDirection(n:LayoutNode):Point {
  switch(n.resolvedSkeleton){
    case "organization":case "tree":case "treeLeft":case "matrix":
    case "treeTableVertical":case "timelineVertical":return {x:0,y:1};
    case "organizationUp":return {x:0,y:-1};
    case "left":case "logicLeft":case "bracketLeft":
    case "fishboneRight":case "counterclockwise":return {x:-1,y:0};
    default:return {x:1,y:0};
  }
}

export function collapseHandle(n:PresentedNode):Box{
  const t=n.collapseFraction??Number(n.collapsed),d=outerDirection(n);
  const width=12+(Math.max(18,String(n.descendantCount??n.childCount).length*6+10)-12)*t,height=12+4*t;
  const offset=(size:number)=>8+(size/2-4)*t;
  const x=n.x+(n.width-width)/2+d.x*(n.width/2+offset(width));
  const y=n.y+(n.height-height)/2+d.y*(n.height/2+offset(height));
  return {x,y,width,height};
}
export function quickAddRect(n:LayoutNode):Box{
  const d=outerDirection(n),anchor=n.childCount?collapseHandle(n):n,gap=n.childCount?4:5;
  const x=anchor.x+anchor.width/2+d.x*(anchor.width/2+7.5+gap);
  const y=anchor.y+anchor.height/2+d.y*(anchor.height/2+7.5+gap);
  return {x:x-7.5,y:y-7.5,width:15,height:15};
}
export function resizedWidth(width:number,dx:number,scale:number,left:boolean){
  return Math.max(64,Math.min(900,width+dx/scale*(left?-2:2)));
}
export function widthHandles(n:LayoutNode,scale:number){
  const width=4.5/scale,height=Math.min(n.height*.52,16/scale),offset=3.5/scale;
  const y=n.y+(n.height-height)/2;
  return [n.x-offset,n.x+n.width+offset].map(cx=>({x:cx-width/2,y,width,height}));
}
/** Native stable layers: selected, then hovered, then depth; equal layers keep scene rank. */
export function compareTopicLayers(a:LayoutNode,b:LayoutNode,selected:ReadonlySet<string>,hover:string|null):number {
  const priority=(node:LayoutNode)=>selected.has(node.id)?2:node.id===hover?1:0;
  return priority(a)-priority(b)||a.depth-b.depth;
}

// Padded buckets cover both the topic outline and its external disclosure button.
export function buildIndex(nodes:LayoutNode[]) {
  const cellSize=200,buckets=new Map<string,LayoutNode[]>(),large:LayoutNode[]=[];
  const byId=new Map<string,LayoutNode>(),ranks=new Map<string,number>();let rank=0;
  for(const node of nodes) {
    byId.set(node.id,node);ranks.set(node.id,rank++);
    const x1=Math.floor((node.x-32)/cellSize),x2=Math.floor((node.x+node.width+32)/cellSize);
    const y1=Math.floor((node.y-32)/cellSize),y2=Math.floor((node.y+node.height+32)/cellSize);
    if (![x1,x2,y1,y2].every(Number.isSafeInteger) || (x2-x1+1)*(y2-y1+1)>100) {large.push(node);continue;}
    for(let y=y1;y<=y2;y++) for(let x=x1;x<=x2;x++) {
      const key=x+","+y, group=buckets.get(key);
      if(group) group.push(node); else buckets.set(key,[node]);
    }
  }
  // A large zoom-out must never enumerate millions of empty cells. Fall
  // back to a single pass for dense queries or unusual world coordinates.
  function inRect(rect:Box, padding=0):LayoutNode[] {
    const bounds={x:rect.x-padding,y:rect.y-padding,width:rect.width+2*padding,height:rect.height+2*padding};
    const x1=Math.floor(bounds.x/cellSize),x2=Math.floor((bounds.x+bounds.width)/cellSize);
    const y1=Math.floor(bounds.y/cellSize),y2=Math.floor((bounds.y+bounds.height)/cellSize);
    if(![x1,x2,y1,y2].every(Number.isSafeInteger)||(x2-x1+1)*(y2-y1+1)>=nodes.length)
      return nodes.filter(node=>intersects(node,bounds));
    const hits=new Set<LayoutNode>();
    for(const node of large)if(intersects(node,bounds))hits.add(node);
    for(let y=y1;y<=y2;y++)for(let x=x1;x<=x2;x++){
      const group=buckets.get(x+","+y);
      if(group)for(const node of group)if(intersects(node,bounds))hits.add(node);
    }
    // Restore document order before stable layer sorting or marquee selection.
    return Array.from(hits).sort((a,b)=>ranks.get(a.id)!-ranks.get(b.id)!);
  }
  return {byId,ranks,inRect,near(p:Point) { const group=buckets.get(Math.floor(p.x/cellSize)+","+Math.floor(p.y/cellSize))??[];
    return large.length ? [...large,...group] : group; }};
}
