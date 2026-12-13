import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import { invoke } from "@tauri-apps/api/core";
import { api } from "../../api/tauri";
import { useLiveCommands, type LiveRequest, type LiveResult } from "../../store/liveCommands";
import { useAexusStore } from "../../store/useAexusStore";
import type { Flashcard, ReviewLog } from "../../types/aexus";
import { drawerNames, parseQueuedReview, sortNames, type QueuedReview } from "./ReviewQueueState";

export interface ReviewRead {
  cards:Flashcard[];logs:ReviewLog[]|null;logsMode:"none"|"today"|"full";command:QueuedReview|null;stamp:number;
  searchSelection?:{cardID:string;deckName:string};
}
interface Owner {
  root:RefObject<HTMLElement|null>;study:string|null;loading:boolean;writeRevision:RefObject<number>;blocked:()=>boolean;
  logsMode:() => "none" | "today" | "full";
  apply:(read:ReviewRead)=>void;error:(message:string)=>void;
}

function storedReceipt(raw:string|null): {requestID?:string;applied?:boolean}|null {
  if(!raw)return null;
  try { const obj=JSON.parse(raw);return obj && typeof obj==="object"?obj:null; } catch{return null;}
}

function matchesCommand(state:LiveResult,cmd:QueuedReview) {
  for(const [key,value] of Object.entries(cmd.patch)) {
    if(key==="tab" && state.tab!==(value==="incorrect"?"cramAllStage":value))return false;
    if(key==="sort" && state.sort!==sortNames[cmd.patch.sort!])return false;
    if(key==="selectedCardIDs" && JSON.stringify(state.selectedCardIDs)!==JSON.stringify([...cmd.patch.selectedCardIDs!].sort()))return false;
    if(!["tab","sort","selectedCardIDs"].includes(key) && state[key]!==value)return false;
  }
  return (!cmd.cardID || state.cardID===cmd.cardID) &&
    (cmd.back===undefined || state.isBackRevealed===cmd.back) &&
    (cmd.leftSidebar===undefined || state.leftSidebar===cmd.leftSidebar) &&
    (!cmd.drawer || state.rightDrawer===(cmd.drawer==="closed"?"closed":drawerNames[cmd.drawer]));
}

const readQueue=()=>invoke<{command:string|null;applied:string|null}>("get_review_ui_state");

function committed(root:HTMLElement, stamp:number): LiveResult|null {
  if(root.dataset.reviewRead!==String(stamp)||!root.isConnected||!root.getClientRects().length)return null;
  const summary=root.dataset.reviewState;
  if(!summary)return null;
  const actual:LiveResult=JSON.parse(summary);
  if(actual.leftSidebar!==!!root.querySelector(".rv-queue") || (actual.rightDrawer!=="closed")!==!!root.querySelector(".rv-source"))return null;
  const page=root.querySelector<HTMLElement>("[data-review-page]");
  if(!page || page.dataset.reviewPage!==actual.tab)return null;
  if(actual.cardID && actual.tab==="cardBrowser" &&
      root.querySelector<HTMLElement>("[data-review-browser-preview]")?.dataset.reviewBrowserPreview!==actual.cardID)return null;
  if(actual.cardID && (actual.tab==="cramAllStage"||actual.tab==="dueStage") &&
      root.querySelector<HTMLElement>(".rv-paper")?.dataset.cardId!==actual.cardID)return null;
  if(actual.tab==="cardBrowser"){
    if(page.classList.contains("compact")!==actual.compact)return null;
    // The list is virtual. Verify the complete batch target set and each mounted control.
    const batch=page.querySelector<HTMLElement>("[data-review-batch-ids]");
    if (!!batch!==actual.multiSelect) return null;
    const ids:string[]=JSON.parse(batch?.dataset.reviewBatchIds ?? "[]");
    if (JSON.stringify(ids.sort())!==JSON.stringify(actual.selectedCardIDs)) return null;
    const selected=new Set(ids);
    for (const row of page.querySelectorAll<HTMLElement>("[data-review-browser-card]")) {
      const checkbox=row.querySelector<HTMLInputElement>('input[type="checkbox"]');
      if (!!checkbox!==actual.multiSelect || checkbox && checkbox.checked!==selected.has(row.dataset.reviewBrowserCard!)) return null;
    }
  }
  const flip=root.querySelector("[data-review-flip]")?.getAttribute("aria-pressed");
  const cardStage=actual.tab==="cramAllStage"||actual.tab==="dueStage";
  if(cardStage ? flip!==String(actual.isBackRevealed) : flip!==undefined)return null;
  if(actual.tab==="cardBrowser" && actual.cardID && page.querySelector<HTMLElement>("[data-review-browser-preview]")?.dataset.reviewBrowserBack!==String(actual.isBackRevealed))return null;
  if(actual.cardID && actual.rightDrawer!=="closed"){
    const source=root.querySelector<HTMLElement>(".rv-source");
    const perspective=source?.dataset.sourcePerspective as keyof typeof drawerNames|undefined;
    if(source?.dataset.sourceCard!==actual.cardID || !perspective || drawerNames[perspective]!==actual.rightDrawer)return null;
  }
  if(actual.tab==="statsHeatmap" && (!page.querySelector(".rv-kpis") || page.querySelectorAll("[data-review-day]").length!==371 || page.querySelectorAll("[data-review-forecast-day]").length!==14))return null;
  return actual;
}

function waitForRender(read:()=>LiveResult|null,check:()=>void):Promise<LiveResult>{
  return new Promise((resolve,reject)=>{
    let frame=0,wakeup=0,finished=false;
    const deadline=window.setTimeout(()=>{finish();reject(new Error("Review state did not finish rendering"));},2400);
    function finish(){finished=true;clearTimeout(deadline);clearTimeout(wakeup);cancelAnimationFrame(frame);}
    function next(){
      if(finished)return;
      clearTimeout(wakeup);cancelAnimationFrame(frame);
      try {
        check();
        const result=read();
        if(result){finish();resolve(result);return;}
        frame=requestAnimationFrame(next);
        wakeup=window.setTimeout(next,24);
      }catch(reason){finish();reject(reason);}
    }
    next();
  });
}

export function useReviewReload(owner:Owner, epoch:number){
  const dbPath=useAexusStore(state=>state.dbPath);
  const current=useRef(owner),serial=useRef(0),scopeOwner=useRef<{started:boolean}|null>(null);
  useLayoutEffect(()=>{current.current=owner;});
  useLayoutEffect(()=>{
    const identity={started:false};scopeOwner.current=identity;
    return()=>{if(scopeOwner.current===identity){scopeOwner.current=null;serial.current++;}};
  },[epoch,owner.study,dbPath]);
  const refresh=async(request?:LiveRequest,searchCardID?:string):Promise<LiveResult>=>{
    const scope=current.current.study,root=current.current.root.current;
    const identity=scopeOwner.current,route=useAexusStore.getState().route;
    let revision=owner.writeRevision.current,id=serial.current;
    function check(){
      const state=useAexusStore.getState();
      if(!identity||scopeOwner.current!==identity||serial.current!==id||revision!==owner.writeRevision.current||request?.signal?.aborted||state.dbPath!==dbPath||
         state.route!==route||route.kind!=="review"||(route.studySetId??null)!==scope||current.current.study!==scope||
         !root?.isConnected||current.current.root.current!==root)throw new Error("Review request superseded or workspace closed");
      // A panel opened during the first read must not discard the only copy
      // of the card list. An explicit reload still respects pending edits.
      if((request || !current.current.loading) && current.current.blocked())throw new Error("Finish editing or close the current review dialog before reloading");
    }
    // A rejected request must leave the initial card read in charge.
    check();
    id=++serial.current;
    identity!.started=true;
    const load=async()=>{
      const mode = current.current.logsMode();
      const logsRequest: Promise<ReviewLog[] | null> = mode === "none"
        ? Promise.resolve(null)
        : mode === "today"
          ? (() => { const start = new Date(); start.setHours(0, 0, 0, 0); return invoke<ReviewLog[]>("list_review_logs", { studySetId: scope, sinceMs: start.getTime() }); })()
          : invoke<ReviewLog[]>("list_review_logs", { studySetId: scope, sinceMs: null });
      const [studies, cards, logs, delivery] = await Promise.all([api.listStudySets(true),api.listFlashcards(scope,false),
        logsRequest,
        readQueue().then(queue=>({queue,error:""}),reason=>({queue:{command:null,applied:null},error:String(reason)}))]);
      return [studies, cards, logs, delivery, mode] as const;
    };
    // A rating or edit can finish while these independent reads are in flight.
    // Refresh both cards and logs before publishing the sync result.
    let snapshot=await load();
    while(revision!==owner.writeRevision.current){
      revision=owner.writeRevision.current;
      check();
      snapshot=await load();
    }
    const [studies,cards,logs,delivery,fetchedLogsMode]=snapshot;
    const {command:raw,applied:receipt}=delivery.queue;
    check();
    const available=new Set(studies.filter(s=>!s.isTrashed).map(s=>s.id));
    if(scope&&!available.has(scope)){
      if(searchCardID || !request)throw new Error("The flashcard study is no longer available");
      return {scopeUnavailable:true};
    }
    let cmd=raw?parseQueuedReview(raw):null;
    const prior=storedReceipt(receipt);
    if(cmd && ((cmd.studySetID!==null && cmd.studySetID!==scope) || (prior?.applied && prior.requestID===cmd.requestID)))cmd=null;
    if(cmd && ((await readQueue()).command!==raw || (cmd.expiresAt!==undefined && cmd.expiresAt<=Date.now())))cmd=null;
    check();
    let effectiveLogs = logs;
    let effectiveLogsMode: "none" | "today" | "full" = fetchedLogsMode;
    if (cmd && cmd.patch.rating && effectiveLogsMode !== "full") {
      effectiveLogs = await invoke<ReviewLog[]>("list_review_logs", { studySetId: scope, sinceMs: null });
      effectiveLogsMode = "full";
      check();
    }
    const read:ReviewRead={cards:cards.filter(c=>available.has(c.studySetID)),
      logs:effectiveLogs === null ? null : (scope ? effectiveLogs : effectiveLogs.filter(row=>available.has(row.studySetID))),
      logsMode:effectiveLogs === null ? "none" : effectiveLogsMode,
      command:cmd,stamp:id};
    if(searchCardID){
      const selected=read.cards.find(card=>card.id===searchCardID && card.studySetID===scope);
      if(delivery.error || cmd || !selected){
        current.current.apply({...read,command:null});
        throw new Error(delivery.error || (cmd ? "A queued review request must finish before selecting a search result" : "The review flashcard is no longer available in this study"));
      }
      const latest=await readQueue();check();
      if(latest.command!==raw || latest.applied!==receipt)throw new Error("A newer review request replaced this selection");
      // Search owns a local selection intent, never a fabricated backend queue or acknowledgement.
      read.command=null;read.searchSelection={cardID:selected.id,deckName:selected.deckName};
    }
    try {current.current.apply(read);}
    catch(error){
      if(cmd || read.searchSelection){current.current.apply({...read,command:null,searchSelection:undefined});current.current.error(String(error));}
      throw error;
    }
    let result=await waitForRender(()=>root?committed(root,id):null,check);
    if(delivery.error)throw new Error(delivery.error);
    if(read.searchSelection){
      const latest=await readQueue();check();
      if(latest.command!==raw || latest.applied!==receipt)throw new Error("A newer review request replaced this selection");
      const visible=root?committed(root,id):null;
      if(!visible || visible.tab!=="cramAllStage" || visible.cardID!==read.searchSelection.cardID ||
          visible.deckName!==read.searchSelection.deckName || visible.isBackRevealed!==false)
        throw new Error("The review UI did not display the selected flashcard front");
      result=visible;
    } else if(cmd && raw){
      check();
      if(cmd.expiresAt!==undefined && cmd.expiresAt<=Date.now())throw new Error("The review command expired");
      if(!matchesCommand(result,cmd))throw new Error("The review UI no longer matches this command");
      const appliedState={...result,studySetID:scope,requestID:cmd.requestID,applied:true};
      const accepted=await invoke<boolean>("acknowledge_review_ui",{expectedCommand:raw,appliedState});
      check();
      if(!accepted)throw new Error("Review command was replaced before acknowledgement");
    }
    return {activeReviewDeckID:scope,review:result};
  };
  useLiveCommands(req=>{
    if(req.command==="review.select-search-card"){
      const cardID=req.args.cardID;
      if(!current.current.study || req.studySetID!==current.current.study || !cardID?.trim() ||
          Object.keys(req.args).length!==1 || req.documentID!=null || req.nodeID!=null || req.folderID!=null)
        throw new Error("Review search selection requires this exact study and one card ID");
      const expected=serial.current+1,identity=scopeOwner.current,route=useAexusStore.getState().route;
      return refresh(req,cardID).catch(reason=>{
        const state=useAexusStore.getState();
        if(!req.signal?.aborted && scopeOwner.current===identity && serial.current===expected &&
            state.dbPath===dbPath && state.route===route && !current.current.blocked())current.current.error(String(reason));
        throw reason;
      });
    }
    if(req.command!=="workspace.reload")return undefined;
    if(Object.keys(req.args).length || (req.studySetID && req.studySetID!==current.current.study))throw new Error("Unexpected review reload context");
    return refresh(req);
  });
  useEffect(()=>{
    const identity=scopeOwner.current;
    const reload=()=>{const expected=serial.current+1;void refresh().catch(reason=>{
      if(scopeOwner.current===identity&&serial.current===expected&&(current.current.loading||!current.current.blocked()))current.current.error(String(reason));
    });};
    // A layout-time route delivery may have already started the exact requested read.
    if(identity&&!identity.started)reload();
    window.addEventListener("aexus-workspace-reload",reload);
    return()=>window.removeEventListener("aexus-workspace-reload",reload);
  },[epoch,owner.study,dbPath]);
}
