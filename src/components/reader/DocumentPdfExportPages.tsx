import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { api } from "../../api/tauri";
import { useText } from "../../store/i18n";
import type { AexusDocument, TocItem } from "../../types/aexus";
import { ReaderThumbnailImage } from "./ReaderThumbnailImage";
import { useReaderToc } from "./readerToc";
import { merge, parseRanges, rangeText, toggleRange, type Range } from "./DocumentPdfExportRanges";

interface Props {
  doc:AexusDocument;studySetId?:string|null;initial:string;annotated:boolean;
  apply:(expression:string)=>void;dismiss:()=>void;
}
interface Entry {id:string;title:string;depth:number;first:number;last:number;children:boolean}
// ExportPageSelectionView uses 132pt adaptive columns and 112×152pt pages.
const thumbnailLayout={minimumColumn:132,columnGap:16,padding:12,cellHeight:189,rowGap:18};
function outlineRows(items:TocItem[],total:number):Entry[] {
  const rows:Entry[]=[];
  const add=(items:TocItem[],depth:number,path:string)=>{
    if(depth>=64)return;
    items.forEach((item,i)=>{
      if(rows.length>=10000)return;
      const id=path+"/"+i,first=Math.max(1,Math.min(total,item.pageIndex+1));
      rows.push({id,title:item.title,depth,first,last:total,children:!!item.children?.length});
      if(item.children?.length)add(item.children,depth+1,id);
    });
  };
  add(items,0,"");
  // Find the nearest later peer or ancestor with a strictly later destination.
  const boundaries:number[][]=Array.from({length:64},()=>[]);
  for(let i=rows.length-1;i>=0;i--){
    const row=rows[i];
    for(let d=row.depth;d<boundaries.length;d++){
      const stack=boundaries[d];
      while(stack.length && stack[stack.length-1]<=row.first)stack.pop();
      if(d===row.depth && stack.length)row.last=stack[stack.length-1]-1;
      stack.push(row.first);
    }
  }
  return rows;
}
async function markedPages(doc:AexusDocument,study:string|null|undefined,total:number,active:()=>boolean){
  const scopes=study?[study]:["",...(await api.listStudySets(false)).filter(s=>!s.isTrashed).map(s=>s.id)];
  const allowed=new Set(scopes),numbers=new Set<number>();
  const include=(rows:{pageIndex:number}[])=>rows.forEach(row=>{if(row.pageIndex>=0&&row.pageIndex<total)numbers.add(row.pageIndex+1);});
  if(!active())return [];
  const [excerpts,notes]=await Promise.all([api.listExcerpts(study,doc.id),api.listExtendedNotes(study??"",doc.id)]);
  include(excerpts.filter(ex=>allowed.has(ex.studySetID||"")));include(notes);
  for(let i=0;i<scopes.length && active();i+=4){
    const groups=await Promise.all(scopes.slice(i,i+4).map(id=>api.listAnnotations(id,doc.id)));
    for(const group of groups)include(group);
  }
  return merge(Array.from(numbers,(n):Range=>[n,n]));
}

export function DocumentPdfExportPages({doc,studySetId,initial,annotated,apply,dismiss}:Props){
  const t=useText(),total=doc.virtualPDF?.pages.length??doc.pageCount,title=useId();
  const dialog=useRef<HTMLDialogElement>(null),scroll=useRef<HTMLDivElement>(null);
  const [ranges,setRanges]=useState<Range[]>(()=>annotated?[]:initial.trim()?parseRanges(initial,total)??[]:[[1,total]]);
  const [marks,setMarks]=useState<Range[]|null>(null),[markError,setMarkError]=useState(""),[attempt,setAttempt]=useState(0);
  const [panel,setPanel]=useState<"outline"|"range"|null>(null),[query,setQuery]=useState(""),[draft,setDraft]=useState(""),[badRange,setBadRange]=useState(false);
  const [collapsed,setCollapsed]=useState<Set<string>>(new Set());
  const [viewport,setViewport]=useState({cols:4,top:0,height:440});
  const touched=useRef(false);
  const toc=useReaderToc(doc,0,panel==="outline");
  const rows=useMemo(()=>outlineRows(toc.items,total),[toc.items,total]);
  const selected=ranges.reduce((n,[a,b])=>n+b-a+1,0);
  const rowHeight=thumbnailLayout.cellHeight+thumbnailLayout.rowGap,first=Math.max(0,Math.floor(viewport.top/rowHeight)-1)*viewport.cols;
  const end=Math.min(total,Math.max(first+viewport.cols,(Math.ceil((viewport.top+viewport.height)/rowHeight)+1)*viewport.cols));
  useLayoutEffect(()=>{
    const el=dialog.current,previous=document.activeElement;
    if(!el)return;
    if(!el.open)el.showModal();
    const port=scroll.current;
    const measure=()=>{if(port)setViewport({cols:Math.max(1,Math.floor((port.clientWidth-thumbnailLayout.padding*2+thumbnailLayout.columnGap)/(thumbnailLayout.minimumColumn+thumbnailLayout.columnGap))),top:port.scrollTop,height:port.clientHeight});};
    measure();
    const observer=new ResizeObserver(measure);if(port){observer.observe(port);port.addEventListener("scroll",measure,{passive:true});}
    return()=>{observer.disconnect();port?.removeEventListener("scroll",measure);el.close();if(previous instanceof HTMLElement&&previous.isConnected)previous.focus();};
  },[]);
  useEffect(()=>{
    let live=true;setMarkError("");setMarks(null);
    void markedPages(doc,studySetId,total,()=>live).then(result=>{
      if(!live)return;setMarks(result);if(annotated&&!touched.current)setRanges(result);
    }).catch(e=>{if(live)setMarkError(String(e));});
    return()=>{live=false;};
  },[doc.id,studySetId,total,attempt,annotated]);
  const change=(next:Range[])=>{touched.current=true;setRanges(next);};
  const setRange=()=>{const next=parseRanges(draft,total);setBadRange(!next);if(next){change(next);setPanel(null);}};
  const visibleRows=useMemo(()=>{
    const term=query.trim().toLocaleLowerCase();let hiddenDepth=Infinity;
    return rows.filter(row=>{
      if(term)return row.title.toLocaleLowerCase().includes(term);
      if(row.depth>hiddenDepth)return false;
      hiddenDepth=collapsed.has(row.id)?row.depth:Infinity;return true;
    });
  },[rows,query,collapsed]);
  const close=()=>panel?setPanel(null):dismiss();
  return <dialog className="doc-page-dialog" ref={dialog} aria-labelledby={title}
    onCancel={e=>{e.preventDefault();e.stopPropagation();close();}}>
    <header><button type="button" onClick={dismiss}>{t("取消","Cancel")}</button><div><h3 id={title}>{t("选择导出页面","Select pages to export")}</h3><small>{doc.title}</small></div>
      <button type="button" disabled={!selected} onClick={()=>apply(rangeText(ranges))}>{t("应用","Apply")} ({selected})</button></header>
    <nav aria-label={t("页面选择","Page selection")}>
      <button type="button" aria-expanded={panel==="outline"} onClick={()=>setPanel(panel==="outline"?null:"outline")}>{t("目录","Contents")}</button>
      <button type="button" onClick={()=>change([[1,total]])}>{t("全部页面","All pages")}</button>
      <button type="button" aria-expanded={panel==="range"} onClick={()=>{setDraft(rangeText(ranges));setBadRange(false);setPanel(panel==="range"?null:"range");}}>{t("页码范围","Page range")}</button>
      <button type="button" disabled={!marks?.length} onClick={()=>marks&&change(marks)}>{t("标注","Annotated")}</button>
      <button type="button" disabled={!selected} onClick={()=>change([])}>{t("清空","Clear")}</button>
    </nav>
    {panel==="range" && <div className="doc-page-pop"><label>{t("页码范围","Page range")}<input autoFocus value={draft} placeholder="1, 3, 5-6" aria-invalid={badRange}
      onChange={e=>{setDraft(e.target.value);setBadRange(false);}} onKeyDown={e=>{if(e.key==="Enter"&&!e.nativeEvent.isComposing&&e.keyCode!==229){e.preventDefault();setRange();}}}/></label>
      {badRange&&<p role="alert">{t("请输入有效页码，范围为 1–","Enter valid pages from 1–")}{total}</p>}
      <div><button type="button" onClick={()=>setPanel(null)}>{t("取消","Cancel")}</button><button type="button" onClick={setRange}>{t("选择","Select")}</button></div></div>}
    {panel==="outline" && <div className="doc-page-pop" data-toc-status={toc.status} aria-busy={toc.status==="loading"}><div><strong>{t("目录","Contents")}</strong><button type="button" onClick={()=>setPanel(null)}>{t("完成","Done")}</button></div>
      <input type="search" autoFocus disabled={toc.status!=="ready"} aria-label={t("查找目录","Find contents")} value={query} onChange={e=>setQuery(e.target.value)}/>
      {(toc.status==="idle"||toc.status==="loading")&&<p role="status">{t("正在读取目录…","Loading contents…")}</p>}
      {toc.status==="error"&&<div role="alert"><p>{toc.error}</p><button type="button" onClick={toc.retry}>{t("重试","Retry")}</button></div>}
      <div className="doc-page-outline">{toc.status==="ready"&&visibleRows.map(row=>{
        const all=ranges.some(([s,e])=>row.first>=s&&row.last<=e),some=ranges.some(([s,e])=>s<=row.last&&e>=row.first);
        return <div key={row.id} style={{paddingInlineStart:Math.min(8,row.depth)*10}}>
          <button type="button" aria-pressed={all?true:some?"mixed":false} onClick={()=>change(toggleRange(ranges,row.first,row.last))}>
            <span>{row.title||t("第","Page ")+row.first}</span><small>{row.first}–{row.last}</small></button>
          {row.children&&<button type="button" disabled={!!query.trim()} aria-label={t("展开或收起","Expand or collapse")+" "+row.title} aria-expanded={!collapsed.has(row.id)}
            onClick={()=>{const next=new Set(collapsed);if(next.has(row.id))next.delete(row.id);else next.add(row.id);setCollapsed(next);}}>{collapsed.has(row.id)?<ChevronRight size={14}/>:<ChevronDown size={14}/>}</button>}</div>;
      })}{toc.status==="ready"&&!visibleRows.length&&<p>{query?t("没有匹配的目录项","No matching contents"):t("这份文档没有目录","This document has no table of contents")}</p>}</div></div>}
    <div className="doc-page-scroll" ref={scroll}><div style={{height:Math.max(0,Math.ceil(total/viewport.cols)*rowHeight-thumbnailLayout.rowGap),margin:thumbnailLayout.padding}}>
      <div className="doc-page-grid" style={{top:Math.floor(first/viewport.cols)*rowHeight,gridTemplateColumns:"repeat("+viewport.cols+",minmax(0,1fr))",columnGap:thumbnailLayout.columnGap,rowGap:thumbnailLayout.rowGap}}>
        {Array.from({length:Math.max(0,end-first)},(_,index)=>first+index+1).map(n=>{
          const on=ranges.some(([s,e])=>s<=n&&e>=n);
          return <button type="button" key={n} data-export-page={n} aria-label={t("第","Page ")+n+t(" 页","")} aria-pressed={on} style={{height:thumbnailLayout.cellHeight}}
            onClick={()=>change(toggleRange(ranges,n,n))}><span className="doc-page-thumb"><ReaderThumbnailImage doc={doc} page={n-1} themeOverride="lightWhite"/>
            <svg className="doc-page-check" viewBox="0 0 100 100" width="22" height="22" aria-hidden="true" focusable="false">
              {on?<><circle cx="50" cy="50" r="44" fill="#fff" stroke="currentColor" strokeWidth={.35*100/22}/>
                <circle cx="50" cy="50" r="39" fill="var(--export-selection-blue)"/><path d="M20.5 52L25 47.5L40.5 63L75 28.5L79.5 33L40.5 72Z" fill="#fff"/></>
                :<circle cx="50" cy="50" r="39" fill="none" stroke="currentColor" strokeWidth="8.5"/>}
            </svg></span><small>{n}</small></button>;
        })}
      </div></div></div>
    <div className="doc-page-footer"><span>{t("已选择","Selected")} {selected} / {total} {t("页","pages")}</span>
      {markError&&<span role="status">{markError} <button type="button" onClick={()=>setAttempt(n=>n+1)}>{t("重试","Retry")}</button></span>}</div>
  </dialog>;
}
