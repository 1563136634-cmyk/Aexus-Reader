import { readMountedReaderStatus } from "../reader/readerControlStatus";
import { useLayoutEffect, useRef } from "react";
import { dispatchLiveCommand, useLiveCommands, type LiveRequest } from "../../store/liveCommands";

export function orderedTabs(ids: string[], id: string, args: Record<string,string>): string[] {
  if (!ids.includes(id)) throw new Error("The specified tab is not open");
  const keys = ["before","after","index"].filter(key => args[key] !== undefined);
  if (keys.length !== 1) throw new Error("Specify exactly one of before, after, or index");
  const remaining = ids.filter(value => value !== id);
  let index: number;
  if (keys[0] === "index") {
    const raw=args.index;
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new Error("Invalid tab index");
    index=Math.min(remaining.length,Number(raw));
  } else {
    const other=args[keys[0]];
    if (other===id) return ids;
    index=remaining.indexOf(other);
    if (index < 0) throw new Error("Destination tab is not open");
    if (keys[0]==="after") index++;
  }
  remaining.splice(index,0,id);
  return remaining;
}

interface Controls {
  studyID:string;
  currentDoc:string|null;
  tabIDs:string[];
  showsTabs:boolean;
  hasDocumentPane:boolean;
  panels:{immersive:boolean;library:boolean;inspector:boolean};
  readChrome:()=>{tabs:string[]|null;immersive:boolean;library:boolean;inspector:boolean}|null;
  setPanel:(key:"immersive"|"library"|"inspector",value:boolean)=>Promise<void>;
  autoAdd:boolean;
  linkMode:string;
  setAuto:(value:boolean)=>Promise<void>;
  setLink:(value:string)=>Promise<unknown>;
  setTabs:(value:boolean)=>Promise<unknown>;
  reorder:(ids:string[])=>Promise<void>;
  browser:(req:LiveRequest)=>Promise<Record<string,unknown>>;
  openResearch:(id:string,query:string)=>void;
  readResearch:()=>{id:string;text:string}|null;
  reloadLayout:(req:LiveRequest,allowMissing?:boolean)=>Promise<Record<string,unknown>>;
  reloadExcerpts:()=>Promise<boolean>;
  prepareSource:(id:string,req:LiveRequest)=>Promise<void>;
  mountedReader:(id:string)=>boolean;
  linkage:()=>Record<string,unknown>;
}

function booleanValue(value:string|undefined,old:boolean) {
  switch ((value??"toggle").toLowerCase()) {
    case "1":case "true":case "on":case "yes":return true;
    case "0":case "false":case "off":case "no":return false;
    case "toggle":return !old;
    default:throw new Error("Expected on, off, or toggle");
  }
}

export function useStudyControls(controls: Controls) {
  const live=useRef<Controls|null>(controls);
  useLayoutEffect(()=>{live.current=controls; return()=>{live.current=null;};});
  async function committed(req:LiveRequest,check:(v:Controls)=>boolean) {
    const deadline=performance.now()+2200;
    for (;;) {
      if (req.signal?.aborted || !live.current) throw new Error("Study workspace closed or request expired");
      if (check(live.current)) return live.current;
      if (performance.now()>=deadline) throw new Error("The requested change was not applied in the active study workspace");
      await new Promise<void>(resolve=>window.setTimeout(resolve,16));
    }
  }
  useLiveCommands(req=>{
    const cmd=req.command.replace(/^reader\./,"");
    const id=req.documentID ?? req.args.documentID;
    const studyId=req.studySetID ?? req.args.studySetID;
    if (studyId && studyId!==controls.studyID) return;
    if(req.command==="reader.status" && !controls.currentDoc && !id){
      const shell=Array.from(document.querySelectorAll<HTMLElement>(".study-shell")).find(el=>el.dataset.studySetId===controls.studyID);
      if(!shell||req.signal?.aborted)throw new Error("Study status owner is unavailable");
      return readMountedReaderStatus(shell,null,null,{back:0,forward:0});
    }
    if (req.command==="study.prepare-source") return (async()=>{
      if (!id || studyId!==controls.studyID) throw new Error("An active study and mounted document are required");
      await controls.prepareSource(id,req);
      await committed(req,v=>v.currentDoc===id && v.hasDocumentPane && v.mountedReader(id));
      return {studySetID:controls.studyID,documentID:id,activeDocumentID:id};
    })();
    if (req.command==="study.reload-workspace" || req.command==="workspace.reload") return (async()=>{
      if (id || (studyId && studyId!==controls.studyID)) throw new Error("Invalid study reload target");
      const layout=await controls.reloadLayout(req,true);
      if (layout.scopeUnavailable) return layout;
      if (!await controls.reloadExcerpts()) throw new Error("The study excerpts could not be reloaded");
      const current=await committed(req,v=>v.studyID===controls.studyID);
      const reader=current.currentDoc ? await dispatchLiveCommand({...req,command:"reader.reload-data",studySetID:current.studyID,
        documentID:current.currentDoc,args:{}}) : null;
      return {...layout,activeDocumentID:current.currentDoc,reader};
    })();
    if (req.command==="study.reload-layout") {
      if (req.documentID || req.args.studySetID!==controls.studyID || Object.keys(req.args).length!==1)
        throw new Error("Reloading a layout requires the active studySetID");
      return controls.reloadLayout(req);
    }
    if (cmd==="tab-reorder" || cmd==="tabs-reorder") return (async()=>{
      if (!id || !controls.hasDocumentPane || !controls.readChrome()?.tabs?.includes(id)) throw new Error("No visible document tabs to reorder");
      const next=orderedTabs(controls.tabIDs,id,req.args);
      await controls.reorder(next);
      const result=await committed(req,v=>v.tabIDs.join("\n")===next.join("\n") && v.readChrome()?.tabs?.join("\n")===next.join("\n"));
      return {openDocumentIDs:result.tabIDs,activeDocumentID:result.currentDoc};
    })();
    if (id && id!==controls.currentDoc) return;
    if (cmd==="verify-linkage" || cmd==="study.verify-linkage") return {linkage:controls.linkage()};
    if (cmd==="study-auto-add" || cmd==="study.auto-add") return (async()=>{
      const next=booleanValue(req.args.value,controls.autoAdd);
      await controls.setAuto(next);
      return {linkage:(await committed(req,v=>v.autoAdd===next)).linkage()};
    })();
    if (cmd==="link-mode") return (async()=>{
      const value=req.args.value;
      if (value===undefined) return {studyLinkMode:controls.linkMode};
      if (!["both","documentToMap","mapToDocument","none"].includes(value)) throw new Error("Unknown study link mode");
      await controls.setLink(value);
      return {studyLinkMode:(await committed(req,v=>v.linkMode===value)).linkMode};
    })();
    if (cmd==="tabs") return (async()=>{
      if (!controls.hasDocumentPane) throw new Error("No visible document pane");
      const chrome=controls.readChrome();
      if (!chrome) throw new Error("The study workspace is no longer mounted");
      if (req.args.value===undefined) return {showsTabs:chrome.tabs!==null};
      if (chrome.immersive) throw new Error("Exit immersive reading before changing hidden tabs");
      const next=booleanValue(req.args.value,chrome.tabs!==null);
      await controls.setTabs(next);
      await committed(req,v=>{
        const current=v.readChrome();
        return !!current && v.showsTabs===next && (current.tabs!==null)===next;
      });
      return {showsTabs:next};
    })();
    if (cmd==="immersive" || cmd==="library" || cmd==="inspector") return (async()=>{
      if (cmd==="immersive" && !controls.currentDoc) throw new Error("No active document for immersive reading");
      const chrome=controls.readChrome();
      if (!chrome) throw new Error("The study workspace is no longer mounted");
      if (req.args.value===undefined) return {[cmd]:chrome[cmd]};
      const next=booleanValue(req.args.value,chrome[cmd]);
      await controls.setPanel(cmd,next);
      await committed(req,v=>v.panels[cmd]===next && v.readChrome()?.[cmd]===next);
      return {[cmd]:next};
    })();
    if (cmd==="browser") return controls.browser(req);
    if (cmd==="research") return (async()=>{
      const text=req.args.value ?? req.args.text ?? req.args.query;
      if (!text?.trim()) throw new Error("Research text cannot be empty");
      controls.openResearch(req.id,text);
      await committed(req,v=>v.readResearch()?.id===req.id && v.readResearch()?.text===text.replace(/\r\n?/g,"\n"));
      return {research:{id:req.id,query:text,studySetID:controls.studyID}};
    })();
    return undefined;
  });
}
