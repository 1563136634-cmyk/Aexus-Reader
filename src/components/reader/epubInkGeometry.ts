import { useLayoutEffect,useRef,useState,type RefObject } from "react";
import type { CodablePoint,CodableRect,PageAnnotation } from "../../types/aexus";
import { bounds } from "./pageGeometry";
import { sources, type Span, type TextIndex } from "./epubTextAnchor";

type P=CodablePoint;
interface AnchorPoint {utf16Offset:number;dxInLineHeights:number;dyInLineHeights:number}
interface TextGeometry {schemaVersion:number;sectionIndex:number;utf16Length:number;sourceTextDigest:string;points:AnchorPoint[];rectCorners:AnchorPoint[][]}
type Mark=PageAnnotation&{textGeometryAnchor?:TextGeometry|null};
const blockTags=new Set(["P","LI","H1","H2","H3","H4","H5","H6","TR","DIV","BLOCKQUOTE","PRE","FIGCAPTION","BR"]);
function indexText(article:HTMLElement,blocks:boolean){
  const parts:string[]=[],spans:Span[]=[];let length=0,endsLine=true;
  function append(s:string){if(s){parts.push(s);length+=s.length;endsLine=s.endsWith("\n");}}
  function visit(node:Node){
    if(node instanceof Text){const start=length;append(node.data);if(length>start)spans.push({node,start,end:length,from:0});return;}
    if(!(node instanceof HTMLElement))return;
    if(node.dataset.readerMathSource!==undefined){append(node.dataset.readerMathSource);return;}
    if(node.tagName==="IMG"){if(blocks)append("\uFFFC");return;}
    if(blocks&&blockTags.has(node.tagName)&&!endsLine)append("\n");
    node.childNodes.forEach(visit);
  }
  article.childNodes.forEach(visit);return {text:parts.join(""),spans,digest:""};
}
/** The Swift EPUB renderer fingerprints its attributed string, including list markers,
 *  text attachments and the newline after each block. Keep offsets into the original DOM. */
function nativeIndex(article:HTMLElement):TextIndex {
  type Chunk={text:string;node?:Text;from:number};
  const spans:Span[]=[],output:string[]=[],listMarkers:string[]=[],usedList:boolean[]=[];
  let buffer:Chunk[]=[],length=0;
  function emit(c:Chunk){
    if(!c.text)return;
    const start=length;output.push(c.text);length+=c.text.length;
    if(c.node)spans.push({node:c.node,start,end:length,from:c.from});
  }
  function literal(text:string){emit({text,from:0});}
  function flush(pre:boolean){
    if(!pre){while(buffer[0]?.text===" ")buffer.shift();while(buffer.at(-1)?.text===" ")buffer.pop();}
    if(buffer.some(c=>/[^\t\n\f\r ]/.test(c.text))){
      const i=listMarkers.length-1;
      if(i>=0&&!usedList[i]){literal(listMarkers[i]);usedList[i]=true;}
      for(const chunk of buffer)emit(chunk);literal("\n");
    }
    buffer=[];
  }
  const breaks=new Set("H1 H2 H3 H4 H5 H6 P DIV SECTION ARTICLE HEADER FOOTER FIGURE FIGCAPTION DT DD ASIDE NAV MAIN BLOCKQUOTE PRE UL OL LI".split(" "));
  function visit(n:Node,pre=false){
    if(n instanceof Text){if(pre){buffer.push({text:n.data,node:n,from:0});return;}
      for(const match of n.data.matchAll(/[ \t\n\f\r]+|[^ \t\n\f\r]+/g))buffer.push({text:/^[ \t\n\f\r]/.test(match[0])?" ":match[0],node:n,from:match.index??0});
      return;}
    if(!(n instanceof HTMLElement))return;
    const tag=n.tagName;
    if(n.dataset.readerMathSource!==undefined){buffer.push({text:n.dataset.readerMathSource,from:0});return;}
    if(tag==="BR"){buffer.push({text:"\n",from:0});return;}
    if(tag==="IMG"||tag==="HR"){flush(pre);literal(tag==="HR"?"────────────\n":(n.getAttribute("src")||n.getAttribute("data-aexus-epub-asset"))?"\uFFFC\n":"[插图："+(n.getAttribute("alt")??"")+"]\n");return;}
    if(tag==="TABLE"&&n instanceof HTMLTableElement){
      flush(pre);const rows=Array.from(n.rows),columns=rows.reduce((m,r)=>Math.max(m,r.cells.length),0);
      for(const row of rows)for(let c=0;c<columns;c++){const cell=row.cells[c];if(cell){cell.childNodes.forEach(node=>visit(node));if(buffer.some(p=>p.text.trim()))flush(false);else{buffer=[];literal("\n");}}else literal("\n");}
      literal("\n");return;
    }
    const block=breaks.has(tag);if(block)flush(pre);
    if(tag==="LI"){const list=n.parentElement;
      const ordinal=list instanceof HTMLOListElement?list.start+Array.from(list.children).filter(el=>el.tagName==="LI").indexOf(n):1;
      listMarkers.push(list instanceof HTMLOListElement?(n.getAttribute("value")??ordinal)+". ":"•  ");usedList.push(false);}
    n.childNodes.forEach(child=>visit(child,pre||tag==="PRE"));if(block)flush(pre||tag==="PRE");if(tag==="LI"){listMarkers.pop();usedList.pop();}
  }
  article.childNodes.forEach(n=>visit(n));flush(false);return {text:output.join(""),spans,digest:""};
}

async function fingerprint(index:TextIndex){
  const bytes=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(index.text));
  index.digest=Array.from(new Uint8Array(bytes),v=>v.toString(16).padStart(2,"0")).join("");
  return index;
}
function glyph(span:Span,offset:number){
  if(!span.node.isConnected||!span.node.length)return null;
  let i=Math.min(span.node.length-1,Math.max(span.from,Math.min(span.from+span.end-span.start-1,span.from+offset-span.start)));const code=span.node.data.charCodeAt(i);
  if(i>0&&code>=0xdc00&&code<=0xdfff)i--;
  const cp=span.node.data.codePointAt(i),range=document.createRange();
  range.setStart(span.node,i);range.setEnd(span.node,Math.min(span.node.length,i+(cp&&cp>0xffff?2:1)));
  const r=Array.from(range.getClientRects()).find(r=>r.width>0&&r.height>0);if(!r)return null;
  const style=getComputedStyle(span.node.parentElement!),unit=parseFloat(style.lineHeight)||r.height;
  return {range,offset:span.start+i-span.from,x:r.left,y:r.top-(unit-r.height)/2,unit:Math.max(1,unit)};
}
function nearest(index:TextIndex,client:P){
  const doc=document as Document&{caretPositionFromPoint?:(x:number,y:number)=>{offsetNode:Node;offset:number}|null;caretRangeFromPoint?:(x:number,y:number)=>Range|null};
  const caret=doc.caretPositionFromPoint?.(client.x,client.y),range=caret?null:doc.caretRangeFromPoint?.(client.x,client.y),node=caret?.offsetNode??range?.startContainer;
  const raw=caret?.offset??range?.startOffset??0,spot=index.spans.find(s=>s.node===node&&s.from<=raw&&raw<s.from+s.end-s.start);
  if(spot){const result=glyph(spot,spot.start+raw-spot.from);if(result)return result;}
  // Pointer in outer whitespace. Choose a real rendered line, then one glyph on that line.
  let winner:Span|null=null,distance=Infinity;const probe=document.createRange();
  for(const item of index.spans){
    if(!item.node.data.slice(item.from,item.from+item.end-item.start).trim())continue;probe.setStart(item.node,item.from);probe.setEnd(item.node,item.from+item.end-item.start);
    for(const r of Array.from(probe.getClientRects())){if(!r.width||!r.height)continue;
      const dx=Math.max(0,r.left-client.x,client.x-r.right),dy=Math.max(0,r.top-client.y,client.y-r.bottom),d=dx*dx+dy*dy;
      if(d<distance){winner=item;distance=d;}}
  }
  if(!winner)return null;
  let low=winner.from,high=winner.from+winner.end-winner.start;
  function fragmentDistance(text:Text,from:number,to:number){probe.setStart(text,from);probe.setEnd(text,to);let nearest=Infinity;
    for(const r of Array.from(probe.getClientRects())){if(!r.height||!r.width)continue;const dx=Math.max(0,r.left-client.x,client.x-r.right),dy=Math.max(0,r.top-client.y,client.y-r.bottom);nearest=Math.min(nearest,dx*dx+dy*dy);}return nearest;}
  while(high-low>6){const middle=Math.floor((low+high)/2);if(fragmentDistance(winner.node,low,middle)<=fragmentDistance(winner.node,middle,high))high=middle;else low=middle;}
  let best:ReturnType<typeof glyph>=null;distance=Infinity;
  for(let i=low;i<high;i++){const g=glyph(winner,winner.start+i-winner.from);if(!g)continue;const d=(g.x-client.x)**2+(g.y+g.unit/2-client.y)**2;if(d<distance){distance=d;best=g;}}
  return best;
}
function corners(r:CodableRect){return [{x:r.x,y:r.y},{x:r.x+r.width,y:r.y},{x:r.x+r.width,y:r.y+r.height},{x:r.x,y:r.y+r.height}];}
function surfaceRect(paper:HTMLElement|null){if(!paper)return null;const b=paper.getBoundingClientRect();return b.width&&b.height?b:null;}

export function epubOffset(article:HTMLElement,marker:Range|undefined,point:P) {
  const source=sources.get(article);
  if(!source)return;
  if(!marker)return nearest(source,point)?.offset;
  const span=source.spans.find(s=>s.node===marker.startContainer&&s.from<=marker.startOffset&&marker.startOffset<s.from+s.end-s.start);
  return span?span.start+marker.startOffset-span.from:undefined;
}
export function epubGlyph(article:HTMLElement,offset:number){
  const span=sources.get(article)?.spans.find(s=>s.end>offset);
  return span&&glyph(span,Math.max(span.start,offset));
}

export function useEpubInkGeometry(ref:RefObject<HTMLDivElement|null>,enabled:boolean,section:number,generation:number){
  const indexes=useRef<TextIndex[]>([]),[revision,setRevision]=useState(0);
  useLayoutEffect(()=>{
    const paper=ref.current,article=paper?.querySelector<HTMLElement>(".ar-reader-article");
    if(!enabled||!paper||!article){indexes.current=[];return;}
    let alive=true,epoch=0;
    const invalidate=()=>{if(alive)setRevision(v=>v+1);};
    async function index(){
      if(!article)return;const job=++epoch;indexes.current=[];
      const native=nativeIndex(article),plain=indexText(article,true),inline=indexText(article,false),unique=new Map<string,TextIndex>();
      sources.set(article,native);
      if(native.spans.length)unique.set(native.text,native);
      // Rich text serializers may terminate paragraphs with a newline. Only an exact source
      // digest and UTF-16 length may be used to display a persisted mark.
      for(const variant of [plain,inline]){
        for(const text of [variant.text,variant.text+"\n"]){if(!unique.has(text))unique.set(text,{...variant,text});}
      }
      const list=await Promise.all([...unique.values()].map(fingerprint));if(alive&&job===epoch){indexes.current=list;invalidate();}
    }
    void index().catch(()=>{if(alive)indexes.current=[];});
    const changes=new MutationObserver(records=>{if(records.some(r=>r.type!=="attributes"))void index().catch(()=>{if(alive)indexes.current=[];});else invalidate();});
    changes.observe(article,{subtree:true,childList:true,characterData:true,attributes:true,attributeFilter:["style","class"]});
    const resize=new ResizeObserver(invalidate);resize.observe(article);resize.observe(paper);
    article.addEventListener("load",invalidate,true);void document.fonts.ready.then(invalidate);
    return()=>{alive=false;indexes.current=[];resize.disconnect();changes.disconnect();article.removeEventListener("load",invalidate,true);};
  },[ref,enabled,section,generation]);
  function capture(mark:PageAnnotation):Mark{
    if(!enabled)return mark;
    const source=indexes.current[0],box=surfaceRect(ref.current);
    if(!source?.spans.length||!box)throw new Error("EPUB text geometry is not ready");
    const point=mark.points[0]??{x:mark.rect.x,y:mark.rect.y};
    const client=(p:P)=>({x:box.left+p.x*box.width,y:box.top+p.y*box.height});
    const base=nearest(source,client(point));if(!base)throw new Error("EPUB selection has no rendered text anchor");
    const anchor=(p:P)=>{const v=client(p);return {utf16Offset:base.offset,dxInLineHeights:(v.x-base.x)/base.unit,dyInLineHeights:(v.y-base.y)/base.unit};};
    return {...mark,textGeometryAnchor:{schemaVersion:1,sectionIndex:section,utf16Length:source.text.length,sourceTextDigest:source.digest,points:mark.points.map(anchor),rectCorners:[corners(mark.rect).map(anchor)]}};
  }
  function project(mark:Mark):PageAnnotation|null{
    const a=mark.textGeometryAnchor;if(!enabled||!a)return mark;
    const source=indexes.current.find(v=>v.digest===a.sourceTextDigest&&v.text.length===a.utf16Length),box=surfaceRect(ref.current);
    if(a.schemaVersion!==1||a.sectionIndex!==section||!source||!box||!Array.isArray(a.points)||!Array.isArray(a.rectCorners))return null;
    const cache=new Map<number,ReturnType<typeof glyph>>();
    function unroll(p:AnchorPoint):P|null{
      if(!source||!box||!Number.isSafeInteger(p?.utf16Offset)||!Number.isFinite(p.dxInLineHeights)||!Number.isFinite(p.dyInLineHeights))return null;
      if(!cache.has(p.utf16Offset)){const span=source.spans.find(s=>p.utf16Offset>=s.start&&p.utf16Offset<s.end);cache.set(p.utf16Offset,span?glyph(span,p.utf16Offset):null);}
      const g=cache.get(p.utf16Offset);return g?{x:(g.x+p.dxInLineHeights*g.unit-box.left)/box.width,y:(g.y+p.dyInLineHeights*g.unit-box.top)/box.height}:null;
    }
    const points=a.points.map(unroll),rects=a.rectCorners.flat().map(unroll);
    if(points.some(p=>!p)||rects.some(p=>!p)||!points.length&&!rects.length)return null;
    return {...mark,rect:bounds((rects.length?rects:points) as P[]),points:points as P[]};
  }
  return {capture,project,revision};
}
