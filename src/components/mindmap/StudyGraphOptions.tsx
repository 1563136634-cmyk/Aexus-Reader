import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, Check, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, CircleDot, EyeOff, GitBranch,
  Grid2X2, Layers, LayoutGrid, ListTree, MoreHorizontal, Network, Pencil, Plus, SquarePlus, Workflow, X, type LucideIcon } from "lucide-react";
import { useAexusStore } from "../../store/useAexusStore";
import { useText } from "../../store/i18n";
import type { Sheet, Workbook } from "../../types/aexus";
import { childSheetPlan } from "./MapChildSheet";
import { collapseStudyBranches, createStudyCard, graphOwners, mainGraphSheet, restoreStudyBranch,
  type GraphOwner, type StudyGraphPlan } from "./StudyGraphScope";
import { entries } from "./workbookEditing";
import "./StudyGraphOptions.css";

export type { StudyGraphPlan } from "./StudyGraphScope";
export type StudyGraphPanel="mindmap-options-panel"|"mindmap-style-panel"|"mindmap-hierarchy-panel"|"mindmap-hierarchy-row-options-panel";
export type StudyGraphLayoutStyle="treeRight"|"framework"|"treeDown"|"radial"|"freeform";
type Effect=void|boolean|Promise<void|boolean>;
interface Props {
  panel:StudyGraphPanel; workbook:Workbook; sheet:Sheet; selectedIds:string[]; grid:boolean; mode:string;
  workspaceHost?:RefObject<HTMLDivElement|null>;
  layoutStyle?:string; cardOpen:boolean; focusedBranch?:boolean; onExitFocus?():Effect;
  onClose():void; onPanel:(panel:StudyGraphPanel)=>void;
  onApply:(expected:Workbook,plan:StudyGraphPlan)=>Effect;
  onNavigate:(sheetId:string,topicId:string)=>Effect;
  onEditCard:(sheetId:string,topicId:string)=>Effect; onCloseCard():Effect;
  onOutline():Effect; onStyle():void; onLayout:(style:StudyGraphLayoutStyle)=>Effect;
  onOrganize():Effect; onGrid():Effect;
}

const layouts:[StudyGraphLayoutStyle,string,string,LucideIcon][]=[
  ["treeRight","经典脑图","Classic tree",GitBranch],["framework","框架模式","Framework",Layers],
  ["treeDown","组织架构树","Organization chart",Network],["radial","发散导图","Radial map",CircleDot],
  ["freeform","自由排布","Freeform",LayoutGrid]
];
function fallbackLayout(sheet:Sheet):StudyGraphLayoutStyle|undefined {
  if(sheet.options.freePosition)return "freeform";
  if(sheet.skeleton==="tree")return "treeRight";
  if(sheet.skeleton==="logic")return "framework";
  if(sheet.skeleton==="organization")return "treeDown";
  if(sheet.skeleton==="mindmap")return "radial";
}

const options:StudyGraphPanel="mindmap-options-panel",style:StudyGraphPanel="mindmap-style-panel",
  hierarchy:StudyGraphPanel="mindmap-hierarchy-panel",rowOptions:StudyGraphPanel="mindmap-hierarchy-row-options-panel";

export function StudyGraphOptions(props:Props) {
  const {panel,sheet,workbook,selectedIds}=props,t=useText();
  const root=useRef<HTMLElement>(null),latest=useRef(props);
  latest.current=props;
  const [rowChoice,setRowChoice]=useState<string|null>(null);
  const [error,setError]=useState(""),[busy,setBusy]=useState(false);
  const inFlight=useRef(false),mounted=useRef(false);
  const recall=useAexusStore(s=>s.settings["excerpt.recall-mask"]==="true");
  const owners=useMemo(()=>graphOwners(workbook),[workbook]);
  const main=useMemo(()=>mainGraphSheet(workbook,sheet,owners),[workbook,sheet,owners]);
  const activeOwner=owners.find(o=>o.child.id===sheet.id);
  const rows=useMemo(()=>entries(sheet),[sheet]);
  const selected=rows.find(r=>selectedIds.includes(r.topic.id))?.topic;
  const branches=rows.filter(r=>r.topic.children.length),expand=branches.some(r=>r.topic.collapsed);
  const chosenOwner=rowChoice===null?activeOwner??owners.find(o=>selectedIds.includes(o.topic.id))??owners[0]:owners.find(o=>o.topic.id===rowChoice);
  const mainRow=rowChoice==="main";
  const effectiveStyle=layouts.some(([id])=>id===props.layoutStyle)?props.layoutStyle:fallbackLayout(sheet);
  const convertible=selected&&(!activeOwner||activeOwner.child.root!==selected)&&!owners.some(o=>o.topic.id===selected.id);
  const realRow=panel!==rowOptions||!!chosenOwner&&!mainRow;
  useLayoutEffect(()=>{mounted.current=true;return()=>{mounted.current=false;};},[]);
  useLayoutEffect(()=>{
    const el=root.current,host=props.workspaceHost?.current??el?.closest<HTMLElement>(".mm-workspace");
    if(!el||!host)return;
    // The transient menu item is gone when its panel mounts. Anchor and return focus to More.
    const trigger=host.querySelector<HTMLButtonElement>('[data-study-graph-trigger="more"]');
    const place=()=>{
      const a=(trigger??host.querySelector(".mm-bar")??host).getBoundingClientRect();
      const b=el.getBoundingClientRect(),bounds=host.getBoundingClientRect();
      const left=Math.max(4,Math.min(a.right-b.width,bounds.right-b.width-4,window.innerWidth-b.width-4));
      const preferred=a.bottom+4;
      el.style.left=left+"px";
      el.style.top=Math.max(4,Math.min(preferred,window.innerHeight-b.height-4))+"px";
    };
    place();
    const resize=new ResizeObserver(place);resize.observe(el);resize.observe(host);
    window.addEventListener("resize",place);window.addEventListener("scroll",place,true);
    el.focus({preventScroll:true});
    return ()=>{
      resize.disconnect();window.removeEventListener("resize",place);window.removeEventListener("scroll",place,true);
      if(el.contains(el.ownerDocument.activeElement)&&trigger?.isConnected)trigger.focus({preventScroll:true});
    };
  },[panel]);
  useEffect(()=>{
    setError("");
    if(panel!==rowOptions)setRowChoice(null);
    const dismiss=(e:PointerEvent)=>{
      const el=root.current;
      if(!el?.getClientRects().length||!(e.target instanceof Element)||el.contains(e.target)||e.target.closest("[data-study-graph-trigger]")||inFlight.current)return;
      latest.current.onClose();
    };
    document.addEventListener("pointerdown",dismiss,true);
    return()=>document.removeEventListener("pointerdown",dismiss,true);
  },[panel]);

  async function run(fn:()=>Effect) {
    if(inFlight.current)return;
    inFlight.current=true;setBusy(true);setError("");
    try{
      if(await fn()===false)throw new Error(t("工作簿已改变，未应用操作。","The workbook changed and the action could not be applied."));
      if(mounted.current&&latest.current.panel===panel)latest.current.onClose();
    }catch(e){if(mounted.current)setError(e instanceof Error?e.message:String(e));}
    finally{inFlight.current=false;if(mounted.current)setBusy(false);}
  }
  const apply=(plan:StudyGraphPlan)=>props.onApply(workbook,plan);
  const visit=(s:Sheet,id=s.root.id)=>props.onNavigate(s.id,id);
  function openRow(owner?:GraphOwner){
    setRowChoice(owner?.topic.id??"main");
    props.onPanel(rowOptions);
  }
  const item=(Icon:LucideIcon,zh:string,en:string,fn:()=>Effect,disabled=false,disclosure=false,checked?:boolean)=>
    <button type="button" className="sgo-command" disabled={busy||disabled} aria-pressed={checked}
      onClick={()=>{if(disclosure){fn();}else void run(fn);}}>
      <Icon size={16}/><span>{t(zh,en)}</span>{disclosure?<ChevronRight size={11}/>:checked?<Check size={12}/>:null}
    </button>;
  const title=panel===options?t("脑图选项","Map options"):panel===style?t("脑图排布","Map layout"):
    panel===hierarchy?t("脑图层级","Map hierarchy"):t("层级操作","Map actions");
  const row=(s:Sheet,label:string,owner?:GraphOwner)=><div className="sgo-hierarchy-row" key={s.id}
    data-owner-id={owner?.topic.id} data-sheet-id={s.id}>
    <button type="button" aria-current={s.id===sheet.id?"page":undefined} disabled={busy} onClick={()=>void run(()=>visit(s))}>
      {owner&&<GitBranch size={17}/>}<span>{label}</span></button>
    <button type="button" disabled={busy} title={t("脑图操作","Map actions")} aria-label={label+" · "+t("操作","Actions")}
      onClick={()=>openRow(owner)}><MoreHorizontal size={15}/></button></div>;

  return createPortal(<section ref={root} role="dialog" aria-label={title} aria-busy={busy} tabIndex={-1} className={"sgo-panel "+(panel===hierarchy?"sgo-hierarchy":panel===rowOptions?"sgo-row-options":"")}
    data-map-study-scene={realRow?panel:undefined} data-study-graph-panel={panel} data-owner-id={panel===rowOptions&&!mainRow?chosenOwner?.topic.id:undefined}
    onKeyDown={e=>{
      if(e.nativeEvent.isComposing||inFlight.current)return;
      if(e.key==="Escape"){e.preventDefault();e.stopPropagation();props.onClose();return;}
      if(e.key!=="ArrowDown"&&e.key!=="ArrowUp")return;
      const buttons=[...e.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
      if(!buttons.length)return;
      e.preventDefault();
      const current=buttons.indexOf(document.activeElement as HTMLButtonElement);
      const next=current<0?(e.key==="ArrowDown"?0:buttons.length-1):current+(e.key==="ArrowDown"?1:-1);
      buttons[(next+buttons.length)%buttons.length]?.focus();
    }}>
    {panel!==rowOptions&&<header>
      {panel===style?<button type="button" disabled={busy} aria-label={t("返回脑图选项","Back to map options")} onClick={()=>props.onPanel(options)}><ChevronLeft size={14}/></button>:
        panel===hierarchy?<button type="button" disabled={busy} aria-label={t("新建子脑图","New child map")} onClick={()=>void run(()=>apply(createStudyCard(workbook,sheet,null,t("新建子脑图","New child map"),true)))}><Plus size={18}/></button>:<i/>}
      <strong>{title}</strong>{panel===hierarchy?<i/>:<button type="button" disabled={busy} aria-label={t("关闭","Close")} onClick={props.onClose}><X size={12}/></button>}
    </header>}
    {error&&<p role="alert">{error}</p>}
    {panel===options&&<>
      {item(SquarePlus,"新建卡片","New card",async()=>{
        const plan=createStudyCard(workbook,sheet,selected?.id??null,selected?t("新建子卡片","New child card"):t("新主题卡片","New topic card"),false);
        if(await apply(plan)===false)return false;
        return props.onEditCard(plan.sheetId,plan.ids[0]);
      })}
      {convertible&&selected&&item(GitBranch,"转为子脑图","Convert to child map",()=>apply(childSheetPlan(workbook,sheet,selected.id)))}
      {item(Pencil,props.cardOpen?"关闭卡片详情":"编辑卡片",props.cardOpen?"Close card details":"Edit card",
        ()=>props.cardOpen?props.onCloseCard():props.onEditCard(sheet.id,(selected??sheet.root).id))}
      {item(ListTree,props.mode==="outline"?"显示脑图":"显示大纲",props.mode==="outline"?"Show map":"Show outline",props.onOutline)}
      <hr/>
      {item(Workflow,"脑图排布","Map layout",props.onStyle,false,true)}
      {item(Network,"自动整理当前脑图","Arrange current map",props.onOrganize)}
      {item(expand?ChevronDown:ChevronUp,expand?"展开全部分支":"收起全部分支",expand?"Expand all branches":"Collapse all branches",
        ()=>apply(collapseStudyBranches(workbook,sheet,!expand,selectedIds)),branches.length===0)}
      {item(EyeOff,recall?"关闭回忆遮挡":"开启回忆遮挡",recall?"Disable recall mask":"Enable recall mask",
        ()=>useAexusStore.getState().setSetting("excerpt.recall-mask",String(!recall)))}
      {item(Grid2X2,props.grid?"隐藏画布网格":"显示画布网格",props.grid?"Hide canvas grid":"Show canvas grid",props.onGrid)}
      {(activeOwner||props.focusedBranch&&props.onExitFocus)&&<><hr/>{item(ChevronLeft,"返回上级脑图","Return to parent map",
        ()=>props.focusedBranch&&props.onExitFocus?props.onExitFocus():activeOwner&&visit(activeOwner.parent,activeOwner.topic.id))}</>}
      {activeOwner&&item(GitBranch,"恢复为分支","Restore as branch",()=>apply(restoreStudyBranch(workbook,activeOwner)))}
    </>}
    {panel===style&&layouts.map(([id,zh,en,Icon])=><div key={id}>{item(Icon,zh,en,()=>props.onLayout(id),false,false,effectiveStyle===id)}</div>)}
    {panel===hierarchy&&<div className="sgo-hierarchy-list">{row(main,t("主脑图","Main map"))}
      {owners.map(owner=>row(owner.child,owner.topic.title||t("子脑图","Child map"),owner))}</div>}
    {panel===rowOptions&&(mainRow?item(GitBranch,"返回主脑图","Return to main map",()=>visit(main)):
      chosenOwner?<>{item(GitBranch,"进入子脑图","Open child map",()=>visit(chosenOwner.child))}
        {item(Pencil,"编辑卡片","Edit card",()=>props.onEditCard(chosenOwner.parent.id,chosenOwner.topic.id))}
        {item(ArrowLeft,"返回上级脑图","Return to parent map",()=>visit(chosenOwner.parent,chosenOwner.topic.id))}<hr/>
        {item(GitBranch,"恢复为分支","Restore as branch",()=>apply(restoreStudyBranch(workbook,chosenOwner)))}</>:
        <p role="status">{t("此学习集还没有子脑图。","This study set has no child map yet.")}</p>)}
  </section>, document.body);
}
