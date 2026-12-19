import { useCallback, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { confirm as confirmDialog } from "@tauri-apps/plugin-dialog";
import { ReaderPageFinderPanels } from "./ReaderPageFinderPanels";
import { ReaderTocEditor } from "./ReaderTocEditor";
import { ChevronRight, Maximize2, Trash2 } from "lucide-react";
import { HIGHLIGHT_PALETTE, type AexusDocument, type Excerpt, type PageAnnotation, type PdfExtendedNote, type ReaderInkLayerState } from "../../types/aexus";
import { canUseNativeContextMenu, showNativeContextMenu } from "../../api/nativeContextMenu";
import { ReaderGlyph, type ReaderGlyphKind } from "../common/ReaderGlyph";
import { useText } from "../../store/i18n";
import type { ReaderTocState } from "./readerToc";
import type { ReaderTocEditing } from "./readerTocEditing";
import type { ReaderTocChapterActions } from "./readerTocChapterActions";
import type { ReaderTocImport } from "./readerTocImport";
import { useAexusStore } from "../../store/useAexusStore";
import { splitClozes } from "../common/clozeText";
import { cardBodyMarkup, CardImage } from "../study/StudyCardSources";
import { ReaderThumbnailSlot } from "./ReaderThumbnailImage";

export function ReaderNavigator({doc,toc,tocBusy,tocScope,tocEditing,tocChapters,tocImport,onOpenTocDialog,foldControls,page,tab,setTab,excerpts,ink,inkLayers,notes,go,pick,removeExcerpt,openCard,toggleBookmark,locateInk,reorganize,layers,editNote,removeFold,addFold,onExpandOrganizer,onDirtyChange,onDirtyBookmarkPage,standalone=false}:
{doc:AexusDocument;tab:number;setTab:(n:number)=>void;toc:ReaderTocState;tocBusy:boolean;tocScope:string;tocEditing:ReaderTocEditing;tocChapters:ReaderTocChapterActions;tocImport?:ReaderTocImport;onOpenTocDialog?:()=>void;foldControls?:ReactNode;page:number;excerpts:Excerpt[];ink:PageAnnotation[];inkLayers?:ReaderInkLayerState|null;notes:PdfExtendedNote[];
 go:(page:number)=>void;pick:(ex:Excerpt)=>void;removeExcerpt:(ex:Excerpt)=>void;openCard:(ex:Excerpt)=>void;toggleBookmark:(page?:number)=>void;locateInk:(annotation:PageAnnotation)=>void;reorganize:(page:number)=>void;layers:ReactNode;standalone?:boolean;onExpandOrganizer?:()=>void;onDirtyChange?:(dirty:boolean)=>void;onDirtyBookmarkPage?:(page:number|null)=>void;
 editNote:(n:PdfExtendedNote)=>void;removeFold:(id:string)=>void;addFold:()=>void}){
  const t=useText(),identity=useId(),[query,setQuery]=useState(""),[colorFilter,setColorFilter]=useState<number|null>(null);
  const tabs:{id:number;title:string;icon:ReaderGlyphKind}[]=[
    {id:0,title:t("目录","Contents"),icon:"contents"},{id:5,title:t("缩略","Thumbnails"),icon:"grid"},
    {id:1,title:t("书签","Bookmarks"),icon:"bookmark"},{id:3,title:t("标注","Annotations"),icon:"pen"},
    {id:2,title:t("卡片","Cards"),icon:"outline"}
  ];
  const panelID=identity+"-panel-"+tab,labelledBy=tabs.some(item=>item.id===tab)?identity+"-tab-"+tab:undefined;
  const [onlyCloze,setOnlyCloze]=useState(false),recall=useAexusStore(s=>s.settings["excerpt.recall-mask"]==="true");
  const dirtyRef=useRef(false);
  const handleDirty=useCallback((dirty:boolean)=>{dirtyRef.current=dirty;onDirtyChange?.(dirty);},[onDirtyChange]);
  const chooseTab=(id:number, onSwitched?:()=>void)=>{
    if(id===tab){onSwitched?.();return;}
    if(dirtyRef.current){
      const msg=t("当前面板有未保存的目录或书签备注草稿，切换标签将会放弃修改。确定继续？","You have an unsaved TOC or bookmark note draft. Switching tabs will discard it. Continue?");
      const finish=(ok:boolean)=>{if(ok){dirtyRef.current=false;onDirtyChange?.(false);setTab(id);setQuery("");setColorFilter(null);setOnlyCloze(false);onSwitched?.();}};
      if(isTauri()) void confirmDialog(msg,{title:t("放弃未保存的编辑","Discard unsaved edits"),kind:"warning",okLabel:t("放弃","Discard"),cancelLabel:t("取消","Cancel")}).then(finish);
      else finish(window.confirm(msg));
      return;
    }
    setTab(id);setQuery("");setColorFilter(null);setOnlyCloze(false);onSwitched?.();
  };
  const needle=query.trim().toLocaleLowerCase();
  const match=(value:string)=>value.toLocaleLowerCase().includes(needle);
  const filteredExcerpts=useMemo(()=>tab!==2?[]:excerpts.flatMap(excerpt=>{
    if(colorFilter!==null&&colorFilter!==excerpt.colorIndex)return [];
    const parts=splitClozes(cardBodyMarkup(excerpt.text||excerpt.ocrText||"",excerpt));
    if(onlyCloze&&!excerpt.isEmphasis&&!parts.some(p=>p.group))return [];
    const plain=parts.map(p=>p.text).join("");
    if(needle&&!match([plain,excerpt.text,excerpt.ocrText,excerpt.commentText,...excerpt.tags].join(" ")))return [];
    const project=(part:typeof parts[number])=>recall&&part.group?"["+(part.hint||"…")+"]":part.text;
    const body=parts.map((part,i)=>part.group&&!recall?<mark key={i}>{part.text}</mark>:project(part));
    return [{excerpt,plain,body,comment:splitClozes(excerpt.commentText??"").map(project).join("")}];
  }),[tab,excerpts,needle,onlyCloze,colorFilter,recall]);
  const placeholder=tab===2?t("搜索当前文档摘录","Search this document’s excerpts"):t("筛选条目","Filter items");
  return <aside className="ar-reader-nav" data-reader-nav-index={tab} data-toc-status={toc.status} aria-busy={tab===0&&toc.status==="loading"}>
    <div className="ar-nav-header"><div className="ar-nav-tabs" role="tablist" aria-label={t("文档导航","Document navigation")} onKeyDown={event=>{
      if(event.nativeEvent.isComposing||event.nativeEvent.keyCode===229||event.ctrlKey||event.metaKey||event.altKey)return;
      const offset=event.key==="ArrowRight"?1:event.key==="ArrowLeft"?-1:0;
      if(!offset&&event.key!=="Home"&&event.key!=="End")return;
      const focused=(event.target as Element).closest<HTMLElement>("[data-reader-nav-tab]");
      const index=tabs.findIndex(item=>item.id===Number(focused?.dataset.readerNavTab??tab));
      event.preventDefault();const next=tabs[event.key==="Home"?0:event.key==="End"?tabs.length-1:(index+offset+tabs.length)%tabs.length];
      const tablist = event.currentTarget;
      chooseTab(next.id, () => tablist.querySelector<HTMLButtonElement>(`[data-reader-nav-tab="${next.id}"]`)?.focus());
    }}>{tabs.map(item=><button key={item.id} id={identity+"-tab-"+item.id} type="button" role="tab" aria-label={item.title} title={item.title} aria-selected={tab===item.id} aria-controls={tab===item.id?panelID:undefined} tabIndex={tab===item.id||tab===4&&item.id===0?0:-1}
      data-reader-nav-tab={item.id} onClick={()=>chooseTab(item.id)}><ReaderGlyph kind={item.icon} size={17}/></button>)}</div>
      {onExpandOrganizer && <button type="button" data-control-id="reader.drawer.organizePages"
        title={t("展开页面查找器并多选重组","Expand page finder to organize multiple pages")} aria-label={t("展开页面查找器并多选重组","Expand page finder to organize multiple pages")}
        onClick={onExpandOrganizer}><Maximize2 size={12} strokeWidth={2.25} style={{transform:"scaleX(-1)"}}/></button>}
    </div>
    {tab===0?<ReaderTocEditor key={tocScope} scopeKey={tocScope} panelID={panelID} labelledBy={labelledBy} doc={doc} toc={toc} page={page} excerpts={excerpts}
      standalone={standalone} busy={tocBusy} error={tocEditing.error} go={go} showFolds={()=>chooseTab(4)} foldControls={foldControls}
      onInsert={tocEditing.insert} onReset={tocEditing.reset} onApply={tocEditing.apply}
      onReorganizeChapter={tocChapters.reorganize} onToggleChapterFold={tocChapters.toggleFold}
      onImportChapter={tocImport?.chapter} onImportAll={tocImport?.all} onOpenTocDialog={onOpenTocDialog} onDirtyChange={handleDirty}/>
      :[1,3,5].includes(tab)?<ReaderPageFinderPanels doc={doc} page={page} tab={tab} panelID={panelID} labelledBy={labelledBy} excerpts={excerpts} ink={ink} inkLayers={inkLayers} notes={notes} go={go} toggleBookmark={toggleBookmark} locateInk={locateInk} editNote={editNote} reorganize={reorganize} layers={layers} onDirtyChange={handleDirty} onDirtyBookmarkPage={onDirtyBookmarkPage}/>
      :<>
        <div className="ar-nav-search"><label><ReaderGlyph kind="search" size={13}/><input type="search" aria-label={placeholder} placeholder={placeholder} value={query} onChange={event=>setQuery(event.target.value)}/></label>
          {tab===2&&<button type="button" aria-label={t("仅看含重点挖空的摘录","Only show cloze excerpts")} title={t("仅看含重点挖空 {{c1::…}} 的摘录","Only show cloze excerpts")} aria-pressed={onlyCloze} onClick={()=>setOnlyCloze(!onlyCloze)}><ReaderGlyph kind="cloze" size={14}/></button>}
        </div>
        {tab===2 && <div className="ar-nav-colors" role="group" aria-label={t("按颜色筛选摘录","Filter excerpts by color")}>
          <button type="button" className="ar-nav-color-all" aria-pressed={colorFilter === null} onClick={()=>setColorFilter(null)}>{t("全部","All")}</button>
          {HIGHLIGHT_PALETTE.map(({index,name,base})=><button key={index} type="button" className="ar-nav-color-dot" title={t(name,"Color "+(index+1))} aria-label={t(name,"Color "+(index+1))} aria-pressed={colorFilter===index} onClick={()=>setColorFilter(colorFilter===index?null:index)}><i style={{backgroundColor:base}}/></button>)}
        </div>}
        <div id={panelID} className="ar-nav-list" role="tabpanel" aria-labelledby={labelledBy} aria-label={labelledBy?undefined:t("折叠","Folds")} data-nav-tab={tab}>
          {tab===2&&filteredExcerpts.map(({excerpt,plain,body,comment})=>{
            const sw = HIGHLIGHT_PALETTE[excerpt.colorIndex];
            return <div className="ar-nav-excerpt-row" key={excerpt.id} style={{borderRightColor:sw?.cardHeader}}>
              <button type="button" className="ar-nav-excerpt-source" onClick={()=>pick(excerpt)}
              onContextMenu={e => {
                if (!canUseNativeContextMenu()) return;
                e.preventDefault();
                void showNativeContextMenu([
                  { kind: "item", id: "jump", label: t("跳转到原文位置", "Jump to Source") },
                  { kind: "item", id: "copy", label: t("复制摘录文本", "Copy Excerpt Text"), enabled: !!plain },
                  ...(doc.format === "pdf" ? [{ kind: "item" as const, id: "reorg", label: t("将摘录原页加入重组清单", "Add Page to Organizer") }] : []),
                  { kind: "separator" },
                  { kind: "item", id: "delete", label: t("删除摘录", "Delete Excerpt") },
                ], null).then(res => {
                  if (!res.handled || !res.selectedId) return;
                  if (res.selectedId === "jump") pick(excerpt);
                  else if (res.selectedId === "copy") void navigator.clipboard.writeText(plain);
                  else if (res.selectedId === "reorg") reorganize(excerpt.pageIndex);
                  else if (res.selectedId === "delete") removeExcerpt(excerpt);
                });
              }}>
                <span className="ar-nav-excerpt-body">
                  {excerpt.imagePath&&<ReaderThumbnailSlot><CardImage path={excerpt.imagePath}/></ReaderThumbnailSlot>}
                  <b>{body.length?body:t("图像摘录","Image excerpt")}</b>
                  {comment&&<em title={comment}><ReaderGlyph kind="comment" size={12}/>{comment}</em>}
                  <small>P.{excerpt.pageIndex+1}{excerpt.kind==="ocrText"?" · OCR":""}</small>
                </span>
              </button>
              {!standalone&&excerpt.linkedNodeID&&<button type="button" className="ar-nav-excerpt-card" aria-label={t("定位到关联脑图卡片","Locate linked card")} onClick={()=>openCard(excerpt)}><ReaderGlyph kind="mindMapTree" size={13.5}/></button>}
            </div>;
          })}
          {tab===2&&!filteredExcerpts.length&&<p className="ar-nav-empty">{t("暂无匹配摘录","No matching excerpts")}</p>}
          {tab===4&&<>{doc.format==="pdf"?<>
            <button type="button" className="ar-nav-action-btn" onClick={addFold}>{t("按页面范围创建折叠","Fold a page range")}</button>
            {(doc.pdfReadingFolds??[]).filter(fold=>match(fold.title)).map(fold=><div className="ar-nav-line" key={fold.id}><button type="button" onClick={()=>go(fold.bands[0]?.pageIndex??0)}><ChevronRight size={14}/>{fold.title}</button><button type="button" title={t("删除折叠","Remove fold")} onClick={()=>removeFold(fold.id)}><Trash2 size={13}/></button></div>)}
            {!(doc.pdfReadingFolds??[]).filter(fold=>match(fold.title)).length&&<p className="ar-nav-empty">{t("暂无折叠区域","No reading folds yet")}</p>}
          </>:<p className="ar-nav-empty">{t("当前文档格式不支持页面折叠","Page folds are available for PDF documents")}</p>}</>}
        </div>
        {tab===4&&<footer className="ar-nav-footer"><button type="button" data-reader-nav-tab="0" onClick={()=>chooseTab(0)}>{t("目录","Contents")}</button></footer>}
      </>}
  </aside>;
}
