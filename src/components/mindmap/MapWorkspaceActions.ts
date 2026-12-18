import { invoke } from "@tauri-apps/api/core";
import type { GraphCameraHandle } from "./GraphSurface";
import type { MapReplayObservation } from "./MapReplay";
import { useContext, useLayoutEffect, useRef } from "react";
import { useLiveCommands, type LiveRequest, type LiveResult } from "../../store/liveCommands";
import { waitForLiveValue } from "../../store/liveWait";
import { StandaloneOwnerContext } from "../../store/standaloneOwner";
import { useAexusStore, type StandaloneFileStatus } from "../../store/useAexusStore";
import type { Workbook } from "../../types/aexus";
import { entries } from "./workbookEditing";

export interface MapWorkspaceActionOwner {
  host(): HTMLElement | null;
  book(): Workbook;
  active(): {sheetId: string; ids: string[]};
  history(): {undoCount: number; redoCount: number};
  revision(): number | null;
  composing(): boolean;
  commitInput(): Promise<boolean>;
  undoRedo(redo: boolean): Promise<void>;
  undoNow(): void;
  changeMode(mode: "map"): Promise<void>;
  navigate(id: string): void;
  openBoundaries(): void;
  fileStatus(): StandaloneFileStatus | null;
  camera(): GraphCameraHandle | null;
  observeReplay(): MapReplayObservation;
  setLayoutOption(property:"compact"|"auto-balance",value:boolean): void;
  setFocus(id:string|null): void;
  setFilter(value:string): void;
  filter: string;
}

type Owner = MapWorkspaceActionOwner;
type Check = () => void;
type Receipt = {closed: () => boolean; dispatched?: Promise<void>};
const forwarded = new WeakSet<Event>();
const names = new Set(["escape", "boundary-style", "boundary-details", "commit-input",
  "undo-editor-before-refresh", "layout-option", "focus", "filter", "motion-artifact"]);

function ensure(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}
function visible<T extends HTMLElement>(root: HTMLElement, selector: string): T | undefined {
  return [...root.querySelectorAll<T>(selector)].find(node => node.getClientRects().length > 0);
}
function key(element: HTMLElement, name: "Escape" | "Tab") {
  const event = new KeyboardEvent("keydown", {key:name, code:name, bubbles:true, cancelable:true});
  forwarded.add(event);
  return element.dispatchEvent(event);
}
function replaceInput(field: HTMLInputElement, value: string) {
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  ensure(set, "The input's native value setter is unavailable");
  set.call(field, value);
  field.dispatchEvent(new InputEvent("input", {bubbles:true, inputType:"insertReplacementText", data:value}));
}
function same(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object" || Array.isArray(left) !== Array.isArray(right)) return false;
  const a = left as Record<string,unknown>, b = right as Record<string,unknown>, keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(k => Object.hasOwn(b,k) && same(a[k],b[k]));
}
function selection(owner: Owner) {
  const active = owner.active();
  return {sheetId:active.sheetId, ids:[...active.ids].sort()};
}
function sheetOf(owner: Owner, book = owner.book()) {
  const sheet = book.sheets.find(s => s.id === owner.active().sheetId);
  ensure(sheet, "The replay's current sheet no longer exists");
  return sheet;
}
function titleOf(owner: Owner, id: string) {
  return entries(sheetOf(owner)).find(e => e.topic.id === id)?.topic.title;
}
function snapshot(owner: Owner) {
  return {book:owner.book(), revision:owner.revision(), selection:selection(owner), history:owner.history()};
}
function unchanged(owner: Owner, before: ReturnType<typeof snapshot>) {
  return before.book === owner.book() && before.revision === owner.revision() &&
    same(before.selection,selection(owner)) && same(before.history,owner.history());
}
async function wait<T>(read: () => T | null | undefined, check: Check, signal?: AbortSignal) {
  return waitForLiveValue(() => {check(); return read();}, signal);
}
function editable(element: Element | null) {
  return !!element?.matches('textarea:not(:read-only),input:not(:read-only):not([type=button]):not([type=checkbox]):not([type=radio]),[contenteditable=true]');
}

// The scoped DOM keyboard capture and the hidden replay share this exact routing decision.
function routeEscape(owner: Owner, host: HTMLElement): Receipt | null {
  const active = document.activeElement;
  if (owner.composing() || active instanceof Element && active.closest('[data-composing="true"]')) return null;
  const topicDetails = visible(host, '[data-map-topic-details][open]');
  if (topicDetails) {
    if (topicDetails.matches('[data-composing="true"]') || topicDetails.querySelector('[data-composing="true"]')) return null;
    // The production dialog owns draft cancellation; never route through a canvas underneath it.
    key(topicDetails, "Escape");
    return {closed:() => !topicDetails.isConnected || !topicDetails.matches("[open]") || !topicDetails.getClientRects().length};
  }
  const pitch = visible(host, ".mp-stage[open]");
  if (pitch) {
    const layer = visible(host,".mp-blackout") ?? visible(host,".mp-overview") ?? pitch;
    key(pitch,"Escape");
    return {closed:() => !layer.isConnected || !layer.getClientRects().length};
  }
  const outlinePanel=visible(host,"[data-outline-panel]");
  if(outlinePanel){
    const trigger=Array.from(host.querySelectorAll<HTMLButtonElement>("[data-outline-open]")).find(button=>
      button.dataset.outlineOpen===outlinePanel.dataset.outlinePanel && button.getAttribute("aria-expanded")==="true");
    if(trigger&&!trigger.disabled){trigger.click();return {closed:()=>!outlinePanel.isConnected};}
  }
  const outlinePopup = visible(host, ".mm-outline-menu,.mm-outline-notes,.mm-task-pop");
  if (outlinePopup) {
    const target = outlinePopup.matches(".mm-task-pop")
      ? outlinePopup
      : (visible(host, ".mm-outline-detail") ?? outlinePopup);
    key(target, "Escape");
    return {closed: () => !outlinePopup.isConnected};
  }
  if (host.contains(active) && editable(active)) return null;
  const dialog = visible(host,".ma-dialog[open],.gs-detail,[data-map-detail]");
  if (dialog) {
    if (dialog.matches(".mtg-gallery")) {
      const layer = visible(dialog,".mtg-preview") ?? dialog;
      key(dialog,"Escape");
      return {closed:() => !layer.isConnected || !layer.getClientRects().length};
    }
    const close = visible<HTMLButtonElement>(dialog,"header button[aria-label]");
    if (!close || close.disabled) return null;
    close.click();
    return {closed:() => !dialog.isConnected};
  }
  const zoom = visible(host,".gs-hud .gs-menu");
  const context = visible(host,".gs-context");
  if (zoom || context) {
    const layer = (zoom ?? context)!;
    const canvas = visible(host,".gs-canvas");
    if (!canvas) return null;
    key(canvas,"Escape");
    return {closed:() => !layer.isConnected};
  }
  const menu = visible(host,".mm-menu");
  if (menu) {
    const dismiss = visible(host,".mm-dismiss");
    if (!dismiss) return null;
    dismiss.click();
    return {closed:() => !menu.isConnected};
  }
  const search = visible(host,".mm-searchbox");
  if (search) {
    const close = visible<HTMLButtonElement>(search,"button[aria-label]");
    if (!close) return null;
    close.click();
    return {closed:() => !search.isConnected};
  }
  const mode = host.dataset.mapMode;
  if (mode === "outline") {
    const query = visible<HTMLInputElement>(host,'.mm-outline-detail input[type="search"]');
    if (query?.value) {
      replaceInput(query,"");
      return {closed:() => query.value === ""};
    }
  }
  if (mode && ["outline","tasks","code","zen"].includes(mode)) {
    const dispatched = owner.changeMode("map");
    return {closed:() => host.dataset.mapMode === "map", dispatched};
  }
  return null;
}

async function replayEscape(owner: Owner, host: HTMLElement, request: LiveRequest, check: Check) {
  const fallback = request.args.responderFallback;
  ensure(fallback === "true" || fallback === "false", "Escape needs a Boolean responderFallback");
  const responder = document.activeElement;
  const route = routeEscape(owner,host);
  if (route) {
    await route.dispatched;
    await wait(() => route.closed() || null,check,request.signal);
  } else if (fallback === "true") {
    ensure(responder instanceof HTMLElement && host.contains(responder), "Escape fallback needs a focused responder in this editor");
    check();
    key(responder,"Escape");
  }
  return {routerName:"Workspace DOM keyboard router", routerHandled:!!route, responderFallback:fallback === "true",
    responderDelivered:!route && fallback === "true", firstResponderClass:responder?.constructor.name ?? null,
    key:"Escape", eventType:"keydown", physicalKeyEvent:false};
}

async function boundary(owner: Owner, host: HTMLElement, request: LiveRequest, check: Check) {
  ensure(await owner.commitInput(), "Boundary details could not commit pending input");
  check();
  const sheet = sheetOf(owner), before = owner.book();
  const members = new Set(sheet.boundaries.flatMap(b => b.topics));
  const id = owner.active().ids.filter(value => members.has(value)).sort()[0];
  ensure(id, "Select a topic that belongs to a boundary");
  const recordIndex = sheet.boundaries.findIndex(item => item.topics.includes(id));
  const record = sheet.boundaries[recordIndex];
  if (host.dataset.mapMode !== "map") await owner.changeMode("map");
  check();
  ensure(owner.book() === before, "The workbook changed before opening boundary details");
  owner.navigate(id);
  owner.openBoundaries();
  const dialog = await wait(() => visible(host,'.ma-dialog[open][data-map-annotation="boundaries"]'),check,request.signal);
  const rows = dialog.querySelectorAll<HTMLButtonElement>("aside > button:not(.ma-new)");
  const row = rows[recordIndex];
  ensure(rows.length === sheet.boundaries.length && row && !row.disabled && row.title === (record.title ?? ""),
    "The mounted boundary list does not match the selected topic's boundary");
  row.click();
  await wait(() => row.getAttribute("aria-pressed") === "true" && !!visible(dialog,"form") || null,check,request.signal);
  ensure(owner.active().ids.length === 1 && owner.active().ids[0] === id, "The boundary owner selection changed");
  return {topicID:id, boundaryID:record.id, panel:"boundaries"};
}

function activeCanvasEditor(host: HTMLElement) {
  const element = visible<HTMLTextAreaElement>(host,"textarea.gs-editor[data-topic-id]");
  ensure(element && document.activeElement === element, "A focused, visible canvas title editor is required");
  return element;
}

async function commit(owner: Owner, host: HTMLElement, request: LiveRequest, check: Check) {
  const expected = request.args.result, before = snapshot(owner);
  ensure(expected === "committed" || expected === "composition-refused", "Invalid expected commit result");
  if (expected === "composition-refused") {
    const editor = activeCanvasEditor(host);
    ensure(owner.composing() && editor.dataset.composing === "true", "An active marked-text composition is required");
    const value = editor.value, range = [editor.selectionStart,editor.selectionEnd,editor.selectionDirection];
    let refusal: unknown;
    try { await owner.commitInput(); } catch (error) { refusal = error; }
    ensure(refusal instanceof Error && /compos|输入法组字/i.test(refusal.message), "The shared input boundary did not reject marked text");
    await new Promise<void>(resolve => window.setTimeout(resolve,0));
    check();
    ensure(unchanged(owner,before) && owner.composing() && editor.dataset.composing === "true" &&
      activeCanvasEditor(host) === editor && editor.value === value &&
      same(range,[editor.selectionStart,editor.selectionEnd,editor.selectionDirection]), "Composition refusal disturbed the model, draft, focus or selection");
    return {result:expected, revisionDelta:0, modelUnchanged:true, draftUnchanged:true, focusUnchanged:true, selectionRangeUnchanged:true};
  }
  const editor = visible<HTMLTextAreaElement>(host,".gs-editor");
  const id = editor?.dataset.topicId, value = editor?.value.trim();
  ensure(await owner.commitInput(), "The workspace declined the shared input commit");
  await wait(() => !visible(host,".gs-editor,.mm-tree-text input") || null,check,request.signal);
  if (id && value) ensure(titleOf(owner,id) === value, "The shared input boundary discarded the title draft");
  return {result:expected, revisionDelta:before.revision === null ? null : (owner.revision() ?? before.revision) - before.revision};
}

async function revokeAndComplete(owner: Owner, host: HTMLElement, request: LiveRequest, check: Check) {
  const completion = request.args.completion;
  ensure(completion === "tab" || completion === "focus-loss", "Invalid revoked-editor completion");
  const editor = activeCanvasEditor(host), id = editor.dataset.topicId;
  ensure(id, "The active editor does not identify its topic");
  const original = titleOf(owner,id), before = snapshot(owner);
  ensure(typeof original === "string" && editor.value !== original && !owner.composing() &&
    editor.dataset.composing !== "true" && before.history.undoCount > 0 && before.revision !== null,
    "This step requires an unrelated undoable edit and a changed, unmarked canvas title draft");

  // No await, timer or render between Undo and delivery to the original responder.
  check();
  owner.undoNow();
  const restored = snapshot(owner);
  ensure(restored.revision === before.revision + 1 && restored.history.redoCount === before.history.redoCount + 1 &&
    restored.history.undoCount === before.history.undoCount - 1 && titleOf(owner,id) === original,
    "Undo must restore an unrelated edit and preserve the editing topic's original title");
  ensure(activeCanvasEditor(host) === editor, "The real canvas editor refreshed before completion could be delivered");
  if (completion === "focus-loss") editor.blur();
  else if (key(editor,"Tab") && document.activeElement === editor) {
    // Synthetic KeyboardEvent lacks the browser's default Tab traversal. Moving
    // focus to the real canvas fires the same connected textarea's blur handler.
    const canvas = visible<HTMLCanvasElement>(host,".gs-canvas");
    ensure(canvas, "The canvas focus target for Tab completion is unavailable");
    canvas.focus({preventScroll:true});
  }
  ensure(unchanged(owner,restored) && titleOf(owner,id) === original, "The stale responder changed the restored workbook or history");
  await wait(() => !visible(host,".gs-editor") || null,check,request.signal);
  ensure(unchanged(owner,restored) && titleOf(owner,id) === original, "A queued title callback wrote after Undo");
  return {completion, revisionDelta:1, workbookPreserved:true, historyPreserved:true,
    staleTitleDiscarded:true, nativeEditorPresentAfterUndo:true, responderClass:editor.constructor.name};
}

function motionHost(owner:Owner) {
  const observation=owner.observeReplay(),camera=owner.camera();
  ensure(observation.canvas?.isConnected&&observation.frames&&observation.canvasBounds&&camera&&observation.motion,
    "A current painted map canvas is required for motion replay");
  const motion=camera.motion.state();
  ensure(motion.ownsCamera===1&&motion.manualSampling===1&&motion.displayLinkRunning===0,
    "Motion replay requires the active canvas's frozen manual clock");
  return {observation,camera,motion};
}

async function changeMotion(owner:Owner,latest:()=>Owner,request:LiveRequest,check:Check) {
  ensure(!owner.host()?.querySelector('[data-map-topic-details][open]'), "Apply or cancel topic details before changing the canvas");
  const {observation:before,motion:clock}=motionHost(owner);
  const beforeHistory=snapshot(owner),sheet=sheetOf(owner),sid=sheet.id;
  const layoutOption=request.command==="mind.replay-layout-option";
  const property=layoutOption?request.args.property:request.command==="mind.replay-focus"?"focus":"filter";
  const raw=request.args.value;
  if(layoutOption)ensure(property==="compact"||property==="auto-balance","Unknown motion layout option");
  let wantedFocus:string|null=null;
  let committed=before.book;
  if(property==="filter"){
    ensure(typeof raw==="string", "Motion filter needs a query string");
    owner.setFilter(raw);
  }else if(property==="focus"){
    ensure(typeof raw==="string"&&raw.length>0, "Motion focus needs an existing topic ID or none");
    wantedFocus=raw==="none"?null:raw;
    ensure(wantedFocus===null||entries(sheet).some(row=>row.topic.id===wantedFocus), "The focus topic is outside the current sheet");
    owner.setFocus(wantedFocus);
  }else{
    ensure(property==="compact"||property==="auto-balance", "Unknown motion layout option");
    ensure(raw==="true"||raw==="false","A Boolean layout option is required");
    const key=property==="compact"?"compact":"autoBalance",value=raw==="true";
    if(sheet.options[key]!==value)owner.setLayoutOption(property,value);
    committed=owner.book();
    const active=sheetOf(owner);
    ensure(active.id===sid && active.options[key]===value, "The workspace did not commit the requested layout option");
    if(committed!==before.book){
      ensure(beforeHistory.revision!==null&&owner.revision()===beforeHistory.revision+1&&owner.history().redoCount===0&&
        owner.history().undoCount===Math.min(40,beforeHistory.history.undoCount+1),"The layout change did not create one undoable workbook revision");
      const expected={...before.book,sheets:before.book.sheets.map(s=>s.id!==sid?s:{...s,options:{...s.options,[key]:value}})};
      ensure(same(committed,expected),"The layout command changed additional workbook fields");
    }
  }
  let drewFilter=false;
  await wait(()=>{
    ensure(owner.active().sheetId===sid&&owner.book()===committed,"The workbook changed while confirming a motion operation");
    if(committed!==before.book&&latest()===owner)return null;
    const current=latest();
    if(property==="filter"){
      if(current.filter!==raw)return null;
      const camera=current.camera(),state=camera?.motion.state();
      ensure(camera&&state?.ownsCamera===1&&state.manualSampling===1&&state.displayLinkRunning===0&&state.sampleTime===clock.sampleTime,
        "The active manual canvas changed before drawing the filter");
      if(!drewFilter){
        const sample=camera.motion.tick(clock.sampleTime,true);
        ensure(sample.time===clock.sampleTime&&sample.drawPreservedPresentation===true,"The filtered canvas could not draw the frozen frame");
        drewFilter=true;
      }
    }
    let obs:MapReplayObservation;
    try{obs=current.observeReplay();}catch(error){if(/paint/i.test(String(error)))return null;throw error;}
    const observedClock=obs.motion?.state();
    ensure(observedClock?.manualSampling===1&&observedClock.displayLinkRunning===0&&observedClock.sampleTime===clock.sampleTime,
      "The manual clock changed while applying a motion operation");
    if(obs.book!==committed||obs.sheetID!==sid||!obs.canvas?.isConnected||!obs.frames||!obs.layout)return null;
    if(property==="focus"&&obs.state.focusID!==wantedFocus)return null;
    if(property==="filter"){
      ensure(obs.canvas===before.canvas&&obs.state.focusID===before.state.focusID&&obs.state.query===before.state.query&&
        same(obs.state.transients,before.state.transients),"Filtering changed the canvas owner, focus or open controls");
    }
    return true;
  },check,request.signal);
  if(property==="filter"||property==="focus")ensure(unchanged(latest(),beforeHistory),"The visual change modified the workbook, selection or history");
  return {property,value:property==="filter"?raw:property==="focus"?wantedFocus:raw==="true",sheetID:sid,revision:owner.revision(),
    kind:"Production workspace command confirmed by a mounted canvas frame"};
}

async function captureMotion(owner:Owner,request:LiveRequest,check:Check) {
  const {path,scale:scaleRaw,time:timeRaw,reportJSON}=request.args;
  ensure(typeof path==="string"&&(/^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(path))&&/\.png$/i.test(path), "Motion capture needs an absolute new PNG path");
  ensure(typeof scaleRaw==="string"&&/^[1-3]$/.test(scaleRaw), "Motion capture scale must be 1, 2 or 3");
  ensure(typeof timeRaw==="string"&&timeRaw.trim()!==""&&typeof reportJSON==="string"&&reportJSON.length>0,"Missing motion sample");
  const scale=Number(scaleRaw),time=Number(timeRaw);
  ensure(Number.isFinite(time)&&time>=0&&time<=60,"Motion sample time must be between 0 and 60 seconds");
  const report:unknown=JSON.parse(reportJSON);
  ensure(report!==null&&typeof report==="object"&&!Array.isArray(report),"Motion capture needs a geometry report");
  const supplied=report as Record<string,unknown>,{observation,camera,motion}=motionHost(owner);
  const {canvasBounds:bounds,frames}=observation;
  ensure(bounds&&frames&&motion.sampleTime===time&&supplied.time===time&&supplied.scale===scale&&same(supplied.motion,motion),
    "The supplied report is not from the current frozen renderer and sample time");
  const topics=Object.entries(frames.topics).map(([id,bounds])=>({id,bounds})).sort((a,b)=>a.id.localeCompare(b.id));
  const canvasTopics=topics.map(({id,bounds:b})=>({id,bounds:{...b,x:b.x-bounds.x,y:b.y-bounds.y}}));
  const decorations=camera.motion.decorations();
  ensure(same(supplied.topics,topics)&&same(supplied.canvasTopics,canvasTopics)&&same(supplied.decorations,decorations)&&
    same(supplied.images,frames.images)&&same(supplied.annotations,observation.geometry?.annotations)&&
    supplied.canvasWidth===bounds.width&&supplied.canvasHeight===bounds.height, "The mounted canvas geometry changed before motion capture");
  const width=window.innerWidth,height=window.innerHeight;
  ensure(width>0&&height>0&&typeof supplied.updateMilliseconds==="number"&&Number.isFinite(supplied.updateMilliseconds)&&supplied.updateMilliseconds>=0,
    "The window or renderer did not provide a valid sample measurement");
  check();
  const written=await invoke<LiveResult>("create_mind_motion_sample",{path,scale,snapshotRequestId:request.id,
    report:{...supplied,time,motion,topics,canvasTopics,decorations,width,height}});
  check();
  ensure(owner.active().sheetId===observation.sheetID&&owner.book()===observation.book&&
    owner.camera()?.motion.state().sampleTime===time,"The active motion sample changed during native capture");
  ensure(written&&typeof written.captureID==="string"&&written.png===path&&typeof written.geometry==="string"&&written.time===time&&
    written.scale===scale&&written.windowVisible===false&&typeof written.pixelWidth==="number"&&written.pixelWidth>0&&
    typeof written.pixelHeight==="number"&&written.pixelHeight>0,"The native renderer returned an incomplete motion artifact receipt");
  return written;
}

export function useMapWorkspaceActions(owner: Owner) {
  const latest = useRef(owner);
  const scope = useContext(StandaloneOwnerContext);
  useLayoutEffect(() => { latest.current = owner; });
  useLayoutEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const host = latest.current.host();
      if (!host || !(event.target instanceof Node) || !host.contains(event.target)) return;
      if (forwarded.has(event) || event.defaultPrevented || event.key !== "Escape" || event.isComposing || event.keyCode === 229 ||
          latest.current.composing() || event.target instanceof Element && event.target.closest('[data-composing="true"]') ||
          event.metaKey || event.altKey || event.ctrlKey || event.shiftKey || (scope && !scope.active())) return;
      const result = routeEscape(latest.current,host);
      if (!result) return;
      event.preventDefault();
      event.stopPropagation();
      // The normal mode controller reports failures in the workspace.
      if (result.dispatched) void result.dispatched.catch(error => console.error(error));
    };
    document.addEventListener("keydown",onKey,true);
    return () => document.removeEventListener("keydown",onKey,true);
  }, [scope]);

  useLiveCommands(request => {
    const prefix = "mind.replay-";
    if (!request.command.startsWith(prefix) || !names.has(request.command.slice(prefix.length))) return undefined;
    if (scope && !scope.active()) return undefined;
    const host = latest.current.host();
    if (!host?.isConnected || !host.closest(".workbook-window") || !host.getClientRects().length) return undefined;
    const session = latest.current.fileStatus()?.sessionID;
    const check = () => {
      const state = useAexusStore.getState();
      ensure(!request.signal?.aborted && state.headlessHost && state.route.kind === "workbook" &&
        !!session && latest.current.fileStatus()?.sessionID === session && (!scope || scope.active()) &&
        latest.current.host() === host && host.isConnected && host.getClientRects().length > 0,
        "The isolated workbook replay owner changed or the request expired");
    };
    const name = request.command.slice(prefix.length);
    const fields:Record<string,readonly string[]>={escape:["responderFallback"],"commit-input":["result"],"undo-editor-before-refresh":["completion"],
      "layout-option":["property","value"],focus:["value"],filter:["value"],"motion-artifact":["path","scale","time","reportJSON"]};
    ensure(Object.keys(request.args).every(k => (fields[name]??[]).includes(k)), "Unexpected workspace replay argument");
    const run = async (): Promise<LiveResult> => {
      check();
      const current = latest.current;
      const result = name === "motion-artifact" ? await captureMotion(current,request,check) :
        name === "layout-option" || name === "focus" || name === "filter" ? await changeMotion(current,()=>latest.current,request,check) :
        name === "escape" ? await replayEscape(current,host,request,check) :
        name === "commit-input" ? await commit(current,host,request,check) :
        name === "undo-editor-before-refresh" ? await revokeAndComplete(current,host,request,check) :
        await boundary(current,host,request,check);
      check();
      return result;
    };
    return run();
  });
}
