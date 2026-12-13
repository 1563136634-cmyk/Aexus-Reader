import { ReaderImmersiveLocator } from "./ReaderImmersiveLocator";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { RefObject } from "react";
import { Bookmark, ChevronLeft, ChevronRight } from "lucide-react";
import type { AexusDocument, ParsedEpub, TocItem } from "../../types/aexus";
import { useText } from "../../store/i18n";
import { epubViewport } from "./epubPagination";
import { ReaderThumbnailImage } from "./ReaderThumbnailImage";
import type { ReaderDisplay, useReaderLiveControls } from "./readerLiveControls";
import type { ReaderTocState } from "./readerToc";

function jumpTarget(input:string,total:number){
  const raw=input.trim().replace(/％/g,"%");
  if(raw.endsWith("%")){
    const s=raw.slice(0,-1).trim(),n=Number(s);
    return s && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(s) && Number.isFinite(n)&&n>=0&&n<=100?{command:"seek" as const,value:String(n/100)}:null;
  }
  if(!/^[+-]?\d+$/.test(raw))return null;
  const value=Number(raw);
  return Number.isSafeInteger(value)?{command:"page" as const,value:String(Math.min(total,Math.max(1,value))-1)}:null;
}
function tocList(toc:TocItem[]){
  const flat:TocItem[]=[],stack=[...toc].reverse(),seen=new Set<string>();
  while(stack.length && flat.length<300){const item=stack.pop()!;if(seen.has(item.id))continue;seen.add(item.id);flat.push(item);stack.push(...(item.children??[]).slice().reverse());}
  return flat;
}
const clamp=(v:number)=>Math.max(0,Math.min(1,v));
export function ReaderProgressRail({doc,epub,toc:contents,page,count,display,continuousSpread=false,immersive=false,port,controls,open,setOpen,onError}:{
  doc:AexusDocument;epub:ParsedEpub|null;toc:ReaderTocState;page:number;count:number;display:ReaderDisplay;continuousSpread?:boolean;immersive?:boolean;port:RefObject<HTMLDivElement|null>;
  controls:ReturnType<typeof useReaderLiveControls>;open:boolean;setOpen:(open:boolean)=>void;onError:(error:unknown)=>void
}){
  const t=useText(),footer=useRef<HTMLElement>(null),track=useRef<HTMLInputElement>(null),dragging=useRef(false);
  const [hover,setHover]=useState<number|null>(null),[scrub,setScrub]=useState<number|null>(null);
  const [input,setInput]=useState(String(page+1)),[scroll,setScroll]=useState({local:0,pages:1,viewportPage:0});
  const previousOpen=useRef(false);
  useEffect(()=>{if(open&&!previousOpen.current)setInput(String(page+1));previousOpen.current=open;},[open,page]);
  const chapters=epub?.chapters;
  const lengths=useMemo(()=>chapters?.map(c=>Math.max(1,c.plainText.length))??[],[chapters]);
  const prefix=useMemo(()=>{const values=[0];for(const n of lengths)values.push(values[values.length-1]+n);return values;},[lengths]);
  const total=prefix.at(-1)||1,book=doc.format==="epub";
  useLayoutEffect(()=>{
    const host=port.current;if(!book||!host)return;
    const active=()=>host.querySelector<HTMLElement>('[data-reader-sheet="'+page+'"]');
    function measure(){
      if(!host)return;const paper=active(),height=paper?.getBoundingClientRect().height??host.scrollHeight;
      if(display!=="continuous"){
        const view=epubViewport(host);setScroll(prev=>prev.local===view.fraction&&prev.pages===view.pages&&prev.viewportPage===view.index?prev:{local:view.fraction,pages:view.pages,viewportPage:view.index});return;
      }
      const localTop=display==="continuous"&&paper?host.getBoundingClientRect().top-paper.getBoundingClientRect().top:host.scrollTop;
      const maximum=Math.max(0,height-host.clientHeight),pages=Math.max(1,Math.ceil(height/Math.max(1,host.clientHeight)));
      const local=maximum?clamp(localTop/maximum):0,viewportPage=Math.min(pages-1,Math.max(0,Math.floor(localTop/Math.max(1,host.clientHeight))));
      setScroll(prev=>prev.local===local&&prev.pages===pages&&prev.viewportPage===viewportPage?prev:{local,pages,viewportPage});
    }
    measure();host.addEventListener("scroll",measure,{passive:true});const ro=new ResizeObserver(measure);ro.observe(host);const sheet=active();if(sheet)ro.observe(sheet);
    const columns=new MutationObserver(measure);if(sheet)columns.observe(sheet,{subtree:true,attributes:true,attributeFilter:["data-epub-leaves"]});
    return()=>{host.removeEventListener("scroll",measure);ro.disconnect();columns.disconnect();};
  },[port,page,book,display,chapters]);
  const fraction=book&&lengths.length?clamp(((prefix[page]??0)+scroll.local*(lengths[page]??1))/total):page/Math.max(1,count-1);
  const preview=scrub??hover,shown=preview??fraction;
  function sectionAt(f:number){
    if(!book||!lengths.length)return Math.round(f*Math.max(0,count-1));
    const index=prefix.findIndex((sum,i)=>i>0 && sum>f*total);return index<0?lengths.length-1:index-1;
  }
  const displayed=preview===null?page:sectionAt(shown),spreadStart=Math.floor(displayed/2)*2;
  const pairedPdf=doc.format==="pdf"&&(display==="spread"||continuousSpread);
  const range=preview===null && pairedPdf && spreadStart+1<count?(spreadStart+1)+"-"+(spreadStart+2):String(displayed+1);
  const bookRange=book&&display==="spread"&&preview===null ? String(scroll.viewportPage+1)+(scroll.viewportPage+1<scroll.pages?"-"+(scroll.viewportPage+2):"")+" / "+scroll.pages:null;
  const label=(bookRange??(range+" / "+count))+(book?" · "+Math.round(shown*100)+"%":"");
  const toc=useMemo(()=>tocList(contents.items),[contents.items]);
  const previewTitle=preview===null?null:book?chapters?.[displayed]?.title:
    toc.filter(c=>c.pageIndex<=displayed && c.title.trim()).sort((a,b)=>b.pageIndex-a.pageIndex||b.level-a.level)[0]?.title;
  const sectionPercent=Math.round(100*clamp((shown*total-(prefix[displayed]??0))/(lengths[displayed]??1)));
  const bookmarks=doc.bookmarks.filter(p=>p>=0&&p<count).sort((a,b)=>a-b).slice(0,7);
  const start=Math.min(Math.max(0,page-2),Math.max(0,count-5)),nearby=Array.from({length:Math.min(5,count)},(_,i)=>start+i);
  const target=jumpTarget(input,count);
  const dismiss=()=>{
    const trigger=footer.current?.querySelector<HTMLButtonElement>(".ar-page-counter"),viewport=port.current;
    setOpen(false);window.setTimeout(()=>{(trigger?.isConnected?trigger:viewport)?.focus({preventScroll:true});},0);
  };
  const send=(command:"history"|"page"|"seek",value:string,close=false)=>{
    if(close)dismiss();
    void controls.run(command,value).catch(onError);
  };
  const commit=(f:number)=>{setScrub(null);if(Math.abs(f-fraction)>.00001)send("seek",String(clamp(f)));};
  const hoverPosition=()=>{
    const rail=footer.current?.getBoundingClientRect(),bar=track.current?.getBoundingClientRect();
    if(!rail||!bar)return undefined;
    return Math.max(Math.min(88,rail.width/2),Math.min(rail.width-88,bar.left-rail.left+clamp(shown)*bar.width));
  };
  if(immersive)return <ReaderImmersiveLocator fraction={fraction} step={book ? .01 : 1/Math.max(1,count-1)} enabled={count>1||book&&scroll.pages>1} label={label}
    previewLabel={value=>(sectionAt(value)+1)+" / "+count+(book?" · "+Math.round(value*100)+"%":"")} onCommit={commit}/>;
  return <footer ref={footer} className="ar-reader-footer">
    <button type="button" className="ar-page-counter ar-menu-trigger" aria-expanded={open} aria-label={t("页码或百分比跳转","Go to page or percentage")}
      title={t("页码与阅读进度 · 跳转","Page and reading progress · Go to page")+" (Ctrl/⌘ G)"} onClick={()=>setOpen(!open)}>{label}</button>
    <div className="ar-page-track">
      <button type="button" disabled={!controls.canGoBack} aria-label={t("返回上一阅读位置","Return to previous reading location")} title={t("上一视图","Previous view")+" (Ctrl/⌘ [)"} onClick={()=>send("history","back")}><ChevronLeft size={15}/></button>
      <input ref={track} type="range" min="0" max="1" step={book ? .01 : 1/Math.max(1,count-1)} value={scrub??fraction} disabled={count<2&&(!book||scroll.pages<2)} aria-label={t("阅读进度","Reading progress")}
        aria-valuetext={label} onPointerDown={e=>{dragging.current=true;e.currentTarget.setPointerCapture(e.pointerId);}}
        onPointerMove={e=>{const b=e.currentTarget.getBoundingClientRect();setHover(clamp((e.clientX-b.left)/Math.max(1,b.width)));}}
        onPointerLeave={()=>setHover(null)} onChange={e=>{const v=e.currentTarget.valueAsNumber;if(dragging.current)setScrub(v);else commit(v);}}
        onPointerUp={e=>{if(dragging.current)commit(e.currentTarget.valueAsNumber);dragging.current=false;}}
        onPointerCancel={()=>{dragging.current=false;setScrub(null);setHover(null);}}
        onLostPointerCapture={()=>{dragging.current=false;setScrub(null);setHover(null);}}/>
      <button type="button" disabled={!controls.canGoForward} aria-label={t("前往下一阅读位置","Go to next reading location")} title={t("下一视图","Next view")+" (Ctrl/⌘ ])"} onClick={()=>send("history","forward")}><ChevronRight size={15}/></button>
    </div>
    {preview!==null&&!open&&<aside className="ar-rail-preview" style={{left:hoverPosition()}} aria-hidden="true">
      <ReaderThumbnailImage doc={doc} page={displayed}/>{previewTitle&&<strong>{previewTitle}</strong>}
      <small>{book?t("第 "+(displayed+1)+" 章 · 章内 "+sectionPercent+"%","Chapter "+(displayed+1)+" · "+sectionPercent+"%"):
        t("第 "+(displayed+1)+" 页 / "+count,"Page "+(displayed+1)+" / "+count)}</small></aside>}
    {open && <form role="dialog" aria-label={t("跳转页码","Go to page")} data-toc-status={contents.status} className="ar-reader-pop ar-jump" onKeyDown={e=>{
      if(e.key==="Escape" && !e.nativeEvent.isComposing && e.nativeEvent.keyCode!==229){e.preventDefault();e.stopPropagation();dismiss();}
    }} onSubmit={e=>{e.preventDefault();if(target)send(target.command,target.value,true);}}>
      <header className="ar-jump-heading"><strong>{book?t("章节与阅读进度","Chapter and reading progress"):t("跳转页码","Go to page")}</strong><small>{page+1} / {count}</small></header>
      <div className="ar-jump-entry"><input autoFocus type="text" aria-label={t("页码、章节或百分比","Page, chapter, or percentage")} placeholder={"1–"+count+t(" 或 50%"," or 50%")} value={input} onFocus={e=>e.target.select()} onChange={e=>setInput(e.target.value)}/>
        <button type="submit" disabled={!target}>{t("跳转","Go")}</button></div>
      <small>{book?t("输入章节编号，或用百分比定位全文。","Enter a chapter number or a percentage of the book."):t("输入实际页码，或用百分比定位文档。","Enter a page number or a percentage of the document.")}</small>
      {book&&chapters?.[page]&&<small>{chapters[page].title} · {scroll.viewportPage+1} / {scroll.pages} · {Math.round(fraction*100)}%</small>}
      <div className="ar-jump-turn"><button type="button" disabled={pairedPdf?spreadStart===0:page===0&&(!book||scroll.local<=0)} onClick={()=>send("page",pairedPdf?String(spreadStart-2):"prev")}><ChevronLeft size={12}/>{t("上一页","Previous page")}</button>
        <button type="button" disabled={pairedPdf?spreadStart+2>=count:page>=count-1&&(!book||scroll.pages<=1||scroll.local>=1)} onClick={()=>send("page",pairedPdf?String(spreadStart+2):"next")}>{t("下一页","Next page")}<ChevronRight size={12}/></button></div>
      <div className="ar-jump-thumbs">{nearby.map(i=><button type="button" key={i} aria-label={t("跳转至","Go to ")+(i+1)} aria-current={i===page?"page":undefined} onClick={()=>send("page",String(i),true)}>
        <ReaderThumbnailImage doc={doc} page={i}/><small>{i+1}</small></button>)}</div>
      {bookmarks.length>0&&<div className="ar-jump-marks"><Bookmark size={13}/>{bookmarks.map(i=><button key={i} type="button" onClick={()=>send("page",String(i),true)}>{i+1}</button>)}</div>}
      {(contents.status==="idle"||contents.status==="loading")&&<small role="status">{t("正在读取目录…","Loading contents…")}</small>}
      {contents.status==="error"&&<div role="alert"><small>{contents.error}</small><button type="button" onClick={contents.retry}>{t("重试目录","Retry contents")}</button></div>}
      {contents.status==="ready"&&!toc.length&&<small>{t("这份文档没有目录","This document has no table of contents")}</small>}
      {contents.status==="ready"&&toc.length>0&&<div className="ar-jump-chapters">{toc.map(c=><button type="button" key={c.id} aria-current={(contents.jumpToHeading?c.id===(contents.headingID??toc[0]?.id):c.pageIndex===page)?"page":undefined}
        style={{paddingInlineStart:Math.max(0,Math.min(c.level,6))*9}} onClick={()=>{if(contents.jumpToHeading){dismiss();contents.jumpToHeading(c);}else send("page",String(c.pageIndex),true);}}><span>{c.title}</span><small>{c.pageIndex+1}</small></button>)}</div>}
    </form>}
  </footer>;
}
