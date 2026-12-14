import type { LayoutEdge, LayoutNode, SheetLayout } from "../../types/aexus";
import type { Box, Camera, Point, PresentedNode } from "./GraphSurfaceGeometry";
import { cameraEase, reflowEase, GraphSurfaceTransient } from "./GraphSurfaceTransient";
import { projectCalloutGeometry } from "./GraphCalloutGeometry";

const mix=(a:number,b:number,t:number)=>a+(b-a)*t;
const point=(a:Point,b:Point,t:number)=>({x:mix(a.x,b.x,t),y:mix(a.y,b.y,t)});
const box=(a:Box,b:Box,t:number)=>({...point(a,b,t),width:mix(a.width,b.width,t),height:mix(a.height,b.height,t)});
function cameraAt(a:Camera,b:Camera,t:number):Camera {
  return {...point(a,b,t),scale:mix(a.scale,b.scale,t)};
}
interface Transition {phase:"entering"|"retiring";alpha:number}
const transitions=new WeakMap<object,Transition>();
export function frameTransition(item:object){return transitions.get(item);}
export function frameOpacity(item:object){return transitions.get(item)?.alpha??1;}
export function inheritFrameTransition<T extends object>(source:object,target:T):T{
  const transition=transitions.get(source);if(transition)transitions.set(target,transition);return target;
}
function tag<T extends object>(item:T,phase:Transition["phase"],alpha:number){transitions.set(item,{phase,alpha});return item;}
const edgeKey=(e:LayoutEdge)=>JSON.stringify([e.fromId,e.toId,e.kind]);
const center=(n:Box)=>({x:n.x+n.width/2,y:n.y+n.height/2});

function collapsedAncestor(n:LayoutNode,tree:Map<string,LayoutNode>,other:Map<string,LayoutNode>):LayoutNode|undefined {
  let id=n.parentId;
  while(id){
    const ancestor=other.get(id);
    if(ancestor) return ancestor.collapsed ? ancestor : undefined;
    id=tree.get(id)?.parentId;
  }
  return undefined;
}

function ancestorFrame(n:LayoutNode,tree:Map<string,LayoutNode>,other:Map<string,LayoutNode>):Box {
  // Retain body size, even when an entire subtree shares one surviving ancestor.
  let id=n.parentId;
  while(id){
    const ancestor=other.get(id);
    if(ancestor){
      const p=center(ancestor);
      return {x:p.x-n.width/2,y:p.y-n.height/2,width:n.width,height:n.height};
    }
    id=tree.get(id)?.parentId;
  }
  return n;
}

// Bend the existing route with its endpoints. A retiring child folds back
// along its old branch, even if its new parent is on the other side of the map.
function displacedRoute(e:LayoutEdge,tree:Map<string,LayoutNode>,other:Map<string,LayoutNode>,retiring:boolean){
  const a=e.points[0],b=e.points.at(-1)!;
  const delta=(id:string)=>{
    const n=tree.get(id);
    if(!n)return {x:0,y:0};
    const start=center(n),end=center(other.get(id)??ancestorFrame(n,tree,other));
    return {x:end.x-start.x,y:end.y-start.y};
  };
  const parent=delta(e.fromId),child=delta(e.toId);
  if(e.kind==="matrix")return e.points.map(p=>({x:p.x+child.x,y:p.y+child.y}));
  const dx=b.x-a.x,dy=b.y-a.y,d=dx*dx+dy*dy;
  if(retiring&&other.has(e.fromId)&&!other.has(e.toId)){
    child.x=parent.x-dx;child.y=parent.y-dy;
  }else if(retiring&&other.has(e.toId)&&other.get(e.toId)?.parentId!==e.fromId){
    return e.points.map(p=>({x:p.x+parent.x,y:p.y+parent.y}));
  }
  return e.points.map(p=>{
    const t=d?Math.max(0,Math.min(1,((p.x-a.x)*dx+(p.y-a.y)*dy)/d)):.5;
    return {x:p.x+mix(parent.x,child.x,t),y:p.y+mix(parent.y,child.y,t)};
  });
}

// Resolve membership and route correspondence once, not on every display tick.
// Fixed topics and paths retain the solver's objects, including their text metrics.
function prepareLayout(from:SheetLayout,to:SheetLayout) {
  const previous=new Map<string,PresentedNode>(from.nodes.map(n=>[n.id,n])),dest=new Map(to.nodes.map(n=>[n.id,n]));
  const moving:{index:number;node:LayoutNode;a:Box;b:Box;alpha:number;badge:number;count:number}[]=[];
  for(const [index,node] of to.nodes.entries()){
    const old=previous.get(node.id),alpha=old?frameOpacity(old):0;
    const badge=old?.collapseFraction??Number(old?.collapsed??node.collapsed);
    if(old&&alpha===1&&badge===Number(node.collapsed)&&old.x===node.x&&old.y===node.y&&old.width===node.width&&old.height===node.height)continue;
    moving.push({index,node,a:old??ancestorFrame(node,dest,previous),b:node,alpha,badge,count:old?.descendantCount??node.childCount});
  }
  let count=to.nodes.length;
  for(const node of from.nodes)if(!dest.has(node.id)){
    // Only fold retiring nodes into their parent when an ancestor was collapsed.
    // Deleted nodes fade out cleanly in place without drifting sideways across the canvas.
    const collapsed=collapsedAncestor(node,previous,dest);
    moving.push({index:count++,node,a:node,b:collapsed?ancestorFrame(node,previous,dest):node,alpha:frameOpacity(node),badge:Number(node.collapsed),count:node.childCount});
  }
  // Matrix decorations can share a key. Match occurrences in document order.
  const previousEdges=new Map<string,LayoutEdge[]>();
  for(const e of from.edges){const key=edgeKey(e),list=previousEdges.get(key)??[];list.push(e);previousEdges.set(key,list);}
  const routes:{index:number;edge:LayoutEdge;a:Point[];b:Point[];alpha:number}[]=[];
  for(const [index,edge] of to.edges.entries()){
    const old=previousEdges.get(edgeKey(edge))?.shift(),b=edge.points;
    if(!b.length)continue;
    const alpha=old?frameOpacity(old):0;
    const a=old?.points.length===b.length?old.points:displacedRoute(edge,dest,previous,false);
    if(alpha===1&&a.every((p,i)=>p.x===b[i].x&&p.y===b[i].y))continue;
    routes.push({index,edge,a,b,alpha});
  }
  count=to.edges.length;
  for(const list of previousEdges.values())for(const edge of list)if(edge.points.length){
    const retiringChild=previous.get(edge.toId);
    const collapsed=retiringChild && !dest.has(edge.toId) && !!collapsedAncestor(retiringChild,previous,dest);
    const targetPoints=collapsed||dest.has(edge.toId) ? displacedRoute(edge,previous,dest,true) : edge.points;
    routes.push({index:count++,edge,a:edge.points,b:targetPoints,alpha:frameOpacity(edge)});
  }
  const annotations=[from,to].some(l=>l.boundaries.length||l.summaries.length||l.relationships.length||l.callouts?.length);
  if(!moving.length&&!routes.length&&!annotations)return null;
  return (progress:number)=>{
    const t=reflowEase(progress),pulse=Math.sin(progress*Math.PI);
    const nodes=moving.length?to.nodes.slice():to.nodes;
    for(const {index,node,a,b,alpha,badge,count} of moving){
      const next:PresentedNode={...node,...box(a,b,t)};
      const old=previous.get(node.id);
      if(old?.imageRect&&node.imageRect)next.imageRect=box(old.imageRect,node.imageRect,t);
      if(old?.textContentRect&&node.textContentRect)next.textContentRect=box(old.textContentRect,node.textContentRect,t);
      if(index>=to.nodes.length)tag(next,"retiring",alpha*(1-t));
      else {
        if(alpha<1)tag(next,"entering",mix(alpha,1,t));
        if(badge!==Number(node.collapsed)&&node.childCount){
          next.collapseFraction=mix(badge,Number(node.collapsed),t);
          next.collapsePulse=pulse;
          next.descendantCount??=count;
        }
      }
      nodes[index]=next;
    }
    const edges=routes.length?to.edges.slice():to.edges;
    for(const {index,edge,a,b,alpha} of routes){
      const next={...edge,points:b.map((p,i)=>point(a[i],p,t))};
      if(index>=to.edges.length)tag(next,"retiring",alpha*(1-t));
      else if(alpha<1)tag(next,"entering",mix(alpha,1,t));
      edges[index]=next;
    }
    return annotations?presentAnnotations(from,to,nodes,edges,t):{...to,nodes,edges};
  };
}

function presentAnnotations(from:SheetLayout,to:SheetLayout,nodes:LayoutNode[],edges:LayoutEdge[],t:number):SheetLayout{
  const zero=(r:Box)=>({...center(r),width:0,height:0});
  const oldBounds=new Map(from.boundaries.map(b=>[b.id,b])),oldSummary=new Map(from.summaries.map(s=>[s.id,s])),oldRelations=new Map(from.relationships.map(r=>[r.id,r]));
  const boundaries=to.boundaries.map(b=>{const old=oldBounds.get(b.id);oldBounds.delete(b.id);const next={...b,...box(old??zero(b),b,t)};return old?next:tag(next,"entering",t);});
  for(const b of oldBounds.values())boundaries.push(tag({...b,...box(b,zero(b),t)},"retiring",frameOpacity(b)*(1-t)));
  const summaries=to.summaries.map(s=>{
    const old=oldSummary.get(s.id);oldSummary.delete(s.id);
    const m=(s.braceY1+s.braceY2)/2;
    const next={...s,braceX:mix(old?.braceX??s.braceX,s.braceX,t),braceY1:mix(old?.braceY1??m,s.braceY1,t),braceY2:mix(old?.braceY2??m,s.braceY2,t),
      labelX:mix(old?.labelX??s.braceX,s.labelX,t),labelY:mix(old?.labelY??m,s.labelY,t)};return old?next:tag(next,"entering",t);
  });
  for(const s of oldSummary.values()){const m=(s.braceY1+s.braceY2)/2;summaries.push(tag({...s,braceY1:mix(s.braceY1,m,t),braceY2:mix(s.braceY2,m,t),labelX:mix(s.labelX,s.braceX,t),labelY:mix(s.labelY,m,t)},"retiring",frameOpacity(s)*(1-t)));}
  const relationships=to.relationships.map(r=>{
    const old=oldRelations.get(r.id);oldRelations.delete(r.id);
    const next={...r,p0:point(old?.p0??r.p0,r.p0,t),c1:point(old?.c1??r.p0,r.c1,t),c2:point(old?.c2??r.p0,r.c2,t),p3:point(old?.p3??r.p0,r.p3,t),lineWidth:mix(old?.lineWidth??0,r.lineWidth,t)};return old?next:tag(next,"entering",t);
  });
  for(const r of oldRelations.values())relationships.push(tag({...r,c1:point(r.c1,r.p0,t),c2:point(r.c2,r.p0,t),p3:point(r.p3,r.p0,t),lineWidth:r.lineWidth*(1-t)},"retiring",frameOpacity(r)*(1-t)));
  const oldCallouts=new Map((from.callouts??[]).map(item=>[item.topicId,item]));
  const owners=new Map(nodes.map(node=>[node.id,node]));
  const callouts=(to.callouts??[]).flatMap(item=>{
    const owner=owners.get(item.topicId);if(!owner)return [];
    const previous=oldCallouts.get(item.topicId);
    const body=previous?box(previous.body,item.body,t):item.body;
    return [inheritFrameTransition(owner,{...projectCalloutGeometry(item,owner,body)})];
  });
  return {...to,nodes,edges,boundaries,summaries,relationships,callouts};
}

export class GraphSurfaceMotion {
  readonly feedback=new GraphSurfaceTransient();
  private manualTime:number|null=null;
  private layoutTween:{sample:(progress:number)=>SheetLayout;start:number}|null=null;
  private cameraTween:{from:Camera;start:number;duration:number}|null=null;
  private targetLayout:SheetLayout|null=null;
  private targetCamera:Camera={x:0,y:0,scale:1};
  layout:SheetLayout|null=null;
  camera:Camera=this.targetCamera;
  get manual(){return this.manualTime!==null;}
  get running(){return !!(this.layoutTween||this.cameraTween)||this.feedback.running;}
  get realtime(){return this.running&&!this.manual;}
  now(){return this.manualTime??performance.now()/1000;}
  begin(){
    if(this.manual||matchMedia("(prefers-reduced-motion: reduce)").matches)throw new Error("Manual motion requires a fresh canvas with motion enabled");
    this.settle();this.manualTime=0;
  }
  end(){this.settle();this.manualTime=null;}
  private settle(){this.feedback.settle();this.layoutTween=null;this.cameraTween=null;this.layout=this.targetLayout;this.camera=this.targetCamera;}
  advance(time:number){
    if(this.manualTime===null||!Number.isFinite(time)||time<this.manualTime||time>60)throw new Error("Manual sample time must be nondecreasing and between 0 and 60 seconds");
    this.manualTime=time;this.evaluate();
  }
  targets(layout:SheetLayout|null,camera:Camera,cameraDuration:number){
    const now=this.now(),reduce=matchMedia("(prefers-reduced-motion: reduce)").matches;
    if(layout===this.targetLayout&&camera===this.targetCamera){this.evaluate();return;}
    this.evaluate();
    const changedSheet=layout?.sheetId!==this.targetLayout?.sheetId;
    if(layout!==this.targetLayout){
      const sample=!reduce&&!changedSheet&&layout&&this.layout?prepareLayout(this.layout,layout):null;
      this.layoutTween=sample?{sample,start:now}:null;
      this.targetLayout=layout;
    }
    if(camera!==this.targetCamera){
      this.cameraTween=!reduce&&!changedSheet&&cameraDuration>0?{from:this.camera,start:now,duration:cameraDuration}:null;
      this.targetCamera=camera;
    }
    this.evaluate();
  }
  private evaluate(){
    const now=this.now(),l=this.layoutTween,c=this.cameraTween;this.feedback.sample(now);
    if(l&&now-l.start>=.30-1e-8)this.layoutTween=null;
    if(c&&now-c.start>=c.duration-1e-8)this.cameraTween=null;
    this.layout=this.layoutTween&&l?l.sample((now-l.start)/.30):this.targetLayout;
    this.camera=this.cameraTween&&c?cameraAt(c.from,this.targetCamera,cameraEase((now-c.start)/c.duration)):this.targetCamera;
  }
  decorations(){
    const layout=this.layout,c=this.camera;if(!layout)return [];
    const pos=(p:Point)=>[c.x+p.x*c.scale,c.y+p.y*c.scale];
    const metadata=(item:object)=>({phase:frameTransition(item)?.phase??"active",opacity:frameOpacity(item)});
    return [
      ...layout.edges.map(e=>({owner:e.fromId,kind:e.kind,points:e.points.map(pos),...metadata(e)})),
      ...layout.boundaries.map(b=>({owner:b.id,kind:"boundary",rect:[...pos(b),b.width*c.scale,b.height*c.scale],...metadata(b)})),
      ...layout.summaries.map(s=>({owner:s.id,kind:"summary",points:[pos({x:s.braceX,y:s.braceY1}),pos({x:s.braceX,y:s.braceY2}),pos({x:s.labelX,y:s.labelY})],...metadata(s)})),
      ...layout.relationships.map(r=>({owner:r.id,kind:"relationship",points:[r.p0,r.c1,r.c2,r.p3].map(pos),...metadata(r)})),
      ...(layout.callouts??[]).map(item=>({owner:item.topicId,kind:"callout",rect:[...pos(item.body),item.body.width*c.scale,item.body.height*c.scale],points:item.tail.map(pos),...metadata(item)}))
    ];
  }
  telemetry():Record<string,number>{
    const values:Record<string,number>={};
    const stats=(items:object[],unit:string)=>{
      for(const phase of ["entering","retiring"] as const){
        let count=0,min=1,max=0;
        for(const item of items){const transition=frameTransition(item);if(transition?.phase!==phase)continue;
          count++;min=Math.min(min,transition.alpha);max=Math.max(max,transition.alpha);}
        const field=phase+unit;
        values[field+"Count"]=count;values[field+"MinimumOpacity"]=count?min:phase==="entering"?1:0;values[field+"MaximumOpacity"]=max;
      }
    };
    const scene=this.layout;stats(scene?.nodes??[],"Node");stats(scene?.edges??[],"Edge");
    stats(scene?[...scene.boundaries,...scene.summaries,...scene.relationships,...(scene.callouts??[])]:[],"Decoration");
    const visibleEdges=new Set<string>(),retiringEdges=new Set<string>();
    let finiteRetiring=true;
    for(const e of scene?.edges??[]){
      if(frameTransition(e)?.phase==="retiring"){
        retiringEdges.add(edgeKey(e));finiteRetiring&&=e.points.every(p=>Number.isFinite(p.x)&&Number.isFinite(p.y));
      }else visibleEdges.add(edgeKey(e));
    }
    return {...values,...this.feedback.telemetry(),activeRetiringEdgeOverlap:[...retiringEdges].filter(id=>visibleEdges.has(id)).length,
      retiringEdgeBoundsFinite:Number(finiteRetiring),collapsedBadgeCount:scene?.nodes.filter(n=>n.collapsed&&n.childCount>0).length??0,cameraAnimating:Number(!!this.cameraTween),layoutAnimating:Number(!!this.layoutTween),displayLinkRunning:Number(this.realtime),
      presentationScale:this.camera.scale,targetScale:this.targetCamera.scale,cameraDuration:this.cameraTween?.duration??0,layoutDuration:this.layoutTween ? .30 : 0,
      manualSampling:Number(this.manual),sampleTime:this.now(),cameraTranslationX:this.camera.x,cameraTranslationY:this.camera.y,
      reduceMotion:Number(matchMedia("(prefers-reduced-motion: reduce)").matches)};
  }
}
