import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowDownUp, BookOpen, Check, ChevronsDownUp, ChevronsUpDown, Circle, CircleCheck, Clock, ListTree, MoreHorizontal, Palette, SlidersHorizontal } from "lucide-react";
import { api } from "../../api/tauri";
import { useText } from "../../store/i18n";
import { useAexusStore } from "../../store/useAexusStore";
import { shortcutKeyLabel } from "../common/ShortcutCatalog";
import { StandaloneOwnerContext } from "../../store/standaloneOwner";
import { HIGHLIGHT_PALETTE, type Excerpt, type Sheet } from "../../types/aexus";
import { rawDetail } from "../study/StudyCardModel";
import { excerptIndex, matches } from "./MapFilter";
import { sourcesFor } from "./SourceMerge";
import { entries, type Entry } from "./workbookEditing";
import "./OutlineStudyPanels.css";

export type OutlinePanel = "outline-filter-panel" | "outline-sort-panel" | "outline-expand-level-panel" | "outline-more-panel" | "outline-batch-color-panel";
type Sort = "manualOrder" | "documentPage" | "colorGroup" | "updatedTime";
type Rule = Parameters<typeof matches>[1];
const empty: Rule = {tags:[],documents:[],colors:[],withComments:false,withCloze:false};
const colorNames = ["Light Yellow","Mint Green","Sky Blue","Cherry Pink","Lemon Yellow","Bright Green","Glacier Cyan","Scarlet","Amber Orange","Forest Green","Royal Blue","Carmine","Ivory","Silver Gray","Slate Gray","Lilac"];
export type OutlineEntry = Entry & {sheetId:string; key:string; ancestorOnly:boolean};
const itemKey = (sheet:string,id:string) => JSON.stringify([sheet,id]);

function ranked(sheet: Sheet, focus: string | null | undefined, sort:Sort, index:ReturnType<typeof excerptIndex>) {
  const rows = entries(sheet), byId = new Map(rows.map(row=>[row.topic.id,row]));
  const values = new Map<string,number>(), sourceText = new Map<string,string>();
  for (const {topic} of rows) {
    const detail = rawDetail(topic), sources = sourcesFor(topic);
    const known = new Map<string,Excerpt>();
    for (const source of sources) {
      const id = source.extras.aexusExcerptID;
      if (typeof id === "string") { const ex = index.byId.get(id.toLowerCase()); if(ex)known.set(ex.id,ex); }
    }
    for (const alias of [topic.id,topic.foreignID,topic.extras["aexus.margin.legacyNodeID"]])
      if(typeof alias==="string")for(const ex of index.byNode.get(alias.toLowerCase())??[])known.set(ex.id,ex);
    const primary = known.values().next().value as Excerpt | undefined;
    sourceText.set(topic.id,[...known.values()].map(ex=>[ex.text,ex.ocrText,ex.commentText].filter(Boolean).join(" ")).join(" "));
    const page = sources[0]?.extras.aexusPageIndex ?? detail.pageIndex ?? primary?.pageIndex;
    const fill = topic.style.fill?.toUpperCase();
    const color=HIGHLIGHT_PALETTE.find(sw=>sw.base===fill || sw.cardHeader===fill)?.index ??
      topic.extras.aexusColorIndex ?? detail.colorIndex ?? primary?.colorIndex;
    const time = detail.createdAt ?? topic.extras.createdAt ?? primary?.createdAt;
    const value=sort==="documentPage"?page:sort==="colorGroup"?(color??0):sort==="updatedTime"?
      (typeof time==="string"?Date.parse(time):time):0;
    values.set(topic.id,typeof value==="number"&&Number.isFinite(value)?value:Infinity);
  }
  const sorted = (ids:string[]) => sort==="manualOrder"?ids:ids.sort((a,b)=>{
    const av=values.get(a)??Infinity,bv=values.get(b)??Infinity;
    return av===bv?0:av<bv?-1:1;
  });
  const focusRow=focus?byId.get(focus):undefined;
  const roots=focusRow?[focusRow.topic.id]:sorted(rows.filter(r=>!r.parent).map(r=>r.topic.id));
  const stack=roots.reverse().map(id=>({id,depth:0})),seen=new Set<string>(),ordered:OutlineEntry[]=[];
  while(stack.length) {
    const {id,depth}=stack.pop()!,row=byId.get(id);
    if(!row||seen.has(id))continue;
    seen.add(id);
    ordered.push({...row,parent:depth===0?null:row.parent,depth,sheetId:sheet.id,key:itemKey(sheet.id,id),ancestorOnly:false});
    for(const child of sorted(row.topic.children.map(c=>c.id)).reverse())stack.push({id:child,depth:depth+1});
  }
  return {ordered,sourceText};
}

export function useOutlineStudy(sheet:Sheet,allSheets:Sheet[]|undefined,study:string|undefined,focusId:string|null|undefined,query:string,clearQuery:()=>void,
  displaySheet?:Sheet,editingID?:string) {
  const [open,setOpen]=useState<OutlinePanel|null>(null),[sort,setSort]=useState<Sort>("manualOrder");
  const [whole,setWhole]=useState(false),[criteria,setCriteria]=useState<Rule>(empty);
  const [loaded,setLoaded]=useState<{study:string;items:Excerpt[]}|null>(null),[error,setError]=useState(""),[pending,setPending]=useState(false),[retry,setRetry]=useState(0);
  const docs=useAexusStore(s=>s.documents),studies=useAexusStore(s=>s.studySets);
  const term=query.trim().toLocaleLowerCase(),active=!!(criteria.tags.length||criteria.documents.length||criteria.colors.length||criteria.withCloze||criteria.withComments);
  const needsSource=!!study&&(open==="outline-filter-panel"||active||!!term||sort!=="manualOrder");
  useEffect(()=>{
    if(!study||!needsSource){setPending(false);return;}
    let live=true;setPending(true);setError("");
    api.listExcerpts(study).then(items=>{if(live)setLoaded({study,items});}).catch(e=>{if(live)setError(String(e));})
      .finally(()=>{if(live)setPending(false);});
    return ()=>{live=false;};
  },[study,needsSource,retry,sheet]);
  const index=useMemo(()=>excerptIndex(loaded?.study===study&&loaded?loaded.items:[]),[loaded,study]);
  const available = useMemo(()=>allSheets?.length?allSheets:[sheet],[allSheets,sheet]);
  const tags=useMemo(()=>{
    const totals=new Map<string,number>();
    for(const s of available)for(const {topic} of entries(s))for(const label of topic.labels){
      const tag=label.replace(/^#/,"").trim(); if(tag)totals.set(tag,(totals.get(tag)??0)+1);
    }
    return [...totals].sort(([a],[b])=>a.localeCompare(b,undefined,{numeric:true}));
  },[available]);
  const mounted=useMemo(()=>{
    const linked = new Set(studies.find(s=>s.id===study)?.documentIDs.map(id=>id.toLowerCase())??[]);
    if(!study)for(const s of available)for(const {topic} of entries(s))for(const source of sourcesFor(topic)){
      const id=source.extras.aexusDocumentID;if(typeof id==="string")linked.add(id.toLowerCase());
    }
    return docs.filter(d=>!d.isTrashed && linked.has(d.id.toLowerCase()));
  },[available,study,studies,docs]);
  // Only the active sheet has a host projection. Keep scope and the source tree intact for edits.
  const displayed=useMemo(()=>displaySheet?.id===sheet.id?
    new Map(entries(displaySheet).map(({topic})=>[topic.id,topic])):null,[displaySheet,sheet.id]);
  const groups=useMemo(()=>(whole?available:[sheet]).map(s=>{
    const focus=whole||!focusId||(displayed&&!displayed.has(focusId))?null:focusId;
    const group=ranked(s,focus,sort,index);
    // Inserting a sibling or parent of the focused root can start editing outside that branch.
    return focus&&editingID&&!group.ordered.some(row=>row.topic.id===editingID)?ranked(s,null,sort,index):group;
  }),[available,sheet,whole,focusId,sort,index,displayed,editingID]);
  const projected=useMemo(()=>{
    const filtered:OutlineEntry[]=[],scope:OutlineEntry[]=[];
    let hiddenEdit=false;
    for(const {ordered,sourceText} of groups) {
      for(const row of ordered)scope.push(row);
      const current=ordered[0]?.sheetId===sheet.id,view=current?displayed:null;
      const visible=new Set<string>(),direct=new Set<string>(),hidden=new Set<string>();
      // Preserve the keyed editor and its ancestor path while the host clears a filter,
      // even if the original sheet has a collapsed ancestor.
      const editingPath=new Set<string>();
      if(current&&editingID)editingPath.add(editingID);
      for(let i=ordered.length-1;i>=0;i--){
        const {topic,parent}=ordered[i],editing=editingPath.has(topic.id);
        if(view&&!view.has(topic.id)){
          if(!editing)continue;
          hiddenEdit=true;
        }
        if(editing&&parent)editingPath.add(parent.id);
        const hit=(!active||matches(topic,criteria,index))&&(!term||
          [topic.title,topic.notes,topic.link,...topic.labels,...topic.markers,topic.callout,topic.equation,sourceText.get(topic.id)]
            .some(value=>typeof value==="string"&&value.toLocaleLowerCase().includes(term)));
        if(hit||editing)visible.add(topic.id);
        if(hit)direct.add(topic.id);
        if(parent&&visible.has(topic.id))visible.add(parent.id);
      }
      for(const row of ordered){
        const id=row.topic.id;
        if(!view&&!term&&!active&&row.parent&&(row.parent.collapsed||hidden.has(row.parent.id)))hidden.add(id);
        if(visible.has(id)&&(!hidden.has(id)||editingPath.has(id)))
          filtered.push({...row,topic:view?.get(id)??row.topic,ancestorOnly:!direct.has(id)});
      }
    }
    return {filtered,scope,hiddenEdit};
  },[groups,term,active,criteria,index,sheet.id,displayed,editingID]);
  return {open,setOpen,sort,setSort,whole,setWhole,criteria,setCriteria,active,pending:pending||!!(needsSource&&loaded?.study!==study&&!error),error,retry:()=>setRetry(i=>i+1),
    hasQuery:!!term,reset:()=>{setWhole(false);setCriteria(empty);clearQuery();},mounted,tags,...projected};
}
type Model=ReturnType<typeof useOutlineStudy>;
const labels = {
  "outline-filter-panel":["大纲筛选","Outline filters",SlidersHorizontal],
  "outline-sort-panel":["大纲排列方式","Outline sort order",ArrowDownUp],
  "outline-expand-level-panel":["大纲展开层级","Outline expansion level",ListTree],
  "outline-more-panel":["更多大纲操作","More outline actions",MoreHorizontal],
  "outline-batch-color-panel":["更改选中卡片颜色","Change selected card colors",Palette],
} as const;
export function OutlinePanelButton({name,model,disabled=false}:{name:OutlinePanel;model:Model;disabled?:boolean}) {
  const t=useText(),[zh,en,Icon]=labels[name],label=t(zh,en);
  return <button type="button" className="os-tool" aria-label={label} title={label} data-outline-open={name} disabled={disabled}
    aria-haspopup="dialog" aria-expanded={model.open===name} aria-pressed={name==="outline-filter-panel"&&model.active?true:undefined}
    onClick={()=>model.setOpen(model.open===name?null:name)}><Icon size={15}/></button>;
}

interface PanelActions {
  changeDepth:(level:number)=>void;
  more:(action:"sibling"|"child"|"indent"|"outdent"|"all"|"recall"|"details")=>void;
  batch:(index:number)=>void;
  canEdit:boolean;
  canIndent:boolean;
  canOutdent:boolean;
  hasRows:boolean;
  recall:boolean;
  hasDetails:boolean;
}
export function OutlineStudyPanels({model:m,actions:a}:{model:Model;actions:PanelActions}) {
  const t=useText(),box=useRef<HTMLDivElement>(null),scope=useContext(StandaloneOwnerContext);
  const name=m.open;
  useEffect(()=>{
    if(!name)return;
    const node=box.current,container=node?.closest(".mm-outline-detail");
    if(!node||!container||scope?.active()===false)return;
    const trigger=container.querySelector<HTMLButtonElement>('[data-outline-open="'+name+'"]');
    node.focus({preventScroll:true});
    const close=(e:PointerEvent)=>{
      if(scope?.active()===false||!(e.target instanceof Element)||node.contains(e.target)||container.contains(e.target)&&e.target.closest("[data-outline-open]"))return;
      m.setOpen(null);
    };
    document.addEventListener("pointerdown",close,true);
    return ()=>{document.removeEventListener("pointerdown",close,true);if(scope?.active()!==false&&document.activeElement===document.body&&trigger?.isConnected)trigger.focus({preventScroll:true});};
  },[name,scope,m.setOpen]);
  useLayoutEffect(()=>{
    const node=box.current,host=node?.closest<HTMLElement>(".mm-outline-detail");
    if(!name||!node||!host)return;
    const trigger=host.querySelector<HTMLElement>('[data-outline-open="'+name+'"]');
    if(!trigger)return;
    const place=()=>{
      const root=host.getBoundingClientRect(),anchor=trigger.getBoundingClientRect();
      node.style.setProperty("--outline-pop-top",Math.max(0,anchor.bottom-root.top+3)+"px");
      node.style.setProperty("--outline-pop-left",Math.max(5,Math.min(anchor.left-root.left,root.width-node.offsetWidth-6))+"px");
    };
    place();
    const resize=new ResizeObserver(place);resize.observe(host);resize.observe(trigger);
    return ()=>resize.disconnect();
  },[name]);
  if(!name)return null;
  const title=t(labels[name][0],labels[name][1]);
  const choose=(action:()=>void)=>{m.setOpen(null);action();};
  const row=(label:string,action:()=>void,icon?:ReactNode,checked?:boolean,disabled=false)=>(
    <button key={label} type="button" className="os-row" aria-pressed={checked} disabled={disabled} onClick={()=>choose(action)}>
      {icon}<span>{label}</span>{checked&&<Check size={12}/>}</button>
  );
  const opt=(id:string,label:string,checked:boolean,act:()=>void,count?:number,color?:string)=>(
    <button key={id} type="button" className="os-option" role="checkbox" aria-checked={checked} onClick={act}>
      {checked?<CircleCheck size={15}/>:<Circle size={15}/>}
      {color&&<i style={{background:color}}/>}<span>{label}</span>{count!==undefined&&<small>{count}</small>}</button>
  );
  const toggled=<T,>(items:T[],value:T)=>items.includes(value)?items.filter(v=>v!==value):[...items,value];
  const collapse=<>{row(t("全部展开","Expand all"),()=>a.changeDepth(0),<ChevronsUpDown size={13}/>,undefined,!a.canEdit)}
    {row(t("全部折叠","Collapse all"),()=>a.changeDepth(-1),<ChevronsDownUp size={13}/>,undefined,!a.canEdit)}</>;
  return <div ref={box} role="dialog" aria-label={title} tabIndex={-1} className="os-popover" data-outline-panel={name}
    data-map-study-scene={name} data-scene-element={name} data-outline-ready={name==="outline-filter-panel"&&m.pending?"loading":name==="outline-filter-panel"&&m.error?"error":"ready"}
    onKeyDown={e=>{if(e.key==="Escape"&&!e.nativeEvent.isComposing){e.stopPropagation();e.preventDefault();m.setOpen(null);}}}>
    {name==="outline-filter-panel"&&<><header><strong>{title}</strong><button type="button" disabled={!m.active&&!m.whole&&!m.hasQuery} onClick={m.reset}>{t("重置","Reset")}</button></header>
      <div className="os-scroll"><h4>{t("筛选范围","Filter scope")}</h4>
        {opt("focus",t("焦点分支","Focused branch"),!m.whole,()=>m.setWhole(false))}
        {opt("whole",t("整个学习集","Entire study set"),m.whole,()=>m.setWhole(true))}
        {m.tags.length>0&&<><h4>{t("标签","Tags")}</h4>{m.tags.map(([tag,count])=>opt(tag,"#"+tag,m.criteria.tags.includes(tag),
          ()=>m.setCriteria(c=>({...c,tags:toggled(c.tags,tag)})),count))}</>}
        {m.mounted.length>0&&<><h4>{t("文档","Documents")}</h4>{m.mounted.map(d=>{const id=d.id.toLowerCase();return opt(id,d.title,m.criteria.documents.includes(id),
          ()=>m.setCriteria(c=>({...c,documents:toggled(c.documents,id)})));})}</>}
        <h4>{t("颜色","Colors")}</h4>{HIGHLIGHT_PALETTE.map(sw=>opt("color"+sw.index,t(sw.name,colorNames[sw.index]),m.criteria.colors.includes(sw.index),
          ()=>m.setCriteria(c=>({...c,colors:toggled(c.colors,sw.index)})),undefined,sw.base))}
        <h4>{t("内容","Content")}</h4>
        {opt("comments",t("含有批注","With comments"),m.criteria.withComments,()=>m.setCriteria(c=>({...c,withComments:!c.withComments})))}
        {opt("cloze",t("含有挖空","With cloze deletions"),m.criteria.withCloze,()=>m.setCriteria(c=>({...c,withCloze:!c.withCloze})))}
        {m.pending&&<p role="status">{t("正在读取摘录…","Loading excerpts…")}</p>}
        {m.error&&<p role="alert">{m.error} <button type="button" onClick={m.retry}>{t("重试","Retry")}</button></p>}
      </div></>}
    {(name==="outline-sort-panel"||name==="outline-expand-level-panel")&&<>
      <h4>{title}</h4>{collapse}<hr/>
      {name==="outline-expand-level-panel"?[1,2,3,4].map(i=>row(t("展开到层级 "+i,"Expand to level "+i),()=>a.changeDepth(i),<ListTree size={13}/>,undefined,!a.canEdit)):
        ([["manualOrder","大纲顺序","Outline order",ListTree],["documentPage","以文档页排序","Document page",BookOpen],
          ["colorGroup","以颜色排序","Color",Palette],["updatedTime","以日期排序","Creation date",Clock]] as const)
        .map(([value,zh,en,Icon])=>row(t(zh,en),()=>m.setSort(value),<Icon size={13}/>,m.sort===value))}</>}
    {name==="outline-more-panel"&&<>
      {row(t("新建同级卡片","New sibling card"),()=>a.more("sibling"),undefined,undefined,!a.canEdit)}
      {row(t("新建子卡片","New child card"),()=>a.more("child"),undefined,undefined,!a.canEdit)}
      <hr/>{row(t("增加缩进 (Tab)","Indent (Tab)"),()=>a.more("indent"),undefined,undefined,!a.canIndent)}
      {row(t("减少缩进","Outdent")+" ("+shortcutKeyLabel("Shift+Tab", useAexusStore.getState().platform==="macos")+")",()=>a.more("outdent"),undefined,undefined,!a.canOutdent)}
      {row(t("按层级展开…","Expand by level…"),()=>m.setOpen("outline-expand-level-panel"),undefined,undefined,!a.hasRows)}
      <hr/>{collapse}
      {row(t("选择全部","Select all")+" ("+shortcutKeyLabel("Mod+A", useAexusStore.getState().platform==="macos")+")",()=>a.more("all"),undefined,undefined,!a.hasRows)}
      <hr/>{row(a.recall?t("关闭回忆遮挡","Disable recall mask"):t("开启回忆遮挡","Enable recall mask"),()=>a.more("recall"),undefined,a.recall)}
      {row(a.hasDetails?t("收起卡片详情","Close card details"):t("打开卡片详情","Open card details"),()=>a.more("details"),undefined,a.hasDetails,!a.hasRows)}</>}
    {name==="outline-batch-color-panel"&&<div className="os-swatches">{HIGHLIGHT_PALETTE.map(sw=><button type="button" key={sw.index}
      aria-label={t(sw.name,colorNames[sw.index])} title={t(sw.name,colorNames[sw.index])} data-color-index={sw.index}
      onClick={()=>choose(()=>a.batch(sw.index))}><i style={{background:sw.base}}/></button>)}</div>}
  </div>;
}
