import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { api } from "../../api/tauri";
import { useAexusStore } from "../../store/useAexusStore";
import type { MindMapViewTab, Sheet, StudyViewMode, Workbook } from "../../types/aexus";
import type { PresentationRequest } from "../../types/presentation";
import { modes } from "../study/StudyControls";
import { activeStudyShell, isStudyLayoutStyle } from "./StudyMapAppearance";
import { StudyGraphOptions, type StudyGraphPanel, type StudyGraphLayoutStyle, type StudyGraphPlan } from "./StudyGraphOptions";
import { studySession } from "./WorkbookSession";
import { entries } from "./workbookEditing";

type Commit=void|boolean|Promise<void|boolean>;
interface Props {
  panel:StudyGraphPanel; study:string; book:Workbook; sheet:Sheet; selectedIds:string[];
  workspaceHost?:RefObject<HTMLDivElement|null>;
  mode:MindMapViewTab; focus:string|null; grid:boolean;
  onGrid():Commit; onPanel:(panel:StudyGraphPanel)=>void; onClose():void;
  onApply:(expected:Workbook,plan:StudyGraphPlan)=>Commit;
  onNavigate:(sheetId:string,topicId:string)=>Commit;
  onLayout(style:StudyGraphLayoutStyle):Promise<void>; onExitFocus():Commit;
}

function visibleCard(study:string) {
  const selector='.study-rich-card[data-study-id="'+CSS.escape(study)+'"]';
  return [...document.querySelectorAll<HTMLElement>(selector)].find(el=>el.getClientRects().length>0);
}
async function waitForView(study:string,accept:(shell:HTMLElement)=>boolean,title:string) {
  const deadline=performance.now()+5000;
  do{
    if(accept(activeStudyShell(study)))return;
    await new Promise(resolve=>setTimeout(resolve,24));
  }while(performance.now()<deadline);
  throw new Error(title);
}
function sendCard(study:string,open:boolean,topicId?:string) {
  const detail:PresentationRequest={id:crypto.randomUUID(),surface:"card-editor",isPresented:open,studySetID:study,nodeID:topicId};
  window.dispatchEvent(new CustomEvent("aexus-presentation",{detail}));
}
export function StudyGraphOptionsHost(props:Props) {
  const {study,panel}=props,latest=useRef(props);
  latest.current=props;
  const stored=useAexusStore(s=>s.studySets.find(item=>item.id===study&&!item.isTrashed));
  const [cardOpen,setCardOpen]=useState(()=>!!visibleCard(study));
  useLayoutEffect(()=>{
    const shell=activeStudyShell(study);
    const update=()=>setCardOpen(!!visibleCard(study));
    update();
    const observer=new MutationObserver(update);
    observer.observe(shell,{childList:true,subtree:true});
    return()=>observer.disconnect();
  },[study]);

  async function editCard(sheetId:string,topicId:string) {
    const session=studySession(study),sheet=session.snapshot().book?.sheets.find(s=>s.id===sheetId);
    if(!sheet||!entries(sheet).some(r=>r.topic.id===topicId))throw new Error("This study card is no longer in the workbook");
    activeStudyShell(study);
    if(await latest.current.onNavigate(sheetId,topicId)===false)return false;
    activeStudyShell(study);
    sendCard(study,true,topicId);
    await waitForView(study,()=>visibleCard(study)?.dataset.nodeId===topicId,"The selected card editor did not open");
  }
  async function closeCard() {
    activeStudyShell(study);sendCard(study,false);
    await waitForView(study,()=>!visibleCard(study),"The card editor did not close");
  }
  async function toggleOutline() {
    const shell=activeStudyShell(study);
    const original=shell.querySelector<HTMLElement>(".study-stage")?.dataset.studyMode;
    if(!original)throw new Error("The current study layout is unavailable");
    const split=original==="splitDocAndMindMap"||original==="splitDocAndOutline"||original==="docOnly";
    const outline=latest.current.mode!=="outline";
    const view:StudyViewMode=outline?(split?"splitDocAndOutline":"outlineOnly"):(split?"splitDocAndMindMap":"mindMapOnly");
    const index=modes.findIndex(([name])=>name===view);
    if(index<0)throw new Error("The requested study mode is unavailable");
    window.dispatchEvent(new CustomEvent("aexus-menu-action",{detail:"study.mode."+(index+1)}));
    await waitForView(study,s=>s.querySelector<HTMLElement>(".study-stage")?.dataset.studyMode===view&&
      s.querySelector<HTMLElement>(".mm-workspace")?.dataset.mapMode===(outline?"outline":"map"),
      "The study did not enter the requested map or outline mode");
    // The production mode router publishes the view before its queued metadata write completes.
    const deadline=performance.now()+3200;
    do{
      activeStudyShell(study);
      const actual=(await api.listStudySets()).find(s=>s.id===study&&!s.isTrashed);
      if(actual?.viewMode===view)return;
      await new Promise(resolve=>setTimeout(resolve,90));
    }while(performance.now()<deadline);
    throw new Error("The study display mode was not persisted");
  }
  return <StudyGraphOptions panel={panel} workbook={props.book} sheet={props.sheet} selectedIds={props.selectedIds}
    workspaceHost={props.workspaceHost}
    grid={props.grid} mode={props.mode} cardOpen={cardOpen} layoutStyle={stored?.layoutStyle}
    focusedBranch={!!props.focus} onExitFocus={props.onExitFocus} onClose={props.onClose} onPanel={props.onPanel}
    onApply={props.onApply} onNavigate={props.onNavigate} onEditCard={editCard} onCloseCard={closeCard}
    onOutline={toggleOutline} onStyle={()=>props.onPanel("mindmap-style-panel")} onLayout={props.onLayout} onGrid={props.onGrid}
    onOrganize={()=>{if(!stored||!isStudyLayoutStyle(stored.layoutStyle))throw new Error("The current study layout is unavailable");return props.onLayout(stored.layoutStyle);}}/>;
}
