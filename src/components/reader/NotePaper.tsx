import "./NotePaper.css";
import { useLayoutEffect, useRef, useState } from "react";
import type { PointerEvent, ReactNode } from "react";
import { Eraser, Pencil, Type } from "lucide-react";
import { HIGHLIGHT_PALETTE, type CodablePoint, type PdfExtendedNote } from "../../types/aexus";
import { useText } from "../../store/i18n";
import { NoteResource } from "./NoteResource";
import { ReaderArticle } from "./ReaderArticle";

export type PaperNote=PdfExtendedNote;
type PaperStroke=NonNullable<PaperNote["strokes"]>[number];
type Tool="text"|"pen"|"eraser";
type Update=(edit:(previous:PaperNote)=>PaperNote)=>void;
type Gesture={id:number;tool:Tool;viewScale:number;inkScale:number;stroke:PaperStroke;removed:Set<string>};

function segmentDistance(p:CodablePoint,a:CodablePoint,b:CodablePoint) {
  const dx=b.x-a.x,dy=b.y-a.y,len=dx*dx+dy*dy;
  const t=len?Math.max(0,Math.min(1,((p.x-a.x)*dx+(p.y-a.y)*dy)/len)):0;
  return Math.hypot(p.x-a.x-dx*t,p.y-a.y-dy*t);
}
function near(a:CodablePoint,b:CodablePoint,c:CodablePoint,d:CodablePoint,radius:number) {
  const cross=(p:CodablePoint,q:CodablePoint,r:CodablePoint)=>(q.x-p.x)*(r.y-p.y)-(q.y-p.y)*(r.x-p.x);
  if(cross(a,b,c)*cross(a,b,d)<0 && cross(c,d,a)*cross(c,d,b)<0)return true;
  return Math.min(segmentDistance(a,c,d),segmentDistance(b,c,d),segmentDistance(c,a,b),segmentDistance(d,a,b))<=radius;
}
function Ink({stroke}:{stroke:PaperStroke}){
  const color=(HIGHLIGHT_PALETTE[stroke.colorIndex]??HIGHLIGHT_PALETTE[0]).cardHeader;
  const first=stroke.points[0];if(!first)return null;
  return stroke.points.length===1?<circle cx={first.x} cy={first.y} r={stroke.width/2} fill={color}/>:
    <polyline points={stroke.points.map(p=>p.x+","+p.y).join(" ")} fill="none" stroke={color} strokeWidth={stroke.width} strokeLinecap="round" strokeLinejoin="round"/>;
}

export function NotePaper({note,widthPt,update,onOpen,disabled=false}:{note:PaperNote;widthPt?:number;update?:Update;onOpen?:()=>void;disabled?:boolean}){
  const t=useText(),box=useRef<HTMLDivElement>(null),canvas=useRef<HTMLDivElement>(null);
  const gesture=useRef<Gesture|null>(null);
  const [size,setSize]=useState({width:0,height:0}),[tool,setTool]=useState<Tool>("text");
  const [color,setColor]=useState(2),[penWidth,setPenWidth]=useState(2.5);
  const [preview,setPreview]=useState<PaperStroke|null>(null),[hidden,setHidden]=useState<Set<string>>(new Set());
  const strokes=note.strokes??[],paperWidth=Math.max(1,widthPt??size.width);
  const viewScale=size.width>0?size.width/paperWidth:1;
  let right=0,bottom=0;
  for(const stroke of strokes)for(const p of stroke.points){right=Math.max(right,p.x+stroke.width/2);bottom=Math.max(bottom,p.y+stroke.width/2);}
  const inkScale=right>0?Math.min(1,paperWidth/right):1;
  const editing=Boolean(update),collapsed=!editing&&note.displayMode==="collapsed";
  const minimum=collapsed?26:Math.max(note.minimumHeight??96,Math.ceil(bottom*inkScale+9),36);
  useLayoutEffect(()=>{
    const host=box.current,paper=canvas.current;if(!host||!paper)return;
    const measure=()=>{const width=host.clientWidth,height=paper.offsetHeight;
      setSize(s=>s.width===width&&s.height===height?s:{width,height});};
    measure();const observer=new ResizeObserver(measure);observer.observe(host);observer.observe(paper);
    return()=>observer.disconnect();
  },[]);
  function point(e:PointerEvent<SVGSVGElement>,g:Gesture){
    const bounds=e.currentTarget.getBoundingClientRect();
    return {x:Math.max(0,(e.clientX-bounds.left)/(g.viewScale*g.inkScale)),y:Math.max(0,(e.clientY-bounds.top)/(g.viewScale*g.inkScale))};
  }
  function sample(g:Gesture,p:CodablePoint) {
    const previous=g.stroke.points.at(-1)??p;
    if(g.tool==="pen"){
      if(!g.stroke.points.length||p.x!==previous.x||p.y!==previous.y)g.stroke.points.push(p);
      setPreview({...g.stroke,points:[...g.stroke.points]});
    }
    if(g.tool==="eraser"){
      for(const s of strokes){
        if(g.removed.has(s.id))continue;
        const radius=Math.max(4,7/(g.inkScale*g.viewScale))+s.width/2;
        if(s.points.some((b,i)=>near(previous,p,s.points[i?i-1:0],b,radius)))g.removed.add(s.id);
      }
      g.stroke.points=[p];setHidden(new Set(g.removed));
    }
  }
  function start(e:PointerEvent<SVGSVGElement>){
    if(!editing||disabled||!e.isPrimary||e.button!==0||tool==="text")return;
    e.preventDefault();e.currentTarget.setPointerCapture(e.pointerId);
    const g:Gesture={id:e.pointerId,tool,viewScale,inkScale,stroke:{id:crypto.randomUUID(),points:[],width:penWidth,colorIndex:color},removed:new Set()};
    gesture.current=g;sample(g,point(e,g));
  }
  function cancel(){gesture.current=null;setPreview(null);setHidden(new Set());}
  function finish(e:PointerEvent<SVGSVGElement>){
    const g=gesture.current;if(!g||g.id!==e.pointerId)return;
    const p=point(e,g);sample(g,p);
    if(g.tool==="pen")update?.(n=>({...n,strokes:[...(n.strokes??[]),g.stroke]}));
    if(g.tool==="eraser"&&g.removed.size)update?.(n=>({...n,strokes:(n.strokes??[]).filter(s=>!g.removed.has(s.id))}));
    cancel();
  }
  const toolButton=(value:Tool,label:string,icon:ReactNode)=><button type="button" title={label} aria-label={label} aria-pressed={tool===value}
    disabled={disabled} onClick={()=>setTool(value)}>{icon}</button>;
  return <div className="ar-note-paper-unit">
    {editing && <div className="ar-note-tools">
      {toolButton("text",t("文字","Text"),<Type size={14}/>)}{toolButton("pen",t("钢笔","Pen"),<Pencil size={14}/>)}{toolButton("eraser",t("橡皮","Eraser"),<Eraser size={14}/>)}
      {tool==="pen" && <><input aria-label={t("笔宽","Pen width")} type="number" min=".5" max="20" step=".5" value={penWidth} disabled={disabled}
        onChange={e=>setPenWidth(Math.max(.5,Math.min(20,Number(e.target.value)||2.5)))}/>
        <select aria-label={t("墨水颜色","Ink color")} value={color} disabled={disabled} onChange={e=>setColor(Number(e.target.value))}>
          {HIGHLIGHT_PALETTE.map(sw=><option key={sw.index} value={sw.index}>{t(sw.name,"Color "+(sw.index+1))}</option>)}</select></>}
      <select aria-label={t("笔记位置","Note placement")} disabled={disabled} value={note.displayMode}
        onChange={e=>{const value=e.target.value as PaperNote["displayMode"];update?.(n=>({...n,displayMode:value}));}}>
        <option value="embedded">{t("嵌入","Embedded")}</option><option value="margin">{t("页边","Margin")}</option><option value="collapsed">{t("折叠","Collapsed")}</option>
      </select>
    </div>}
    <div ref={box} className="ar-note-paper-space" style={{height:(size.height||minimum)*viewScale}} role={onOpen?"button":undefined}
      tabIndex={onOpen?0:undefined} onClick={onOpen} onKeyDown={e=>{if(onOpen && (e.key==="Enter"||e.key===" ")){e.preventDefault();onOpen();}}}>
      <div ref={canvas} className="ar-note-paper" data-collapsed={collapsed} style={{width:paperWidth,minHeight:minimum,transform:"scale("+viewScale+")"}}>
        <small>{t("扩展笔记","Extended note")} · {note.pageIndex+1}</small>
        {!collapsed && <div className="ar-note-blocks">{note.blocks.map(b=>{
          if(b.kind==="image"||b.kind==="drawing")return <div key={b.id}><NoteResource block={b}/>{b.imagePath&&b.content&&<p>{b.content}</p>}</div>;
          if(editing && tool==="text")return <textarea key={b.id} value={b.content} disabled={disabled} aria-label={t("笔记正文","Note text")}
            rows={Math.max(2,Math.min(18,b.content.split("\n").length))}
            onKeyDown={e=>{if((e.metaKey||e.ctrlKey)&&!e.altKey&&!e.shiftKey&&e.key.toLowerCase()==="a"){e.stopPropagation();e.currentTarget.select();e.preventDefault();}}}
            onChange={e=>{const content=e.target.value;update?.(n=>({...n,blocks:n.blocks.map(x=>x.id===b.id?{...x,content}:x)}));}}/>;
          if(b.kind==="markdown"||b.kind==="latex")return <ReaderArticle key={b.id} source={b.kind==="latex"?"$$"+b.content+"$$":b.content} markdown fontSize={13} lineHeight={1.4}
            index={0} onNavigate={()=>{}}/>;
          return <p key={b.id}>{b.content}</p>;
        })}</div>}
        {!collapsed && <svg className="ar-note-paper-ink" style={{pointerEvents:editing && tool!=="text"?"auto":"none"}} onPointerDown={start} onPointerMove={e=>{
          const g=gesture.current;if(g&&g.id===e.pointerId)sample(g,point(e,g));
        }} onPointerUp={finish} onPointerCancel={cancel} onLostPointerCapture={cancel} aria-label={t("纸面笔迹","Paper strokes")}>
          <g transform={"scale("+inkScale+")"}>{strokes.filter(s=>!hidden.has(s.id)).map(s=><Ink key={s.id} stroke={s}/>)}
            {preview&&<Ink stroke={preview}/>}</g>
        </svg>}
      </div>
    </div>
    {editing && <div className="ar-note-paper-size">
      <button type="button" disabled={disabled} onClick={()=>update?.(n=>({...n,blocks:[...n.blocks,{id:crypto.randomUUID(),kind:"plainText",content:"",drawingStrokes:[],createdAt:Date.now()}]}))}>{t("添加文字","Add text")}</button>
      <label>{t("纸张高度","Paper height")} <input type="number" min="0" step="8" value={Math.round(note.minimumHeight??96)} disabled={disabled}
        onChange={e=>{const h=e.currentTarget.valueAsNumber;if(Number.isFinite(h)&&h>=0)update?.(n=>({...n,minimumHeight:h}));}}/></label>
    </div>}
  </div>;
}

export function NoteMargin({notes,widthPt,source,onOpen}:{notes:PaperNote[];widthPt:number;source:{readonly current:HTMLDivElement|null};onOpen:(note:PaperNote)=>void}){
  const margin=useRef<HTMLDivElement>(null);
  const [layout,setLayout]=useState<{height:number;tops:number[]}>({height:0,tops:[]});
  useLayoutEffect(()=>{
    const column=margin.current,body=source.current;if(!column||!body)return;
    const children=Array.from(column.children) as HTMLElement[];
    const measure=()=>{
      const origin=body.getBoundingClientRect().top;
      const heights=children.map(c=>c.getBoundingClientRect().height);
      const anchors=new Map(Array.from(body.querySelectorAll<HTMLElement>("[data-margin-anchor]")).map(e=>[e.dataset.marginAnchor,e.getBoundingClientRect().top-origin]));
      const scale=column.clientWidth/Math.max(1,widthPt),gap=6*scale;
      let remaining=heights.reduce((total,h)=>total+h+gap,-gap),next=0;
      const height=Math.max(body.offsetHeight,remaining),tops=notes.map((n,i)=>{
        const y=Math.max(next,Math.min(anchors.get(n.id)??0,height-remaining));
        next=y+heights[i]+gap;remaining-=heights[i]+gap;return y;
      });
      setLayout(prev=>prev.height===height&&prev.tops.length===tops.length&&tops.every((y,i)=>Math.abs(y-prev.tops[i])<.1)?prev:{height,tops});
    };
    measure();const observer=new ResizeObserver(measure);observer.observe(body);children.forEach(el=>observer.observe(el));
    return()=>observer.disconnect();
  },[source,widthPt,notes]);
  return <div ref={margin} className="ar-margin-paper-column" style={{minHeight:layout.height}}>
    {notes.map((note,i)=><div key={note.id} style={{top:layout.tops[i]??0}}><NotePaper note={note} widthPt={widthPt} onOpen={()=>onOpen(note)}/></div>)}
  </div>;
}
