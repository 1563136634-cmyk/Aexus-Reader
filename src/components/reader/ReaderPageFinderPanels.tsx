import { useActiveReaderRow } from "./readerDisplay";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { confirm as confirmDialog } from "@tauri-apps/plugin-dialog";
import { Layers, Pencil, X } from "lucide-react";
import { ActionMenu, type ActionItem } from "../common/ActionMenu";
import { ReaderGlyph } from "../common/ReaderGlyph";
import { ReaderThumbnailImage } from "./ReaderThumbnailImage";
import { useText } from "../../store/i18n";
import { useAexusFields } from "../../store/useAexusStore";
import { api } from "../../api/tauri";
import { HIGHLIGHT_PALETTE, type AexusDocument, type Excerpt, type PageAnnotation, type PdfExtendedNote, type ReaderInkLayerState } from "../../types/aexus";
import "./ReaderPageFinderPanels.css";

type Props={doc:AexusDocument;page:number;tab:number;excerpts:Excerpt[];ink:PageAnnotation[];inkLayers?:ReaderInkLayerState|null;notes:PdfExtendedNote[];panelID?:string;labelledBy?:string;
  go:(page:number)=>void;toggleBookmark:(page?:number)=>void;locateInk:(annotation:PageAnnotation)=>void;
  editNote:(note:PdfExtendedNote)=>void;reorganize:(page:number)=>void;layers:ReactNode;onDirtyChange?:(dirty:boolean)=>void;onDirtyBookmarkPage?:(page:number|null)=>void};
const titles:Record<PageAnnotation["kind"],[string,string]>={inkPen:["手写笔","Pen"],highlighterStroke:["荧光笔","Highlighter"],textbox:["文本框","Text box"],rect:["矩形","Rectangle"],ellipse:["椭圆","Ellipse"],arrow:["箭头","Arrow"],line:["直线","Line"]};
function timestamp(value:number){const date=new Date(value),pad=(n:number)=>String(n).padStart(2,"0");return pad(date.getMonth()+1)+"-"+pad(date.getDate())+" "+pad(date.getHours())+":"+pad(date.getMinutes());}

export function ReaderPageFinderPanels({doc,page,tab,excerpts,ink,inkLayers,notes,go,toggleBookmark,locateInk,editNote,reorganize,layers,panelID,labelledBy,onDirtyChange,onDirtyBookmarkPage}:Props){
  const t=useText(),store=useAexusFields("showToast","settings");
  const recalling = store.settings["excerpt.recall-mask"] === "true";
  const [savedNote,setSavedNote]=useState("");
  const [onlyAnnotated,setOnlyAnnotated]=useState(false),[editing,setEditing]=useState<number|null>(null),[draft,setDraft]=useState(""),[saving,setSaving]=useState(false),[showLayers,setShowLayers]=useState(false);
  const noteRequestRef=useRef(0),draftRevisionRef=useRef(0),aliveRef=useRef(true);
  const bookmarkDirty=editing!==null && draft!==savedNote;
  const bookmarkStateRef=useRef({editing,draft,savedNote,saving});
  bookmarkStateRef.current={editing,draft,savedNote,saving};
  useEffect(()=>{aliveRef.current=true;return()=>{aliveRef.current=false;};},[]);
  const dirtyCallbacksRef=useRef({onDirtyChange,onDirtyBookmarkPage});
  dirtyCallbacksRef.current={onDirtyChange,onDirtyBookmarkPage};
  useEffect(()=>{
    dirtyCallbacksRef.current.onDirtyChange?.(bookmarkDirty);
    dirtyCallbacksRef.current.onDirtyBookmarkPage?.(bookmarkDirty ? editing : null);
    return()=>{dirtyCallbacksRef.current.onDirtyChange?.(false);dirtyCallbacksRef.current.onDirtyBookmarkPage?.(null);};
  },[bookmarkDirty,editing]);
  const confirmDiscardBookmarkNote=useCallback(async()=>{
    const cur=bookmarkStateRef.current;
    if(cur.editing===null || cur.draft===cur.savedNote)return true;
    const msg=t("当前书签备注有未保存的编辑，继续将会放弃修改。确定继续？","This bookmark note has unsaved changes. Continuing will discard them. Continue?");
    if(isTauri())return confirmDialog(msg,{title:t("放弃未保存的书签备注","Discard unsaved bookmark note"),kind:"warning",okLabel:t("放弃","Discard"),cancelLabel:t("取消","Cancel")});
    return window.confirm(msg);
  },[t]);
  const [menu,setMenu]=useState<{anchor:DOMRect;items:ActionItem[]}|null>(null),scroll=useRef<HTMLDivElement>(null);
  const layerPanel=useRef<HTMLDivElement>(null),layerTrigger=useRef<HTMLButtonElement>(null);
  const closeMenu=useCallback(()=>setMenu(null),[]),count=doc.virtualPDF?.pages.length??doc.pageCount,unit=doc.format==="epub"?t("章","chapter"):t("页","page");
  const bookmarks=useMemo(()=>[...new Set(doc.bookmarks)].filter(p=>p>=0&&p<count).sort((a,b)=>a-b),[doc.bookmarks,count]);
  const marks=useMemo(()=>{
    // Match Swift ReaderSideDrawerView.swift:2080-2084: strictly use scoped inkLayers (never fall back to doc.inkLayers in study mode).
    const state = inkLayers ?? { activeID: "default", referenceID: null, customLayers: [], bindsTextboxes: false };
    const activeID = state.activeID ?? "default";
    const referenceID = state.referenceID ?? null;
    return ink.filter(a=>{
      if(a.pageIndex<0||a.pageIndex>=count)return false;
      const layer = a.inkLayerID ?? (a.kind === "textbox" ? null : "default");
      if(layer === null || layer === activeID) return true;
      return !recalling && referenceID !== null && layer === referenceID;
    }).sort((a,b)=>a.pageIndex-b.pageIndex||a.createdAt-b.createdAt||a.id.localeCompare(b.id));
  },[ink,inkLayers,recalling,count]);
  const excerptCounts=useMemo(()=>{const map=new Map<number,number>();for(const ex of excerpts)map.set(ex.pageIndex,(map.get(ex.pageIndex)??0)+1);return map;},[excerpts]);
  const groups=useMemo(()=>{const map=new Map<number,PageAnnotation[]>();for(const annotation of marks){const group=map.get(annotation.pageIndex)??[];group.push(annotation);map.set(annotation.pageIndex,group);}return [...map];},[marks]);
  const inkCounts=new Map(groups.map(([p,rows])=>[p,rows.length]));
  const notePages=useMemo(()=>new Set(notes.map(n=>n.pageIndex)),[notes]);
  const annotated=new Set([...bookmarks,...excerptCounts.keys(),...inkCounts.keys(),...notePages].filter(p=>p>=0&&p<count));
  const pages=tab===1?bookmarks:onlyAnnotated?[...annotated].sort((a,b)=>a-b):Array.from({length:count},(_,i)=>i);
  useEffect(()=>{noteRequestRef.current++;setOnlyAnnotated(false);setEditing(null);setMenu(null);setShowLayers(false);},[doc.id,tab]);
  useEffect(()=>{
    if(!showLayers)return;
    const panel=layerPanel.current;
    (panel?.querySelector<HTMLElement>("select, input, button, [tabindex='0']")??panel)?.focus();
    const escape=(event:KeyboardEvent)=>{
      if(event.key!=="Escape"||event.isComposing||event.keyCode===229)return;
      event.preventDefault();event.stopPropagation();
      setShowLayers(false);layerTrigger.current?.focus();
    };
    const outside=(event:PointerEvent)=>{
      if(event.target instanceof Node&&!panel?.contains(event.target)&&!layerTrigger.current?.contains(event.target))setShowLayers(false);
    };
    window.addEventListener("keydown",escape,true);
    window.addEventListener("pointerdown",outside,true);
    return()=>{window.removeEventListener("keydown",escape,true);window.removeEventListener("pointerdown",outside,true);};
  },[showLayers]);
  useEffect(()=>{if(editing!==null&&!bookmarks.includes(editing))setEditing(null);},[bookmarks,editing]);
  useActiveReaderRow(scroll,page,tab);
  const title=(p:number)=>t("第 ","Page ")+(p+1)+(doc.format==="epub"?t(" 章",""):t(" 页",""));
  const show=(event:React.MouseEvent,items:ActionItem[])=>{event.preventDefault();setMenu({anchor:new DOMRect(event.clientX,event.clientY,0,0),items});};
  // Single ownership of bookmark-removal confirmation lives in DocumentReaderPane.bookmarkAt,
  // keyed by onDirtyBookmarkPage so removing bookmark B never prompts for bookmark A or TOC drafts.
  const pageMenu=(p:number):ActionItem[]=>[
    {title:t("跳转到第 ","Go to ")+(p+1)+" "+unit,run:()=>go(p)},
    ...(tab===1?[{title:t("编辑书签备注","Edit bookmark note"),run:()=>{
      if(bookmarkStateRef.current.editing===p)return;
      void confirmDiscardBookmarkNote().then(ok=>{
        if(!ok||!aliveRef.current)return;
        const reqId=++noteRequestRef.current,targetDoc=doc.id;
        void api.getBookmarkNote(targetDoc,p).then(value=>{
          if(!aliveRef.current||noteRequestRef.current!==reqId)return;
          draftRevisionRef.current++;
          setSavedNote(value??"");setDraft(value??"");setEditing(p);
        }).catch(error=>{if(aliveRef.current&&noteRequestRef.current===reqId)store.showToast(String(error));});
      });
    }}]:[]),
    {title:bookmarks.includes(p)?(tab===1?t("移除书签","Remove bookmark"):t("取消书签","Remove bookmark")):t("添加书签","Add bookmark"),destructive:tab===1,disabled:saving&&editing===p,run:()=>toggleBookmark(p)},
    ...(doc.format==="pdf"?[{title:t("重组书页…","Organize pages…"),run:()=>reorganize(p)}]:[])
  ];
  const saveSeqRef=useRef(0);
  const docIdRef=useRef(doc.id);
  docIdRef.current=doc.id;
  async function saveNote(){
    const cur=bookmarkStateRef.current;
    if(cur.editing===null||cur.saving)return;
    const reqId=++saveSeqRef.current,targetDoc=doc.id,targetPage=cur.editing,submittedDraft=cur.draft,submittedRev=draftRevisionRef.current;
    setSaving(true);
    try{
      await api.setBookmarkNote(targetDoc,targetPage,submittedDraft);
      if(!aliveRef.current||saveSeqRef.current!==reqId||docIdRef.current!==targetDoc||bookmarkStateRef.current.editing!==targetPage)return;
      setSavedNote(submittedDraft);
      if(draftRevisionRef.current===submittedRev)setEditing(null);
    }catch(error){
      if(aliveRef.current&&saveSeqRef.current===reqId&&docIdRef.current===targetDoc)store.showToast(String(error));
    }finally{
      if(aliveRef.current&&saveSeqRef.current===reqId&&docIdRef.current===targetDoc)setSaving(false);
    }
  }
  return <div id={panelID} className="ar-finder-panel" role="tabpanel" aria-labelledby={labelledBy} aria-label={labelledBy?undefined:tab===1?t("书签","Bookmarks"):tab===3?t("标注","Annotations"):t("缩略图","Thumbnails")} data-nav-tab={tab} data-finder-tab={tab}>
    {tab===1&&<header className="ar-bookmark-header"><span>{t("当前第 ","Current ")}{page+1} {unit}</span><button type="button" disabled={saving&&editing===page} data-bookmarked={bookmarks.includes(page)} onClick={()=>toggleBookmark(page)}><ReaderGlyph kind="bookmark" size={14}/>{bookmarks.includes(page)?t("取消书签","Remove bookmark"):t("添加书签","Add bookmark")}</button></header>}
    {tab===5&&<header className="ar-thumbnail-header"><button type="button" aria-pressed={!onlyAnnotated} onClick={()=>setOnlyAnnotated(false)}>{t("全部","All")} ({count})</button><button type="button" aria-pressed={onlyAnnotated} onClick={()=>setOnlyAnnotated(true)}>{t("已批注","Annotated")} ({annotated.size})</button>{doc.format==="pdf"&&<button type="button" className="ar-finder-organize" aria-label={t("重组书页","Organize pages")} onClick={()=>reorganize(page)}><ReaderGlyph kind="copy" size={15}/></button>}</header>}
    {tab===3&&<header className="ar-annotation-header"><ReaderGlyph kind="pen" size={12}/><span>{groups.length} {t("页","pages")} · {marks.length} {t("处标注","annotations")}</span><button ref={layerTrigger} type="button" aria-label={t("笔迹图层","Ink layers")} aria-haspopup="dialog" aria-expanded={showLayers} onClick={()=>setShowLayers(v=>!v)}><Layers size={14}/></button></header>}
    {showLayers&&<div ref={layerPanel} className="ar-finder-layers" role="dialog" tabIndex={-1} aria-label={t("笔迹图层","Ink layers")}>{layers}</div>}
    <div ref={scroll} className="ar-finder-scroll">
      {(tab===1||tab===5)&&(pages.length?<div className="ar-page-grid">{pages.map(p=><button key={p} type="button" className="ar-page-preview" data-current-page={p===page} aria-current={p===page?"page":undefined} aria-label={title(p)} title={title(p)+" · "+(excerptCounts.get(p)??0)+t(" 张卡片"," cards")} onClick={()=>go(p)} onContextMenu={e=>show(e,pageMenu(p))}
        draggable={doc.format==="pdf"} onDragStart={e=>{e.dataTransfer.effectAllowed="copy";e.dataTransfer.setData("application/x-aexus-pdf-page",JSON.stringify({documentID:doc.id,pageIndex:p}));}}>
        <span className="ar-preview-paper"><ReaderThumbnailImage doc={doc} page={p}/>{bookmarks.includes(p)&&<span className="ar-preview-bookmark"><ReaderGlyph kind="bookmark" size={12}/></span>}{(excerptCounts.get(p)??0)>0?<span className="ar-preview-count">{excerptCounts.get(p)} {t("张卡片","cards")}</span>:(inkCounts.get(p)??0)>0?<span className="ar-preview-count"><ReaderGlyph kind="pen" size={11}/></span>:null}<span className="ar-preview-number">{p+1}</span></span>
      </button>)}</div>:<div className="ar-finder-empty"><ReaderGlyph kind={tab===1?"bookmark":"highlighter"} size={24}/><p>{tab===1?t("尚未添加书签","No bookmarks yet"):t("暂无含摘录或批注的页面","No pages with excerpts or annotations")}</p></div>)}
      {tab===3&&(groups.length||notes.length?<>{groups.map(([p,rows])=><section key={p} className="ar-annotation-group" data-current-page={p===page}><button type="button" className="ar-annotation-page" onClick={()=>go(p)} data-active={p===page}><ReaderThumbnailImage doc={doc} page={p}/><span>{title(p)}</span><small>{rows.length} {t("处","")}</small></button>{rows.map(annotation=><button type="button" key={annotation.id} className="ar-annotation-row" data-annotation-id={annotation.id} aria-label={title(p)+"，"+t(...titles[annotation.kind])} onClick={()=>locateInk(annotation)} onContextMenu={e=>show(e,[{title:t("定位到标注位置","Locate annotation"),run:()=>locateInk(annotation)},...(doc.format==="pdf"?[{title:t("将标注所在原页加入重组清单","Organize annotation source page"),run:()=>reorganize(p)}]:[])])}>
        <span style={{color:HIGHLIGHT_PALETTE[annotation.colorIndex]?.cardHeader??"var(--accent)"}}><ReaderGlyph kind="pen" size={14}/></span><span>{t(...titles[annotation.kind])}</span><time dateTime={new Date(annotation.createdAt).toISOString()}>{timestamp(annotation.createdAt)}</time></button>)}</section>)}{notes.map(note=><button type="button" className="ar-annotation-row" key={note.id} onClick={()=>editNote(note)}><ReaderGlyph kind="outline" size={14}/><span>{note.blocks.map(b=>b.content).join(" ")||t("页边笔记","Margin note")}</span><small>{note.pageIndex+1}</small></button>)}</>:<div className="ar-finder-empty"><ReaderGlyph kind="pen" size={24}/><p>{t("当前文档暂无手写标注","No handwritten annotations in this document")}</p></div>)}
    </div>
    {tab===1&&editing!==null&&<form className="ar-bookmark-note" onSubmit={e=>{e.preventDefault();void saveNote();}} onKeyDown={e=>{if(e.key==="Escape"&&!e.nativeEvent.isComposing&&e.nativeEvent.keyCode!==229&&!saving){e.preventDefault();e.stopPropagation();void confirmDiscardBookmarkNote().then(ok=>{if(ok&&aliveRef.current)setEditing(null);});}}}><header><ReaderGlyph kind="bookmark" size={12}/><button type="button" onClick={()=>go(editing)}>{savedNote||t("书签 · ","Bookmark · ")+title(editing)}</button><button type="button" disabled={saving} aria-label={t("收起书签备注","Close bookmark note")} onClick={()=>void confirmDiscardBookmarkNote().then(ok=>{if(ok&&aliveRef.current)setEditing(null);})}><Pencil size={12}/></button><button type="button" disabled={saving} aria-label={t("移除书签","Remove bookmark")} onClick={()=>toggleBookmark(editing)}><X size={12}/></button></header><div><input autoFocus disabled={saving} value={draft} aria-label={t("书签备注","Bookmark note")} placeholder={t("输入书签备注…","Enter a bookmark note…")} onChange={e=>{draftRevisionRef.current++;setDraft(e.target.value);}}/><button type="submit" disabled={saving}>{t("确定","Save")}</button></div></form>}
    {menu&&<ActionMenu anchor={menu.anchor} items={menu.items} close={closeMenu}/>}
  </div>;
}
