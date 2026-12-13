import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MutableRefObject } from "react";
import { ArrowLeft, ArrowRight, BookPlus, Copy, FileDown, Printer, RotateCw, Square } from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import { useText } from "../../store/i18n";

import { researchFilename, saveResearchToLibrary, type ResearchLibrarySave } from "./ResearchLibrarySave";
import type { ResearchCommand } from "./ResearchBrowserCommands";

export interface ResearchAddress { id: number; url: string; signal?:AbortSignal }
export type ResearchWebController = (command:ResearchCommand, revision:number|null, ownsRequest:()=>boolean)=>Promise<WebState>;
interface WebState {
  url: string | null;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  loaded: boolean;
  error?: string | null;
}
interface Bounds {x:number; y:number; width:number; height:number}
type Action = "navigate" | "bounds" | "hide" | "show" | "back" | "forward" | "reload" | "stop" | "status" | "print" | "savePdf" | "close";
interface Host {
  id:string;
  tail:Promise<void>;
  requested:boolean;
  disposed:boolean;
  lastAddress:number | null;
  sentBounds:string;
  shown:boolean;
  polls:boolean;
  nativeError:string;
  activeAddress:number|null;
  commandID:string|null;
  reconcile?:()=>void;
  cancelExport?:()=>void;
}

function enqueue(host: Host, action: Action, args: {bounds?: Bounds; url?: string; outputPath?: string} = {}, canApply?:()=>boolean) {
  const job = host.tail.then(() => {
    if (host.disposed && action !== "close") throw new Error("The research view was closed.");
    if (canApply && !canApply()) throw new Error("The research browser request expired or was replaced");
    return invoke<WebState>("research_web", {sessionId:host.id, action, ...args});
  });
  host.tail = job.then(() => undefined, () => undefined);
  return job;
}

// A native child is above DOM layers. Keep it within the visible scroll clip and
// hide it while a dialog or floating panel covers any part of the content area.
function visibleBounds(el: HTMLElement): Bounds | null {
  if (document.hidden || !el.isConnected || !el.getClientRects().length) return null;
  let { left, top, right, bottom } = el.getBoundingClientRect();
  for (let p=el.parentElement; p; p=p.parentElement) {
    const style = getComputedStyle(p);
    if (style.overflowY !== "visible" || style.overflowX !== "visible") {
      const rect = p.getBoundingClientRect();
      if (style.overflowY !== "visible") { top = Math.max(top,rect.top); bottom = Math.min(bottom,rect.bottom); }
      if (style.overflowX !== "visible") { left = Math.max(left,rect.left); right = Math.min(right,rect.right); }
    }
  }
  const x=Math.ceil(Math.max(0,left)), y=Math.ceil(Math.max(0,top));
  const width=Math.floor(Math.min(right,window.innerWidth))-x, height=Math.floor(Math.min(bottom,window.innerHeight))-y;
  if (width<24 || height<24 || document.querySelector("dialog[open],[aria-modal=true]")) return null;
  const overlays = document.querySelectorAll<HTMLElement>('[role=dialog],[role=menu],.ar-reader-pop,.study-popup');
  for (const overlay of overlays) {
    const box = overlay.getBoundingClientRect();
    if (box.width && box.height && box.left<x+width && box.right>x && box.top<y+height && box.bottom>y) return null;
  }
  for (const fx of [.04,.5,.96]) for (const fy of [.04,.5,.96]) {
    const hit = document.elementFromPoint(x+width*fx,y+height*fy);
    if (!hit || !el.contains(hit)) return null;
  }
  return {x,y,width,height};
}

export function ResearchWebHost({address,visible,controller,studyID}: {studyID:string|null;address:ResearchAddress | null; visible:boolean; controller:MutableRefObject<ResearchWebController|null>}) {
  const t=useText();
  const slot=useRef<HTMLDivElement>(null);
  const current=useRef<Host|null>(null);
  const [state,setState]=useState<WebState|null>(null);
  const [error,setError]=useState("");
  const [busy,setBusy]=useState(false);
  const [retry,setRetry]=useState(0);
  const actionLock=useRef(false);
  const pendingLibrary=useRef<ResearchLibrarySave|null>(null);
  const [notice,setNotice]=useState("");

  useLayoutEffect(() => {
    const host:Host = {id:crypto.randomUUID(),tail:Promise.resolve(),requested:false,disposed:false,lastAddress:null,sentBounds:"",shown:false,polls:false,nativeError:"",activeAddress:null,commandID:null};
    current.current=host;
    return () => {
      host.disposed=true;
      current.current=null;
      if (host.requested) {
        // A long native PDF callback must see close before it publishes. A second,
        // idempotent close covers any earlier IPC still arriving on the native queue.
        void invoke("research_web",{sessionId:host.id,action:"close"}).catch(()=>{});
        void enqueue(host,"close").catch(()=>{});
      }
    };
  }, []);
  const deliver = useCallback((host:Host, result:WebState) => {
    if (current.current!==host) return;
    setState(result);
  }, []);

  useLayoutEffect(() => {
    const host=current.current, el=slot.current;
    if (!host || !el) return;
    let cancelled=false, frame=0;
    // Coalesce geometric updates while a resize gesture is in progress.
    let running=false, dirty=false;
    const apply = async () => {
      if (running) {dirty=true; return;}
      running=true;
      try {
        do {
          dirty=false;
          if (cancelled || host.disposed) return;
          const bounds=visible ? visibleBounds(el) : null;
          const packed=bounds ? JSON.stringify(bounds) : "";
          if (!bounds) {
            if (host.shown) {
              host.shown=false;
              await enqueue(host,"hide");
            }
            continue;
          }
          if (!address) continue;
          if (host.lastAddress!==address.id) {
            host.cancelExport?.();
            if (!host.requested) {host.shown=true;host.sentBounds=packed;}
            host.requested=true; host.lastAddress=address.id;
            host.polls=false;host.nativeError="";setNotice("");
            const result=await enqueue(host,"navigate",{url:address.url,bounds},()=>!address.signal?.aborted && host.lastAddress===address.id);
            host.activeAddress=address.id;host.polls=true;host.reconcile?.();
            if (!cancelled) {setError(""); deliver(host,result);}
          } else if (host.polls) {
            if (host.sentBounds!==packed) {
              await enqueue(host,"bounds",{bounds});
              host.sentBounds=packed;
            }
            if (!host.shown) {await enqueue(host,"show",{bounds});host.shown=true;host.reconcile?.();}
          }
        } while (dirty && !cancelled);
      } catch (cause) {
        if (!cancelled && !host.disposed) { host.nativeError=String(cause);setError(host.nativeError); }
      } finally { running=false; }
    };
    const schedule=() => {if (!frame) frame=requestAnimationFrame(() => {frame=0;void apply();});};
    host.reconcile=schedule;
    void apply();
    if (!visible) {
      return () => {cancelled=true;if(host.reconcile===schedule)host.reconcile=undefined;cancelAnimationFrame(frame);};
    }
    const resize=new ResizeObserver(schedule); resize.observe(el);
    const overlaySelector = 'dialog,[role="dialog"],[role="menu"],.ar-reader-pop,.study-popup,.mm-zen,.mm-menu,.mm-pop,.ax-action-menu';
    const hasOverlayNode = (nodes: NodeList) => Array.from(nodes).some(
      node => node instanceof Element && (node.matches(overlaySelector) || Boolean(node.querySelector(overlaySelector)))
    );
    const dom=new MutationObserver(records=>{
      const irrelevant=records.every(record=>{
        const target=record.target instanceof Element?record.target:record.target.parentElement;
        if (!target) return true;
        if (target.closest(".lc-pane,.ar-reader-scroll,.ar-nav-list,.mm-outline,.mm-timeline,.research-native-bar,.research-native-title")) return true;
        if (record.type === "attributes" && target.matches(".mm-workspace")) return false;
        if (record.type === "childList" && (hasOverlayNode(record.addedNodes) || hasOverlayNode(record.removedNodes))) return false;
        return !target.matches(overlaySelector) && !target.closest(overlaySelector) && Boolean(target.closest(".study-map,.study-doc"));
      });
      if(!irrelevant)schedule();
    });
    dom.observe(document.body,{subtree:true,childList:true,attributes:true,attributeFilter:["open","hidden","style","class","aria-modal"]});
    const onScroll = (event: Event) => {
      if (event.target === document || (event.target instanceof Node && event.target.contains(el))) schedule();
    };
    window.addEventListener("resize",schedule);
    document.addEventListener("scroll",onScroll,true);
    document.addEventListener("visibilitychange",schedule);
    return () => {cancelled=true;if(host.reconcile===schedule)host.reconcile=undefined;cancelAnimationFrame(frame);resize.disconnect();dom.disconnect();window.removeEventListener("resize",schedule);document.removeEventListener("scroll",onScroll,true);document.removeEventListener("visibilitychange",schedule);};
  }, [visible,address,retry,deliver]);

  useEffect(() => {
    if (!visible || !address) return;
    let active=true, timer=0;
    async function refresh() {
      const host=current.current;
      try {
        if (host?.shown && host.polls && !host.disposed && !document.hidden && !actionLock.current) {
          const result=await enqueue(host,"status");
          if (active) deliver(host,result);
        }
      } catch (cause) { if (active && host && !host.disposed) {host.polls=false;host.nativeError=String(cause);setError(host.nativeError);} }
      finally {if (active) timer=window.setTimeout(refresh,700);}
    }
    timer=window.setTimeout(refresh,450);
    return () => {active=false;window.clearTimeout(timer);};
  },[visible,address,retry,deliver]);

  useLayoutEffect(()=>{
    const host=current.current;
    if (!host) return;
    const execute:ResearchWebController=async(command,revision,ownsRequest)=>{
      if (actionLock.current) throw new Error("The browser is busy");
      host.cancelExport?.();
      host.commandID=command.id;
      const valid=()=>!host.disposed && host.commandID===command.id && !command.signal?.aborted && ownsRequest();
      const assertCurrent=()=>{if (!valid()) throw new Error("The browser request expired, was replaced, or its workspace closed");};
      const tick=(ms:number)=>new Promise<void>(done=>window.setTimeout(done,ms));
      const deadline=performance.now()+12000;
      const el=slot.current;
      if (!el) throw new Error("The browser pane was closed");
      // Wait for React's committed tab/geometry and the exact address's native navigation.
      while (!host.shown || !host.polls || host.activeAddress!==revision || host.lastAddress!==revision || !visibleBounds(el)) {
        assertCurrent();
        if (host.lastAddress===revision && host.nativeError) throw new Error(host.nativeError);
        if (revision===null) throw new Error("No web page has been opened in this research drawer");
        if (performance.now()>=deadline) throw new Error("The native research browser was not available");
        await tick(25);
      }
      const stillCurrent=()=>valid() && host.activeAddress===revision && host.lastAddress===revision && host.shown && !!visibleBounds(el);
      if (!stillCurrent()) throw new Error("The native browser is hidden or its page changed");
      const call=(action:Action,args?:{outputPath?:string})=>enqueue(host,action,args,stillCurrent);
      let result=await call("status");
      if (command.action!=="search" && command.action!=="status") {
        if ((command.action==="back" && !result.canGoBack) || (command.action==="forward" && !result.canGoForward))
          throw new Error("No page in that history direction");
        if (!result.url) throw new Error("No web page has been opened");
        if ((command.action==="print" || command.action==="save-pdf") && (!result.loaded || result.loading || result.error))
          throw new Error("The page must finish loading before printing or export");
        if (command.action==="save-pdf") {
          const cancel=()=>{
            if (!host.disposed && host.commandID===command.id && host.activeAddress===revision)
              void invoke("research_web",{sessionId:host.id,action:"stop"}).catch(()=>{});
          };
          host.cancelExport=cancel;command.signal?.addEventListener("abort",cancel,{once:true});
          try {result=await call("savePdf",{outputPath:command.outputPath});}
          finally {
            command.signal?.removeEventListener("abort",cancel);
            if(host.cancelExport===cancel) host.cancelExport=undefined;
          }
        } else result=await call(command.action);
      }
      if (["search","back","forward","reload"].includes(command.action)) {
        while (result.loading || !result.loaded) {
          if (result.error) throw new Error(result.error);
          assertCurrent();
          if (performance.now()>=deadline) throw new Error("The native browser did not confirm page completion");
          await tick(80);
          result=await call("status");
        }
      }
      if (!stillCurrent()) throw new Error("The active browser changed before completion");
      deliver(host,result);
      if (command.action!=="status" && command.action!=="stop" && result.error) throw new Error(result.error);
      if (command.action==="stop" && result.loading) throw new Error("The native browser did not confirm stopping");
      return result;
    };
    controller.current=execute;
    return ()=>{if(controller.current===execute)controller.current=null;};
  },[controller,deliver]);

  async function control(action: "back"|"forward"|"reload"|"stop"|"print"|"savePdf"|"saveLibrary"|"copyURL") {
    const host=current.current;
    if (!host || host.disposed || !host.polls || actionLock.current) return;
    host.cancelExport?.();host.commandID=null;actionLock.current=true;setBusy(true);setError("");setNotice("");
    try {
      if (action==="copyURL" || action==="saveLibrary") {
        const page=await enqueue(host,"status");
        if (!page.url || host.disposed) throw new Error(t("没有打开网页","No web page has been opened"));
        if (action==="copyURL") {
          await navigator.clipboard.writeText(page.url);
          if (!host.disposed) setNotice(t("已复制网页地址","Page address copied"));
          return;
        }
        if (!page.loaded || page.loading || page.error) throw new Error(t("请等待网页载入完成","Wait for the page to finish loading"));
        const key=String(host.activeAddress)+"|"+page.url;
        let job=pendingLibrary.current;
        if (!job || job.page!==key || job.studyID!==studyID) {
          job={page:key,title:page.title || new URL(page.url).hostname,studyID};
          pendingLibrary.current=job;
        }
        await saveResearchToLibrary(job,async path=>{
          const source=await enqueue(host,"status");
          if (source.url!==page.url || !source.loaded || source.loading || source.error) throw new Error(t("当前网页已变化","The current web page changed"));
          const saved=await enqueue(host,"savePdf",{outputPath:path});
          if (saved.error) throw new Error(saved.error);
        });
        pendingLibrary.current=null;
        if (!host.disposed) setNotice(studyID ? t("已存入 WebDownloads 并关联学习集","Saved to WebDownloads and attached to the study set") : t("已存入 WebDownloads","Saved to WebDownloads"));
        return;
      }
      const options:{outputPath?:string}={};
      if(action==="savePdf") {
        const path=await save({defaultPath:researchFilename(state?.title || "Research"),filters:[{name:"PDF",extensions:["pdf"]}]});
        if (!path || host.disposed) return;
        options.outputPath=path;
      }
      deliver(host, await enqueue(host,action,options));
    } catch (reason) { if (!host.disposed) setError(String(reason)); }
    finally {actionLock.current=false;if(!host.disposed)setBusy(false);}
  }
  const ready=!!current.current?.polls && !!state?.loaded && !state.loading;
  const message=error || state?.error;
  return <section className="research-native-host" hidden={!visible} aria-label={t("网页阅读区","Web reader")}>
    <div className="research-native-bar">
      {([["back",ArrowLeft,t("网页后退","Back"),!state?.canGoBack],["forward",ArrowRight,t("网页前进","Forward"),!state?.canGoForward],
        [state?.loading?"stop":"reload",state?.loading?Square:RotateCw,state?.loading?t("停止载入","Stop loading"):t("重新载入","Reload"),!state?.url && !state?.loading],
        ["copyURL",Copy,t("复制网页地址","Copy page address"),!state?.url],["print",Printer,t("打印网页","Print page"),!ready],["savePdf",FileDown,t("PDF 另存为…","Save PDF as…"),!ready],["saveLibrary",BookPlus,t("保存网页到资料库","Save page to library"),!ready]] as const)
        .map(([action,Icon,title,disabled])=><button key={action} type="button" disabled={busy||disabled||!current.current?.polls} aria-label={title} title={title} onClick={()=>void control(action)}><Icon size={14}/></button>)}
    </div>
    {notice && <div className="research-native-title" role="status">{notice}</div>}
    {state?.url && <div className="research-native-title" title={state.url}>{state.title || state.url}</div>}
    {state?.loading && <progress aria-label={t("网页载入中","Loading page")}/>}
    {message && <div role="alert">{message} <button onClick={()=>{
      if(current.current)current.current.lastAddress=null;
      setError("");setRetry(v=>v+1);
    }}>{t("重试","Retry")}</button></div>}
    <div className="research-web-slot" ref={slot}>
      {!address && <p>{t("输入关键词或网址，按回车打开网页。","Enter a term or URL and press Return to open a page.")}</p>}
    </div>
  </section>;
}
