import { useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { ChevronDown, ChevronUp, CircleMinus, Files } from "lucide-react";
import { api } from "../../api/tauri";
import { useText } from "../../store/i18n";
import { useAexusStore } from "../../store/useAexusStore";
import { hasPrimaryModifier } from "../common/ShortcutCatalog";
import type { AexusDocument } from "../../types/aexus";
import {
  currentPDF, droppedPages, dropOccurrences, existingOccurrences, orderedOccurrences, pdfPageDragType,
  sourceSelection, sourcesMatch, stepOccurrences, virtualSourceKey,
  type DraftOccurrence, type OrganizerMode, type SourcePageSelection,
} from "./virtualPageOrder";
import "./VirtualPages.css";

interface PageInfo { occurrenceID:string|null; canInheritSourceNotes:boolean }
interface Props {
  doc:AexusDocument;
  page:number;
  mode:OrganizerMode;
  study:string;
  selection?:SourcePageSelection;
  selections?:readonly SourcePageSelection[];
  target?:AexusDocument;
  ownsRequest?:()=>boolean;
  close:()=>void;
  onPending:(dirty:boolean)=>void;
  beforeSave:(target:AexusDocument|null)=>Promise<boolean>;
  onSaved:(updated:AexusDocument,open:boolean,owns:()=>boolean)=>Promise<void>;
}
interface Published { doc:AexusDocument; recovery:boolean }

function openDraft({doc,target,mode,selection,selections,study}:Props,documents:AexusDocument[]) {
  const {route,dbPath}=useAexusStore.getState();
  // The old thumbnail-to-edit request indicates an existing row, never an insertion.
  const selectedPage=mode==="edit" && !selections && selection?.documentID===doc.id ? selection.firstPage : undefined;
  const batch=selections??(selection && mode!=="edit"?[selection]:[]);
  const destination=mode==="create"?null:target??(selections?null:doc);
  const initial=destination?existingOccurrences(destination):[];
  const additions=orderedOccurrences(batch,documents,destination?.pageCount??0);
  const targetMissing=mode!=="create" && (!destination || !currentPDF(destination) || mode==="edit" && !destination.virtualPDF);
  const selectedID=selectedPage===undefined?undefined:initial[selectedPage]?.id;
  return {
    route,dbPath,mode,study,readerID:doc.id,readerKey:virtualSourceKey(doc),destination,
    targetKey:destination?virtualSourceKey(destination):null,ifOrder:initial.map(p=>p.id),
    sourceID:batch[0]?.documentID??doc.id,selectedID,
    rows:mode==="edit"?[...initial,...additions.rows]:additions.rows,
    error:targetMissing?"target" as const:additions.error,
  };
}

function editPlan(rows:DraftOccurrence[],ifOrder:string[]) {
  const order=rows.map(r=>r.id);
  if(rows.every(r=>r.original)){
    if(order.length===ifOrder.length)return {action:"reorder",order};
    const kept=new Set(order),remaining=ifOrder.filter(id=>kept.has(id));
    if(order.every((id,i)=>id===remaining[i]))return {action:"remove",occurrences:ifOrder.filter(id=>!kept.has(id))};
  }
  return {action:"edit",entries:rows.map(r=>r.original?{occurrenceID:r.id}:{selection:sourceSelection(r)})};
}

export function VirtualPages(props:Props) {
  const {doc,mode,study,close,onPending}=props;
  const t=useText(),documents=useAexusStore(s=>s.documents);
  const pdfs=useMemo(()=>documents.filter(currentPDF).sort((a,b)=>a.title.localeCompare(b.title,undefined,{numeric:true})),[documents]);
  const pdfIndex=useMemo(()=>new Map(pdfs.map(d=>[d.id,d])),[pdfs]);
  const [draft]=useState(()=>openDraft(props,documents));
  const {ifOrder}=draft;
  const [target,setTarget]=useState(draft.destination);
  const [title,setTitle]=useState(t("重组文档","Reorganized document"));
  const [rows,setRows]=useState<DraftOccurrence[]>(draft.rows);
  const [sourceId,setSourceId]=useState(draft.sourceID),[start,setStart]=useState("1"),[end,setEnd]=useState("");
  const [selected,select]=useState(()=>new Set<string>(draft.selectedID?[draft.selectedID]:[]));
  const [available,setAvailable]=useState<Set<string>>(new Set());
  const [error,setError]=useState(""),[saving,setSaving]=useState(false);
  const [published,setPublished]=useState<Published|null>(null);
  const adopted=useRef<AexusDocument|null>(null),lock=useRef(false),listRequest=useRef(0);
  const dialog=useRef<HTMLDialogElement>(null),lease=useRef<object|null>(null),live=useRef(props);
  const drag=useRef<Set<string>|null>(null),previous=useRef<string|null>(draft.selectedID??null);
  const source=pdfIndex.get(sourceId),scope=study?{studyset:study}:{};
  const changed=mode!=="edit"?rows.length>0:rows.length!==ifOrder.length || rows.some((row,index)=>row.id!==ifOrder[index]);
  const dirty=changed||saving||!!published;
  const frozen=saving||!!published||!!draft.error;
  const canSave=!!published||(!draft.error&&rows.length>0&&changed);
  const batchError=(reason:"source"|"limit"|"target")=>reason==="limit"?t("清单最多可含 65535 页","A document can contain at most 65535 pages"):
    reason==="target"?t("目标文档已不可用","The target document is unavailable"):t("来源页已不可用","Source page unavailable");
  const expired=t("请在当前文档重新打开书页清单","Reopen the organizer in the current document");
  const changedPDF=t("来源或目标 PDF 已变化，请重新打开书页清单","A source or target PDF changed. Reopen the organizer.");
  const message=draft.error?batchError(draft.error):error;

  useLayoutEffect(()=>{live.current=props;});
  useLayoutEffect(()=>{
    const element=dialog.current,opener=document.activeElement;
    if(!element)return;
    const token={},reader=element.closest(".ar-reader");
    lease.current=token;
    element.showModal();
    return ()=>{
      lease.current=null;
      listRequest.current++;
      element.close();
      if(draft.route!==useAexusStore.getState().route || draft.dbPath!==useAexusStore.getState().dbPath)return;
      const fallback=reader?.querySelector<HTMLElement>(".ar-menu-trigger,.ar-reader-scroll");
      const focus=opener instanceof HTMLElement&&opener.isConnected&&opener.getClientRects().length?opener:fallback;
      focus?.focus({preventScroll:true});
    };
  },[draft]);
  useLayoutEffect(()=>{onPending(dirty);return()=>onPending(false);},[dirty,onPending]);

  function owns(token:object) {
    const state=useAexusStore.getState(),current=live.current;
    return lease.current===token && !!dialog.current?.isConnected && state.dbPath===draft.dbPath && state.route===draft.route &&
      current.mode===draft.mode && current.study===draft.study && current.doc.id===draft.readerID &&
      (current.mode==="create"?undefined:current.target?.id??current.doc.id)===draft.destination?.id &&
      (current.ownsRequest?.()??true);
  }

  function assertSources() {
    const latest=useAexusStore.getState().documents;
    const reader=latest.find(d=>d.id===draft.readerID),destination=latest.find(d=>d.id===target?.id);
    if(!currentPDF(reader) || virtualSourceKey(reader)!==draft.readerKey || virtualSourceKey(live.current.doc)!==draft.readerKey ||
       (target && (!currentPDF(destination) || virtualSourceKey(destination)!==draft.targetKey)) ||
       !sourcesMatch(rows,latest))throw new Error(changedPDF);
  }

  async function recoveryList(token:object,destination:AexusDocument) {
    const request=++listRequest.current;
    const data=await api.reorganizeDocument<PageInfo[]>("list",destination.id,scope);
    if(!owns(token) || request!==listRequest.current)return;
    if(data.length!==ifOrder.length || data.some((item,index)=>item.occurrenceID!==ifOrder[index]))throw new Error(changedPDF);
    setAvailable(new Set(data.flatMap(item=>item.canInheritSourceNotes&&item.occurrenceID?[item.occurrenceID]:[])));
  }
  useEffect(()=>{
    const token=lease.current;
    if(token && mode==="edit" && draft.destination && !draft.error && owns(token)){
      void recoveryList(token,draft.destination).catch(reason=>{if(owns(token))setError(String(reason));});
    }
  },[draft,mode]);

  function append(batch:readonly SourcePageSelection[]) {
    if(frozen||lock.current)return false;
    const occupied=rows.length+(mode==="append" && target?target.pageCount:0);
    const result=orderedOccurrences(batch,documents,occupied);
    if(result.error){setError(batchError(result.error));return false;}
    setRows(old=>[...old,...result.rows]);setError("");
    return true;
  }
  function add(all=false) {
    if(!source)return;
    const first=all?1:Number(start),last=all?source.pageCount:end.trim()?Number(end):first;
    if(!Number.isSafeInteger(first)||!Number.isSafeInteger(last)||first<1||last<first||last>source.pageCount){
      setError(t("页码范围超出来源文档","Page range is outside the source document"));return;
    }
    if(append([{documentID:source.id,firstPage:first-1,lastPage:last-1,kind:"pages"}])) {
      setStart(String(Math.min(source.pageCount,last+1)));setEnd("");
    }
  }
  const group=(id:string)=>selected.has(id)?selected:new Set([id]);
  function remove(ids:Set<string>){setRows(old=>old.filter(p=>!ids.has(p.id)));select(prev=>new Set([...prev].filter(id=>!ids.has(id))));}
  function choose(id:string,multi:boolean,range:boolean){
    if(range&&previous.current){const a=rows.findIndex(p=>p.id===previous.current),b=rows.findIndex(p=>p.id===id);
      if(a>=0&&b>=0){const ids=rows.slice(Math.min(a,b),Math.max(a,b)+1).map(p=>p.id);select(new Set(multi?[...selected,...ids]:ids));return;}}
    previous.current=id;if(!multi){select(new Set([id]));return;}
    select(old=>{const next=new Set(old);if(next.has(id))next.delete(id);else next.add(id);return next;});
  }
  function acceptSource(e:DragEvent) {
    if(frozen||!e.dataTransfer.types.includes(pdfPageDragType))return;
    e.preventDefault();e.stopPropagation();
    const batch=droppedPages(e.dataTransfer.getData(pdfPageDragType));
    if(!batch){setError(batchError("source"));return;}
    append(batch);
  }

  const recoverable=rows.filter(row=>row.original&&selected.has(row.id)&&available.has(row.id)).map(row=>row.id);
  async function publish(recover:boolean) {
    const targetID=target?.id??null;
    if(recover)return api.reorganizeDocument<AexusDocument>("inherit",targetID,{
      ...scope,ifOrder,occurrences:recoverable,kind:"contents",
    });
    if(mode==="edit") {
      const {action,...options}=editPlan(rows,ifOrder);
      return api.reorganizeDocument<AexusDocument>(action,targetID,{...scope,ifOrder,...options});
    }
    const options=mode==="create"
      ? {title:title.trim()||t("重组文档","Reorganized document"),...(doc.folderID?{folder:doc.folderID}:{})}
      : target?.virtualPDF?{ifOrder}:{};
    return api.reorganizeDocument<AexusDocument>(mode,targetID,{...scope,...options,selections:rows.map(sourceSelection)});
  }

  async function finish(receipt:Published,token:object) {
    const {doc:result,recovery}=receipt;
    if(!currentPDF(result)||!result.virtualPDF || (target&&result.id!==target.id))
      throw new Error(t("服务未返回目标文档的已保存书页","The service did not return the saved target layout"));
    const key=virtualSourceKey(result);
    // A same-document save changes its path and occurrence list before the library reload completes.
    const stillOwns=()=>{
      if(!owns(token))return false;
      const latest=useAexusStore.getState().documents;
      if(result.id!==draft.readerID) {
        const reader=latest.find(d=>d.id===draft.readerID);
        if(!currentPDF(reader)||virtualSourceKey(reader)!==draft.readerKey||virtualSourceKey(live.current.doc)!==draft.readerKey)return false;
      }
      const existing=latest.find(d=>d.id===result.id);
      if(!existing)return !target;
      if(!currentPDF(existing))return false;
      const version=virtualSourceKey(existing);
      return version===key || version===draft.targetKey;
    };
    if(!stillOwns())throw new Error(changedPDF);
    if(adopted.current!==result) {
      await live.current.onSaved(result,!recovery,stillOwns);
      if(!owns(token))return;
      if(!stillOwns())throw new Error(changedPDF);
      adopted.current=result;
    }
    if(!recovery){live.current.close();return;}
    await recoveryList(token,result);
    if(!owns(token))return;
    if(!stillOwns())throw new Error(changedPDF);
    const saved=new Map(existingOccurrences(result).map(row=>[row.id,row]));
    // Recovery commits notes only. The unsaved order, removals and added rows still belong to this draft.
    setRows(old=>old.map(row=>row.original?saved.get(row.id)??row:row));
    setTarget(result);setPublished(null);
  }

  async function save(recover=false) {
    const token=lease.current;
    if(!token || lock.current || draft.error || (recover?mode!=="edit"||!recoverable.length||!!published:!canSave))return;
    if(!owns(token)){setError(expired);return;}
    lock.current=true;setSaving(true);setError("");
    try {
      if(published){await finish(published,token);return;}
      assertSources();
      if(!await live.current.beforeSave(target))return;
      if(!owns(token))throw new Error(expired);
      assertSources();
      const result=await publish(recover);
      if(lease.current!==token || useAexusStore.getState().dbPath!==draft.dbPath || useAexusStore.getState().route!==draft.route)return;
      // Retain the actual committed object before any fallible UI work, including validation and reload.
      const receipt={doc:result,recovery:recover};
      setPublished(receipt);
      if(!owns(token))throw new Error(expired);
      await finish(receipt,token);
    }catch(reason) {
      if(lease.current===token)setError(owns(token)?String(reason):expired);
    }finally{
      lock.current=false;
      if(lease.current===token)setSaving(false);
    }
  }
  const heading=mode==="create"?t("重组为新文档","Create a reorganized document"):mode==="append"?t("追加书页","Append pages"):t("重组书页","Organize pages");
  return <dialog ref={dialog} className="ar-reader-pop ar-virtual-pages" aria-modal="true" aria-label={heading} data-target-document={target?.id} onCancel={e=>{e.preventDefault();if(!lock.current)close();}} data-mode={mode} onDrop={acceptSource} onDragOver={e=>{if(!frozen&&e.dataTransfer.types.includes(pdfPageDragType))e.preventDefault();}}
    onKeyDown={e=>{if(e.nativeEvent.isComposing||e.keyCode===229)return;
      if(e.key==="Escape"){e.stopPropagation();e.preventDefault();if(!lock.current)close();return;}
      if(e.key==="Tab"){
        const controls=Array.from(e.currentTarget.querySelectorAll<HTMLElement>('button,input,select,textarea,a[href],[tabindex]')).filter(el=>!el.matches(':disabled,[type="hidden"],[tabindex="-1"]')&&el.getClientRects().length>0);
        const first=controls[0],last=controls.at(-1),active=document.activeElement;
        if(first&&last&&(!e.currentTarget.contains(active)||e.shiftKey&&active===first||!e.shiftKey&&active===last)){
          e.preventDefault();(e.shiftKey?last:first).focus();
        }
      }
      if(e.key==="Enter"&&!e.shiftKey&&!e.metaKey&&!e.ctrlKey&&!e.altKey&&!(e.target as Element).closest("form,button")){
        e.preventDefault();if(!saving&&canSave)void save();return;
      }
      if(hasPrimaryModifier(e,useAexusStore.getState().platform)&&!e.altKey&&["z","y","g"].includes(e.key.toLowerCase())){
        e.stopPropagation();
      }
      if(hasPrimaryModifier(e,useAexusStore.getState().platform)&&e.altKey&&!frozen){
        if(e.key==="ArrowUp"||e.key==="ArrowDown"){e.preventDefault();setRows(old=>stepOccurrences(old,selected,e.key==="ArrowUp"?-1:1));}
        if(e.key.toLowerCase()==="r"&&recoverable.length){e.preventDefault();void save(true);}
      }}}>
    <div className="ar-pop-head"><strong>{heading}</strong></div>
    {mode==="create"?<input data-control-id="virtualPDF.title" aria-label={t("文档名称","Document title")} value={title} disabled={frozen} onChange={e=>setTitle(e.target.value)}/>:<strong>{target?.title}</strong>}
    <form aria-label={t("来源页范围","Source page range")} onSubmit={e=>{e.preventDefault();add();}}>
      <select data-control-id="virtualPDF.source" aria-label={t("来源","Source")} disabled={frozen} value={sourceId} onChange={e=>{setSourceId(e.target.value);setStart("1");setEnd("");}}>
        {!source&&<option value={sourceId}>{t("来源不可用","Source unavailable")}</option>}
        {pdfs.map(d=><option key={d.id} value={d.id}>{d.title}</option>)}</select>
      <input data-control-id="virtualPDF.start" className="ar-virtual-index" type="number" required min={1} max={source?.pageCount??1} value={start} disabled={frozen} aria-label={t("起始页","First page")} onChange={e=>setStart(e.target.value)}/>
      <input data-control-id="virtualPDF.end" className="ar-virtual-index" type="number" min={Number(start)||1} max={source?.pageCount??1} value={end} disabled={frozen} placeholder={t("结束页","End")} aria-label={t("结束页","Last page")} onChange={e=>setEnd(e.target.value)}/>
      <button data-control-id="virtualPDF.add" disabled={frozen||!source}>{t("加入清单","Add to list")}</button>
      <button type="button" disabled={frozen||!source} onClick={()=>add(true)}>{t("加入全篇","Add all")}</button>
    </form>
    {!rows.length?<div className="ar-virtual-empty"><Files size={25}/><strong>{t("选择 PDF 书页","Select PDF pages")}</strong><span>{t("可从上方选择页码范围，或直接拖入书页缩略图","Choose a page range above or drag in page thumbnails")}</span></div>:
    <ol className="ar-virtual-order" data-control-id="virtualPDF.order" aria-label={t("书页顺序","Page order")}>
      {rows.map((p,i)=>{
        const physical=p.original?undefined:pdfIndex.get(p.sourceId)?.virtualPDF?.pages[p.sourcePage];
        return <li key={p.id} className={selected.has(p.id)?"is-selected":""} data-occurrence={p.id} draggable={!frozen}
        onDragStart={e=>{drag.current=group(p.id);e.dataTransfer.setData("application/x-aexus-occurrences",JSON.stringify(rows.filter(row=>drag.current?.has(row.id)).map(row=>row.id)));e.dataTransfer.effectAllowed="move";}}
        onDragEnd={()=>{drag.current=null;}} onDragOver={e=>{if(drag.current&&!frozen)e.preventDefault();}} onDrop={e=>{if(!drag.current||frozen)return;e.preventDefault();const ids=drag.current;drag.current=null;setRows(old=>dropOccurrences(old,ids,p.id));}}>
        <button type="button" aria-pressed={selected.has(p.id)} disabled={frozen} data-control-id={"virtualPDF.page."+(i+1)} onClick={e=>choose(p.id,hasPrimaryModifier(e,useAexusStore.getState().platform),e.shiftKey)}>
          <small>{i+1}</small><span>{pdfIndex.get(physical?.documentID??p.sourceId)?.title??t("来源不可用","Source unavailable")}</span>
          {available.has(p.id)?<em>{t("可补入来源","Source notes available")}</em>:p.policy!=="pages"&&
            <small>{p.policy==="selection"?t("选区原页","Selected area"):t("原页内容","Page contents")}</small>}
          <small>{t("原页 ","Source p. ")}{(physical?.pageIndex??p.sourcePage)+1}</small></button>
        <button title={t("上移","Move up")} disabled={frozen||i===0} onClick={()=>setRows(old=>stepOccurrences(old,group(p.id),-1))}><ChevronUp size={13}/></button>
        <button title={t("下移","Move down")} disabled={frozen||i===rows.length-1} onClick={()=>setRows(old=>stepOccurrences(old,group(p.id),1))}><ChevronDown size={13}/></button>
        <button title={t("移除","Remove")} disabled={frozen} onClick={()=>remove(new Set([p.id]))}><CircleMinus size={13}/></button></li>;})}
    </ol>}
    {message&&<div role="alert" className="ar-organizer-error">{message}</div>}
    {mode==="edit"&&available.size>0&&<button type="button" data-control-id="virtualPDF.recoverSourceNotes" disabled={frozen||!recoverable.length} onClick={()=>void save(true)}>{t("补入来源摘录与批注","Recover source excerpts and annotations")}</button>}
    <footer><span>{rows.length}{t(" 页"," pages")}</span>{selected.size>1&&<>
        <button type="button" aria-label={t("上移所选页面","Move selected pages up")} disabled={frozen} onClick={()=>setRows(old=>stepOccurrences(old,selected,-1))}><ChevronUp size={12}/></button>
        <button type="button" aria-label={t("下移所选页面","Move selected pages down")} disabled={frozen} onClick={()=>setRows(old=>stepOccurrences(old,selected,1))}><ChevronDown size={12}/></button>
        <button type="button" disabled={frozen} onClick={()=>remove(selected)}>{t("移除所选","Remove selected")}</button></>}
      <button type="button" disabled={saving} onClick={close}>{t("取消","Cancel")}</button><button data-control-id="virtualPDF.save" type="button" disabled={saving||!canSave} onClick={()=>void save()}>
        {saving?t("正在保存…","Saving…"):published?t("重新载入已保存文档","Reload saved document"):mode==="create"?t("创建并打开","Create and open"):mode==="append"?t("追加并打开","Append and open"):t("保存页序","Save page order")}</button></footer>
  </dialog>;
}
