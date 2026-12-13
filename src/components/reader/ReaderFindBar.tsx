import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { RefObject } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import { api } from "../../api/tauri";
import { useText } from "../../store/i18n";
import type { AexusDocument, ParsedEpub } from "../../types/aexus";
import { ReaderGlyph } from "../common/ReaderGlyph";
import { pdfPageSource } from "./pdfSelectionLines";
import { countLiteralMatches, domText, foldedText, literalMatchesFromFolded, matchRange, type FoldedText, type TextMatch } from "./readerFindText";
import { markdownVisibleText } from "./ReaderArticle";
import "./ReaderFindBar.css";

interface FindHit { page:number; occurrence:number; ocr:boolean }
interface Result { query:string; hits:FindHit[]; limited:boolean }
interface Props {
  doc:AexusDocument; epub:ParsedEpub|null; source:string; generation:number;
  port:RefObject<HTMLDivElement|null>; onLocate:(page:number)=>void; onClose:()=>void;
}
const empty:Result={query:"",hits:[],limited:false};
const sessionQueries = new Map<string, string>();

export function ReaderFindBar({doc,epub,source,generation,port,onLocate,onClose}:Props) {
  const t=useText(),input=useRef<HTMLInputElement>(null);
  const [query,setQueryState]=useState(() => sessionQueries.get(doc.id) ?? ""),[result,setResult]=useState<Result>(empty),[selected,setSelected]=useState(0);
  const [composing,setComposing] = useState(false);
  const autoJump = useRef(false);
  const userNavigated = useRef(false);
  const consumedNavigation = useRef(0);
  const setQuery = (next: string) => { autoJump.current = true; userNavigated.current = false; sessionQueries.set(doc.id, next); setQueryState(next); };
  useEffect(() => { autoJump.current = false; userNavigated.current = false; setQueryState(sessionQueries.get(doc.id) ?? ""); }, [doc.id]);
  const [busy,setBusy]=useState(false),[error,setError]=useState(""),[navigation,setNavigation]=useState(0);
  const locate=useRef(onLocate);locate.current=onLocate;
  const cache=useRef(new Map<string,string>()),cacheChars=useRef(0),worker=useRef(Promise.resolve());
  const identity=useMemo(()=>JSON.stringify([doc.id,doc.filePath,doc.fileSize,doc.virtualPDF,generation]),
    [doc.id,doc.filePath,doc.fileSize,doc.virtualPDF,generation]);
  useLayoutEffect(()=>{input.current?.focus();},[]);
  useEffect(()=>{cache.current.clear();cacheChars.current=0;},[identity]);
  useEffect(()=>{
    const pending=new AbortController(),term=query.trim();
    if(composing || !term){setBusy(false);setError("");setResult(empty);return()=>pending.abort();}
    setBusy(true);setError("");setResult(empty);setSelected(0);userNavigated.current=false;
    const timer=window.setTimeout(()=>{
      // Only one page extraction is in flight. A replacement query waits for that
      // page, then an aborted search exits before reading another one.
      worker.current=worker.current.catch(()=>{}).then(async()=>{
        const hits:FindHit[]=[];let limited=false;
        let index:ReturnType<typeof api.getDocumentSearchIndex>|undefined;
        const indexed=()=>index??=api.getDocumentSearchIndex(doc.id,doc.format==="pdf");
        let ocrByPage:Map<number,string>|undefined;
        const add=(hit:FindHit,limit:number)=>{if(hits.length===limit){limited=true;return false;}hits.push(hit);return true;};
        try {
          if(pending.signal.aborted)return;
          if(doc.format==="pdf") {
            const count=doc.virtualPDF?.pages.length??doc.pageCount;
            const BATCH=32,MAX_CACHE_PAGES=4096,MAX_CACHE_CHARS=12_000_000;
            const lruGet=(key:string):string|undefined=>{
              const val=cache.current.get(key);
              if(val!==undefined){cache.current.delete(key);cache.current.set(key,val);}
              return val;
            };
            const lruSet=(key:string,val:string)=>{
              const prev=cache.current.get(key);
              if(prev!==undefined){cacheChars.current-=prev.length;cache.current.delete(key);}
              cache.current.set(key,val);cacheChars.current+=val.length;
              while(cache.current.size>MAX_CACHE_PAGES || (cache.current.size>1 && cacheChars.current>MAX_CACHE_CHARS)){
                const oldest=cache.current.keys().next().value;
                if(oldest===undefined)break;
                cacheChars.current-=(cache.current.get(oldest)?.length??0);
                cache.current.delete(oldest);
              }
            };
            const publishProgress=()=>{
              if(pending.signal.aborted)return;
              setResult({query:term,hits:[...hits],limited});
              if(hits.length && autoJump.current){
                autoJump.current=false;
                setNavigation(value=>value+1);
                locate.current(hits[0].page);
              }
            };
            let lastYield=performance.now();
            for(let batchStart=0;batchStart<count;batchStart+=BATCH) {
              if(pending.signal.aborted)return;
              const batchEnd=Math.min(count,batchStart+BATCH);
              const missingBySource=new Map<string,number[]>();
              for(let page=batchStart;page<batchEnd;page++) {
                const {sourceId,sourcePage}=pdfPageSource(doc,page),key=sourceId+"|"+sourcePage;
                if(!cache.current.has(key)){
                  const list=missingBySource.get(sourceId)??[];
                  if(!list.includes(sourcePage))list.push(sourcePage);
                  missingBySource.set(sourceId,list);
                }
              }
              const batchTexts=new Map<string,string>();
              for(const [sourceId,sourcePages] of missingBySource) {
                if(pending.signal.aborted)return;
                const batchRows=await api.getPdfPagesTextBatch(sourceId,sourcePages);
                if(pending.signal.aborted)return;
                for(const [sourcePage,text] of batchRows) {
                  const key=sourceId+"|"+sourcePage;
                  batchTexts.set(key,text);
                  lruSet(key,text);
                }
                lastYield=performance.now();
              }
              const hitsBefore=hits.length;
              for(let page=batchStart;page<batchEnd;page++) {
                if(pending.signal.aborted)return;
                if(performance.now()-lastYield>12){
                  await new Promise<void>(resolve=>window.setTimeout(resolve,0));
                  if(pending.signal.aborted)return;
                  lastYield=performance.now();
                }
                const {sourceId,sourcePage}=pdfPageSource(doc,page),key=sourceId+"|"+sourcePage;
                const cachedText=batchTexts.get(key)??lruGet(key);
                const text=cachedText!==undefined?cachedText:await api.getPdfPageText(sourceId,sourcePage);
                if(pending.signal.aborted)return;
                if(cachedText===undefined)lruSet(key,text);
                const matchCount=countLiteralMatches(text,term,10_001-hits.length);
                if(matchCount) {
                  for(let occurrence=0;occurrence<matchCount;occurrence++)if(!add({page,occurrence,ocr:false},10_000))break;
                } else {
                  if(!ocrByPage){
                    const rows=await indexed();
                    if(pending.signal.aborted)return;
                    ocrByPage=new Map(rows.map(row=>[row.pageIndex,row.ocrText] as const));
                  }
                  const ocr=ocrByPage.get(page);
                  if(ocr&&countLiteralMatches(ocr,term,1)>0)add({page,occurrence:0,ocr:true},10_000);
                }
                if(limited)break;
              }
              if(hits.length>hitsBefore && batchEnd<count)publishProgress();
              if(limited)break;
            }
          } else if(doc.format==="epub") {
            let lastYield = performance.now();
            for(const chapter of epub?.chapters??[]) {
              if(pending.signal.aborted)return;
              if(performance.now()-lastYield>12){
                await new Promise<void>(resolve=>window.setTimeout(resolve,0));
                if(pending.signal.aborted)return;
                lastYield=performance.now();
              }
              const matchCount=countLiteralMatches(chapter.plainText,term,2_001-hits.length);
              if(matchCount) {
                for(let occurrence=0;occurrence<matchCount;occurrence++)if(!add({page:chapter.index,occurrence,ocr:false},2_000))break;
              } else if(countLiteralMatches(chapter.title,term,1)>0) {
                if(!add({page:chapter.index,occurrence:0,ocr:false},2_000))break;
              }
              if(limited)break;
            }
          } else if(doc.format==="markdown") {
            const plainText=/\.txt$/i.test(doc.filePath);
            const mountedArticle=port.current?.querySelector<HTMLElement>(".ar-reader-article");
            const visible=mountedArticle?domText(mountedArticle,"").text:markdownVisibleText(source,plainText);
            const matchCount=countLiteralMatches(visible,term,2_001-hits.length);
            for(let occurrence=0;occurrence<matchCount;occurrence++)if(!add({page:0,occurrence,ocr:false},2_000))break;
          }
          if(!hits.length&&doc.format!=="pdf"&&doc.format!=="markdown") {
            const rows=await indexed();
            if(pending.signal.aborted)return;
            for(const row of rows)if(countLiteralMatches(row.rawText+"\n"+row.ocrText,term,1)>0) {
              if(!add({page:row.pageIndex,occurrence:0,ocr:doc.format==="image"},2_000))break;
            }
          }
          if(pending.signal.aborted)return;
          setResult({query:term,hits,limited});
          if(!userNavigated.current) setSelected(0);
          else setSelected(prev=>hits.length?Math.min(prev,hits.length-1):0);
          setBusy(false);
          if(hits.length && autoJump.current) {
            autoJump.current = false;
            setNavigation(value=>value+1);
            locate.current(hits[0].page);
          }
        }catch(reason){if(!pending.signal.aborted){setError(String(reason));setBusy(false);}}
      });
    },150);
    return()=>{pending.abort();window.clearTimeout(timer);};
  },[query,composing,identity,doc.format,doc.pageCount,epub,source]);

  const hit=result.hits[selected];
  const paintStateRef=useRef({query:result.query,hit,navigation});
  paintStateRef.current={query:result.query,hit,navigation};
  const repaintRef=useRef<()=>void>(()=>{});
  function step(delta:number) {
    if(!result.hits.length)return;
    userNavigated.current=true;
    const index=(selected+delta+result.hits.length)%result.hits.length;
    setSelected(index);setNavigation(value=>value+1);locate.current(result.hits[index].page);
  }
  const textCacheRef=useRef(new WeakMap<HTMLElement,{dom:ReturnType<typeof domText>;folded:FoldedText;query:string;limit:number;matches:TextMatch[]}>());
  useLayoutEffect(()=>{
    const viewport=port.current;if(!viewport)return;
    let frame=0;
    const overlays:HTMLElement[]=[];
    function clear(){for(const overlay of overlays)overlay.remove();overlays.length=0;}
    function paint(){
      frame=0;clear();
      const {query:activeQuery,hit:activeHit,navigation:activeNav}=paintStateRef.current;
      if(!activeQuery)return;
      const textCache=textCacheRef.current;
      for(const paper of viewport!.querySelectorAll<HTMLElement>(".ar-reader-page")) {
        resize.observe(paper);
        const page=Number(paper.dataset.pageIndex),textRoot=paper.querySelector<HTMLElement>(".ar-pdf-text,.ar-reader-article");
        if(!textRoot)continue;
        const neededLimit=Math.max(129,activeHit?.page===page?activeHit.occurrence+1:0);
        let cached=textCache.get(textRoot);
        if(!cached) {
          const dom=domText(textRoot,doc.format==="pdf"?"\n":"");
          const folded=foldedText(dom.text);
          const matches=literalMatchesFromFolded(folded,activeQuery,neededLimit);
          cached={dom,folded,query:activeQuery,limit:neededLimit,matches};
          textCache.set(textRoot,cached);
        } else if(cached.query!==activeQuery || cached.limit<neededLimit) {
          cached.query=activeQuery;
          cached.limit=neededLimit;
          cached.matches=literalMatchesFromFolded(cached.folded,activeQuery,neededLimit);
        }
        const {dom:text,matches}=cached;
        const overlay=document.createElement("span");overlay.className="ar-find-highlights";overlay.setAttribute("aria-hidden","true");
        const box=paper.getBoundingClientRect();
        const slice=paper.closest<HTMLElement>(".ar-page-slice");
        const clip=slice?.getBoundingClientRect();
        let active:DOMRect|undefined;
        for(const [index,match] of matches.entries()) {
          if(index>=128&&!(activeHit?.page===page&&activeHit.occurrence===index))continue;
          const range=matchRange(text.nodes,match);if(!range)continue;
          const current=activeHit?.page===page&&!activeHit.ocr&&index===activeHit.occurrence;
          for(const rect of range.getClientRects()) {
            if(rect.width<=0||rect.height<=0)continue;
            if(clip && (rect.bottom<=clip.top+0.5 || rect.top>=clip.bottom-0.5))continue;
            const mark=document.createElement("i");mark.dataset.current=String(current);
            Object.assign(mark.style,{left:rect.left-box.left+"px",top:rect.top-box.top+"px",width:rect.width+"px",height:rect.height+"px"});
            overlay.append(mark);if(current&&!active)active=rect;
          }
        }
        if(overlay.childElementCount){paper.append(overlay);overlays.push(overlay);}
        if(active&&activeNav>0&&consumedNavigation.current!==activeNav) {
          const rect=viewport!.getBoundingClientRect();
          if(doc.format==="epub"&&paper.classList.contains("ar-epub-flow")) {
            const stride=Number(paper.dataset.epubStride)||rect.width;
            const left=viewport!.scrollLeft+active.left-rect.left;
            viewport!.scrollTo({left:Math.max(0,Math.floor(left/stride)*stride),behavior:"instant"});
          } else {
            const leftDelta=active.left<rect.left?active.left-rect.left-24:active.right>rect.right?active.right-rect.right+24:0;
            viewport!.scrollBy({top:active.top-rect.top-rect.height/2,left:leftDelta,behavior:"instant"});
          }
          consumedNavigation.current=activeNav;
        }
      }
    }
    const schedule=()=>{if(!frame&&paintStateRef.current.query)frame=requestAnimationFrame(paint);};
    repaintRef.current=paint;
    const changes=new MutationObserver(records=>{
      let dirty=false;
      for(const record of records) {
        if(record.type!=="characterData" && Array.from([...record.addedNodes,...record.removedNodes]).every(node=>node instanceof Element&&node.classList.contains("ar-find-highlights"))) continue;
        dirty=true;
        const host=record.target instanceof Element ? record.target : record.target.parentElement;
        const root=host?.closest<HTMLElement>(".ar-pdf-text,.ar-reader-article");
        if(root) {
          textCacheRef.current.delete(root);
        } else {
          for(const child of host?.querySelectorAll<HTMLElement>(".ar-pdf-text,.ar-reader-article")??[]) textCacheRef.current.delete(child);
        }
      }
      if(dirty) schedule();
    });
    changes.observe(viewport,{childList:true,subtree:true,characterData:true});
    const resize=new ResizeObserver(schedule);resize.observe(viewport);
    viewport.addEventListener("load",schedule,true);paint();
    return()=>{repaintRef.current=()=>{};changes.disconnect();resize.disconnect();viewport.removeEventListener("load",schedule,true);cancelAnimationFrame(frame);clear();};
  },[doc.format,port]);
  useLayoutEffect(()=>{
    repaintRef.current();
  },[result,selected,navigation]);

  const status=busy?t("搜索中…","Searching…"):error?t("搜索不可用","Search unavailable"):result.hits.length?
    (selected+1)+" / "+result.hits.length+(result.limited?"+":"")+(hit?.ocr?t(" · OCR 页级"," · OCR page"):""):t("无匹配","No matches");
  return <div className="ar-find-bar" role="search" aria-label={t("文档内查找","Find in document")} data-find-busy={busy} data-find-count={result.hits.length} data-find-error={error||undefined} onKeyDown={event=>{if(event.key==="Escape"&&!event.nativeEvent.isComposing&&event.nativeEvent.keyCode!==229){event.preventDefault();event.stopPropagation();onClose();}}}>
    <ReaderGlyph kind="search" size={17.5}/>
    <input ref={input} type="search" aria-label={t("在当前文档中检索词句","Find text in the current document")} placeholder={t("在当前文档中检索词句…","Find text in the current document…")} value={query}
      onCompositionStart={()=>setComposing(true)}
      onCompositionEnd={event=>{setQuery(event.currentTarget.value);setComposing(false);}}
      onChange={event=>setQuery(event.target.value)} onKeyDown={event=>{
        if(event.nativeEvent.isComposing||event.nativeEvent.keyCode===229)return;
        if(event.key==="Enter"){event.preventDefault();event.stopPropagation();step(event.shiftKey?-1:1);}
        else if(event.key==="Escape"){event.preventDefault();event.stopPropagation();onClose();}
      }}/>
    {query.trim()&&<><span role="status" className="ar-find-status" data-failed={!busy&&(!!error||!result.hits.length)} title={error||(result.limited?t("结果数量达到上限，请缩小搜索范围","Result limit reached; narrow the search"):status)}>{status}</span>
      <button type="button" disabled={!result.hits.length} title={t("上一处匹配","Previous match")} aria-label={t("上一处匹配","Previous match")} onClick={()=>step(-1)}><ChevronUp size={17.5}/></button>
      <button type="button" disabled={!result.hits.length} title={t("下一处匹配","Next match")} aria-label={t("下一处匹配","Next match")} onClick={()=>step(1)}><ChevronDown size={17.5}/></button></>}
    <button type="button" title={t("关闭文档检索","Close document search")} aria-label={t("关闭文档检索","Close document search")} onClick={onClose}><ReaderGlyph kind="close" size={17.5}/></button>
  </div>;
}
