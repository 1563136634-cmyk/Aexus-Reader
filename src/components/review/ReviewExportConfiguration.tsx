import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ReaderGlyph } from "../common/ReaderGlyph";
import { LibraryGlyph } from "../library/LibraryGlyph";
import { invalidateDocumentCovers } from "../library/ShelfItem";
import { invoke } from "@tauri-apps/api/core";
import { open, save } from "@tauri-apps/plugin-dialog";
import { exportFilename } from "../../api/studyExport";
import { writeFile } from "@tauri-apps/plugin-fs";
import { api } from "../../api/tauri";
import { useAexusStore } from "../../store/useAexusStore";
import { DocumentPdfExport } from "../reader/DocumentPdfExport";
import { pngMap } from "../mindmap/LiveCodeExport";
import { deckDisplayLabel, deckFilterFromName, deckNameFromFilter } from "./ReviewQueueState";
import { useResource, type Translate } from "./ReviewContent";
import type { Topic } from "../../types/aexus";
import type { AnkiStudyExportOptions } from "../../types/studyExport";
import "./ReviewExportConfiguration.css";

const formats = [
  ["md","Markdown 结构笔记","Markdown structured notes"],["apkg","Anki 复习卡包","Anki review deck"],["opml","OPML 2.0 大纲","OPML 2.0 outline"],
  ["pdf","PDF 文档","PDF document"],["png","高清脑图长图","High-resolution mind map"],["svg","纯矢量脑图","Vector mind map"],
  ["opkg","开放学习集与卡组备份","Open study and deck backup"],["anki-opkg","开放学习包","Open learning package"],
] as const;
export type ReviewExportFormat=typeof formats[number][0]|"marginpkg";
type Format=ReviewExportFormat;
const extension=(format:Format)=>format==="anki-opkg"?"opkg":format;
const importExtensions=["opkg","marginpkg","marginnotes","xmind","json","apkg","opml","xml","md","markdown"];

// Geometry follows ReaderIcons.swift; strokes stay in logical points at each size.
function ExportGlyph({kind,size=14,lineWidth,className}:{kind:"share"|"import"|"pdf"|"image"|"check"|"chevron";size?:number;lineWidth?:number;className?:string}) {
  const width=lineWidth??(size<=10.5?Math.max(1.15,size*.125):size<=13?1.38:1.5);
  return <svg className={className} width={size} height={size} viewBox="0 0 100 100" fill="none" stroke="currentColor"
    strokeWidth={width*100/size} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
    {kind==="check"&&<path d="M19 52L42 75L82 26"/>}
    {kind==="chevron"&&<path d="M20 36L50 68L80 36"/>}
    {kind==="share"&&<path d="M28 42H18Q14 42 14 48V82Q14 88 20 88H80Q86 88 86 82V48Q86 42 82 42H72 M50 64V12 M33 28L50 11L67 28"/>}
    {kind==="import"&&<><path d="M32 10H60L82 32V76Q82 90 68 90H32Q18 90 18 76V24Q18 10 32 10Z M60 12V31H80 M35.5 57H64.5 M50 42.5V71.5"/></>}
    {kind==="pdf"&&<><rect x="12" y="16" width="46" height="68" rx={200/size}/><path d="M64 50H88 M76 36L88 50L76 64"/></>}
    {kind==="image"&&<><rect x="12" y="18" width="76" height="64" rx={220/size}/><circle cx="32.5" cy="36.5" r="6.5" fill="currentColor" stroke="none"/>
      <path d={`M${12+150/size} ${82-200/size}L42 52L58 66L70 56L${88-150/size} ${82-200/size}`}/></>}
  </svg>;
}
function FormatGlyph({format}:{format:typeof formats[number][0]}) {
  if(format==="md")return <ReaderGlyph kind="singleDocument" size={14}/>;
  if(format==="apkg")return <LibraryGlyph name="review" size={14}/>;
  if(format==="opml")return <ReaderGlyph kind="outline" size={14}/>;
  if(format==="svg")return <ReaderGlyph kind="mindMapTree" size={14}/>;
  if(format==="opkg")return <LibraryGlyph name="folder" size={14}/>;
  if(format==="anki-opkg")return <ExportGlyph kind="share"/>;
  return <ExportGlyph kind={format==="pdf"?"pdf":"image"}/>;
}
export function menuExportFormat(command:string):Format|undefined {
  const ext=command==="export.mind_png"?"png":command.startsWith("export.")?command.slice(7):"";
  return ext==="marginpkg"?"marginpkg":formats.find(([id])=>id===ext)?.[0];
}
const markdownOptions=[
  ["includeExcerpts","包含摘录正文","Include excerpts",true],["includeComments","包含评论与评论图片","Include comments and their images",true],
  ["includeSnapshots","包含摘录截图","Include excerpt images",true],["includePageCitations","包含来源页码与链接","Include source pages and links",true],
  ["includeTags","包含标签","Include tags",true],["includeColorSwatches","包含摘录颜色","Include excerpt colors",false],
  ["useObsidianWikilinks","使用 Obsidian 双链","Use Obsidian wikilinks",false],
] as const;
const opmlOptions=[
  ["includeExcerptBodyInNote","包含摘录正文","Include excerpts",true],["includeCommentsInNote","包含评论","Include comments",true],
  ["includePageCitations","包含来源页码","Include page citations",true],["includeColorAndMetadataAttrs","包含颜色与卡片属性","Include colors and card metadata",true],
] as const;
function branches(topics:Topic[]) {
  const choices:Topic[]=[],stack=topics.slice().reverse();
  while(stack.length) {const topic=stack.pop()!;choices.push(topic);for(let i=topic.children.length-1;i>=0;i--)stack.push(topic.children[i]);}
  return choices;
}

async function readDeckNames(studyID: string) {
  const cards = await api.listFlashcards(studyID, false);
  // Swift String.sorted() uses canonical Unicode order, independent of UI locale.
  // Keep exact deck filters (encoding empty untitled decks via deckFilterFromName).
  const names = new Set(cards.map(card => card.deckName));
  const encoder = new TextEncoder();
  return Array.from(names, name => ({ name, key: encoder.encode(name.normalize("NFC")) }))
    .sort(({ key: a }, { key: b }) => {
      for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] - b[i];
      return a.length - b.length;
    }).map(entry => deckFilterFromName(entry.name));
}

export function ReviewExportConfiguration({initial,initialFormat="md",initialDeck="",t,busyChanged,onClose}:{initial:string|null;initialFormat?:Format;initialDeck?:string;t:Translate;busyChanged:(busy:boolean)=>void;onClose:()=>void}) {
  const sets=useAexusStore(s=>s.studySets).filter(s=>!s.isTrashed);
  const documents=useAexusStore(s=>s.documents);
  const dbPath=useAexusStore(s=>s.dbPath);
  const [id,setID]=useState(initial??sets[0]?.id??"");const study=sets.find(s=>s.id===id);
  const [format,setFormat]=useState<Format>(initialFormat),[hierarchy,setHierarchy]=useState("headingsAndBullets");
  const [flags,setFlags]=useState<Record<string,boolean>>({}),[root,setRoot]=useState(""),[deck,setDeck]=useState(initialDeck);
  const [citation,setCitation]=useState(true);
  const [progress,setProgress]=useState(true),[media,setMedia]=useState(true);
  const [source,setSource]=useState(false),[history,setHistory]=useState(true),[transparent,setTransparent]=useState(false);
  const [picker,setPicker]=useState(false),[pdf,setPdf]=useState(false),[busy,setBusy]=useState(false);
  const [error,setError]=useState(""),[receipt,setReceipt]=useState("");const locked=useRef(false),host=useRef<HTMLDivElement>(null),alive=useRef(true);
  useLayoutEffect(()=>{alive.current=true;return()=>{alive.current=false;};},[]);
  const isAnki=format==="apkg"||format==="anki-opkg";
  const scoped=format==="md"||format==="opml"||isAnki;
  const loadDecks=useMemo(()=>id&&isAnki?()=>readDeckNames(id):null,[dbPath,id,isAnki]);
  const decks=useResource(loadDecks);
  const [rechecked,setRechecked]=useState<{load:()=>Promise<string[]>; names:string[]} | null>(null);
  const available=rechecked && rechecked.load===loadDecks ? rechecked.names : decks?.data;
  const names=available??[];
  const actualDeck = deck ? deckNameFromFilter(deck) : null;
  // The exporter trims the requested filter, then compares it to the stored name exactly.
  const unavailableDeck=!!available && !!deck && (actualDeck === null || actualDeck.trim()!==actualDeck || !names.includes(deck));
  const book=useResource(useMemo(()=>id && scoped?()=>api.getStudyWorkbook(id):null,[dbPath,id,scoped]));
  const topics=useMemo(()=>book?.data?branches(book.data.workbook.sheets.flatMap(s=>[s.root,...s.floating])):[],[book]);
  const linked=documents.filter(d=>!d.isTrashed && study?.documentIDs.includes(d.id));
  const isPackage=format==="opkg"||format==="marginpkg";
  const blocked=!study||busy||(format==="pdf"&&!linked.some(d=>d.format==="pdf"))||(isAnki&&(!available||unavailableDeck));
  const anchor = useRef<HTMLButtonElement>(null), list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!picker || !anchor.current || !list.current) return;
    const button = anchor.current, menu = list.current;
    function place() {
      const r = button.getBoundingClientRect(), gap=4;
      const below=innerHeight-r.bottom-8, above=r.top-8;
      const up = below < Math.min(menu.scrollHeight,180) && above > below;
      menu.style.maxHeight=Math.max(28,(up?above:below)-gap)+"px";
      menu.style.top=(up?Math.max(8,r.top-menu.offsetHeight-gap):r.bottom+gap)+"px";
      menu.style.left=Math.max(8,Math.min(r.left,innerWidth-menu.offsetWidth-8))+"px";
    }
    place();
    const selected=menu.querySelector<HTMLButtonElement>('[aria-selected="true"]');
    (selected??menu.querySelector<HTMLButtonElement>('[role="option"]'))?.focus({preventScroll:true});
    function outside(event:PointerEvent) { if (event.target instanceof Node && !button.contains(event.target) && !menu.contains(event.target)) setPicker(false); }
    function keys(event:KeyboardEvent) {
      if (event.isComposing || event.keyCode===229) return;
      if (event.key==="Escape") {event.preventDefault();event.stopPropagation();setPicker(false);button.focus();return;}
      if (!menu.contains(document.activeElement)) return;
      const rows=Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="option"]'));
      const current=rows.indexOf(document.activeElement as HTMLButtonElement);
      const index=event.key==="ArrowDown"?current+1:event.key==="ArrowUp"?current-1:event.key==="Home"?0:event.key==="End"?rows.length-1:null;
      if (index!==null && rows.length) {event.preventDefault();rows[(index+rows.length)%rows.length]?.focus();}
      if (event.key==="Tab") setPicker(false);
    }
    document.addEventListener("pointerdown",outside,true);document.addEventListener("keydown",keys,true);
    window.addEventListener("resize",place);document.addEventListener("scroll",place,true);
    return ()=>{document.removeEventListener("pointerdown",outside,true);document.removeEventListener("keydown",keys,true);window.removeEventListener("resize",place);document.removeEventListener("scroll",place,true);};
  }, [picker]);
  function selectFormat(next:Format) {setFormat(next);setPicker(false);setReceipt("");setError("");}
  const deckLabel = (filter: string) => filter ? deckDisplayLabel(filter, t) : t("全部复习卡片组", "All review decks");
  const deckOption = (name:string) => <button type="button" role="option" key={name} data-review-export-deck={name ? deckNameFromFilter(name) : ""}
    aria-selected={deck===name} onClick={()=>{
      setDeck(name);setPicker(false);setReceipt("");setError("");
      const target=!name&&names.length<=1 ? host.current?.querySelector<HTMLButtonElement>('[data-review-export-format][aria-pressed="true"]') : anchor.current;
      target?.focus({preventScroll:true});
    }}>
    <span>{deckLabel(name)}</span>{deck===name && <ExportGlyph kind="check" size={11}/>}
  </button>;
  async function exportFile() {
    if(!study||blocked||locked.current||useAexusStore.getState().dbPath!==dbPath)return;
    if(format==="pdf"){setPdf(true);return;}
    const db=dbPath,ext=extension(format);
    locked.current=true;setBusy(true);busyChanged(true);setReceipt("");setError("");
    try {
      const chooser={filters:[{name:ext.toUpperCase(),extensions:[ext]}]};
      let path=await save({...chooser,defaultPath:exportFilename(study.title,ext)});
      while(path&&alive.current&&useAexusStore.getState().dbPath===db&&!path.toLowerCase().endsWith("."+ext))
        path=await save({...chooser,defaultPath:path+"."+ext});
      if(!path||!alive.current||useAexusStore.getState().dbPath!==db)return;
      let result:string;
      if(isAnki) {
        // A different window may have renamed the deck while the save panel was open.
        if(deck && loadDecks) {
          const current=await loadDecks();
          if(!alive.current||useAexusStore.getState().dbPath!==db)return;
          setRechecked({load:loadDecks,names:current});
          if(!current.includes(deck))return;
        }
        const filterDeckName = deck ? deckNameFromFilter(deck) : null;
        const options:AnkiStudyExportOptions={deckName:filterDeckName || null,filterDeckName,rootNodeID:root||null,
          includeSchedulingProgress:progress,includeReviewHistory:progress,includeMediaImages:media,includeSourceCitationFooter:citation};
        result=format==="anki-opkg"?await api.exportOpenPackage(id,path,source,options):await api.exportReviewPackage(id,path,options);
      } else if(format==="md"||format==="opml"){
        const table=format==="md"?markdownOptions:opmlOptions;
        const options=Object.fromEntries(table.map(([key,,,fallback])=>[key,flags[format+"."+key]??fallback]));
        result=await invoke<string>("export_study_outline_configured",{studySetId:id,filePath:path,format:format==="md"?"markdown":"opml",
          rootNodeID:root||null,options:format==="md"?{...options,hierarchyStyle:hierarchy}:options});
      } else if(isPackage){
        await api.exportNotebookFile({studySetId:id,outputPath:path,includeDocuments:source,includeHistory:history});result=path;
      } else {
        const {workbook}=await api.getStudyWorkbook(id),active=workbook.metadata.activeSheetId;
        const sheet=workbook.sheets.find(s=>s.id===active||s.foreignID===active)??workbook.sheets[0];
        if(!sheet||!host.current)throw new Error(t("工作表不可用","No worksheet available"));
        if(format==="png"){
          const blob=await pngMap(sheet,host.current,transparent,workbook.resources);
          await writeFile(path,new Uint8Array(await blob.arrayBuffer()));
        } else {
          const svg=await api.encodeMindmapFile(workbook,sheet.id,"svg",false);
          await writeFile(path,new TextEncoder().encode(svg));
        }
        result=path;
      }
      if(!result)throw new Error(t("未返回导出文件路径","The exporter did not return a file path"));
      if(alive.current)setReceipt(result);
      else useAexusStore.getState().showToast(t("已导出至 ","Exported to ")+result);
    }catch(reason){if(alive.current)setError(String(reason));else useAexusStore.getState().showToast(String(reason));}
    finally{locked.current=false;if(alive.current){setBusy(false);busyChanged(false);}}
  }
  async function importFile() {
    if(locked.current)return;
    const origin=useAexusStore.getState().route,db=useAexusStore.getState().dbPath;
    locked.current=true;setBusy(true);busyChanged(true);setError("");setReceipt("");
    try {
      const picked=await open({multiple:false,title:t("导入备份、卡包或大纲","Import a backup, review deck or outline"),
        filters:[{name:t("备份、卡包与大纲","Backups, review packages and outlines"),extensions:importExtensions}]});
      const path=Array.isArray(picked)?picked[0]:picked;
      if(!path||!alive.current||useAexusStore.getState().dbPath!==db)return;
      const imported=await api.importNotebookFile(path);
      if(useAexusStore.getState().dbPath!==db)return;
      invalidateDocumentCovers(new Set(imported.kind==="document"?[imported.value.id]:imported.value.documentIDs));
      await useAexusStore.getState().refreshLibrary();
      const state=useAexusStore.getState();
      if(state.dbPath!==db)return;
      state.showToast(t("已导入：","Imported: ")+imported.value.title);
      if(alive.current&&state.route===origin){
        state.setRoute(imported.kind==="document"?{kind:"document",documentId:imported.value.id}:{kind:"study",studySetId:imported.value.id});
      }
    } catch(reason) {if(alive.current)setError(String(reason));else useAexusStore.getState().showToast(String(reason));}
    finally {locked.current=false;if(alive.current){setBusy(false);busyChanged(false);}}
  }
  const checkbox=(key:string,label:string,checked:boolean,change:(value:boolean)=>void,detail?:string)=>
    <label key={key} title={detail} className="rv-export-check"><span><input type="checkbox" aria-description={detail} checked={checked} onChange={event=>change(event.target.checked)}/>
      <ExportGlyph kind="check" size={9.5} lineWidth={1.5}/></span><span>{label}</span></label>;
  const select=(label:string,value:string,change:(value:string)=>void,options:ReactNode)=>
    <label className="rv-export-row"><span>{label}</span><span className="rv-export-select"><select value={value} onChange={event=>change(event.target.value)}>{options}</select><ExportGlyph kind="chevron" size={10}/></span></label>;
  const selectStudy=(value:string)=>{setID(value);setDeck("");setRoot("");setPicker(false);setReceipt("");setError("");};
  return <div ref={host} className="rv-export-config" data-review-export-config={format}>
    <header className="rv-export-header">
      <span className="rv-export-heading-icon"><ExportGlyph kind="share" size={15}/></span>
      <div><h2>{t("导出脑图、大纲与复习卡片","Export mind maps, outlines and review cards")}</h2>
        <label className="rv-export-study"><span>{t("当前学习集：","Current study set: ")}</span>
          <select data-review-export-study value={id} disabled={busy||!sets.length} aria-label={t("选择学习集","Choose study set")} onChange={event=>selectStudy(event.target.value)}>
            {sets.map(s=><option key={s.id} value={s.id}>{s.title}</option>)}
          </select></label>
      </div>
      <button type="button" className="rv-export-close" disabled={busy} onClick={onClose} aria-label={t("关闭","Close")}><ReaderGlyph kind="close" size={11}/></button>
    </header>
    <hr className="rv-export-divider"/>
    <fieldset disabled={busy}>
      <div className="rv-export-scroll">
        <div className="rv-export-formats" role="group" aria-label={t("导出格式","Export format")}>{formats.map(([ext,zh,en])=>
          <button type="button" data-review-export-format={ext} key={ext} aria-pressed={ext===format||(ext==="opkg"&&format==="marginpkg")} onClick={()=>selectFormat(ext)}>
            <span className="rv-export-format-icon"><FormatGlyph format={ext}/></span><span>{t(zh,en)} (.{extension(ext)})</span>
            {(ext===format||(ext==="opkg"&&format==="marginpkg"))&&<ExportGlyph kind="check" className="rv-export-format-check" size={11.5}/>}
          </button>)}</div>
        <section className="rv-export-settings" aria-label={t("导出设置","Export settings")}>
          <h3>{t("导出设置","Export settings")}</h3>
          {scoped&&study&&select(t("导出范围","Export scope"),root,setRoot,<><option value="">{t("全部卡片","All cards")}</option>
            {topics.map(node=><option value={node.id} key={node.id}>{node.title||node.id}</option>)}</>)}
          {format==="md"&&select(t("层级样式","Hierarchy style"),hierarchy,setHierarchy,<><option value="headingsAndBullets">{t("标题与列表","Headings and lists")}</option>
            <option value="pureIndentedOutline">{t("缩进大纲","Indented outline")}</option></>)}
          {(format==="md"||format==="opml")&&(format==="md"?markdownOptions:opmlOptions).map(([key,zh,en,fallback])=>
            checkbox(key,t(zh,en),flags[format+"."+key]??fallback,value=>setFlags(previous=>({...previous,[format+"."+key]:value}))))}
          {isAnki&&<>
            {!!decks?.error&&<p role="alert">{decks.error}</p>}
            {(names.length>1||deck)&&<div className="rv-export-decks">
              <span className="rv-export-deck-label">{t("复习卡片组","Review decks")}</span>
              <button ref={anchor} type="button" data-review-export-decks aria-label={t("复习卡片组","Review decks")+": "+deckLabel(deck)}
                aria-haspopup="listbox" aria-expanded={picker} aria-invalid={unavailableDeck} disabled={!available} onClick={()=>setPicker(!picker)}><span>{deckLabel(deck)}</span><ExportGlyph kind="chevron" size={10}/></button>
              {picker&&<div ref={list} role="listbox" data-review-export-deck-list aria-label={t("复习卡片组","Review decks")}>
                {deckOption("")}<hr aria-hidden="true"/>{names.map(deckOption)}
              </div>}
            </div>}
            {unavailableDeck&&<p role="alert">{t("所选复习卡片组已不可用，请重新选择导出卡组。","The selected review deck is no longer available. Choose a deck again.")}</p>}
            {checkbox("progress",t("保留复习调度间隔与记忆记录","Keep scheduling intervals and review history"),progress,setProgress)}
            {checkbox("media",t("打包摘录截图与卡片图片到 .apkg 媒体库","Package excerpt and card images in the .apkg media library"),media,setMedia)}
            {checkbox("citation",t("包含来源文档与页码","Include source documents and page numbers"),citation,setCitation)}
            {checkbox("anki-package",t("同时封装为开放学习包 (.opkg，完整学习集 + 按范围导出 Anki)","Package the complete study set and scoped Anki cards as .opkg"),format==="anki-opkg",value=>selectFormat(value?"anki-opkg":"apkg"))}
            {format==="anki-opkg"&&checkbox("package-source",t("学习包包含关联的原始文档","Include linked source documents in the learning package"),source,setSource,
              t("包含原始文档时也会打包学习集历史版本。","Including source documents also packages the study set’s version history."))}
          </>}
          {isPackage&&<>
            {select(t("备份格式","Backup format"),format,value=>selectFormat(value==="marginpkg"?"marginpkg":"opkg"),<>
              <option value="opkg">{t("学习集交换包","Study exchange package")} (.opkg)</option>
              <option value="marginpkg">{t("原生笔记包","Native notebook package")} (.marginpkg)</option></>)}
            {checkbox("source",t("包含原始文档","Include source documents"),source,setSource)}
            {checkbox("history",t("包含版本历史","Include version history"),history,setHistory)}</>}
          {format==="png"&&checkbox("transparent",t("透明背景","Transparent background"),transparent,setTransparent)}
          {book?.error&&scoped&&<p role="alert">{book.error}</p>}
        </section>
        {error&&<p role="alert">{error}</p>}{receipt&&<output>{t("已导出至 ","Exported to ")}{receipt}</output>}
      </div>
      <footer className="rv-export-footer">
        <button type="button" className="rv-export-import" onClick={()=>void importFile()}><ExportGlyph kind="import" size={13}/>{t("导入备份或大纲…","Import backup or outline…")}</button>
        <button type="button" className="rv-primary" disabled={blocked} onClick={()=>void exportFile()}>
          <ExportGlyph kind="share" size={13}/>{format==="pdf"?t("选择 PDF 与页面…","Choose PDF and pages…"):t("导出…","Export…")}
        </button>
      </footer>
    </fieldset>
    {pdf&&study&&<DocumentPdfExport documents={linked} activeDocumentId={study.activeDocumentID} studySetId={id} onClose={()=>setPdf(false)}/>}
  </div>;
}
