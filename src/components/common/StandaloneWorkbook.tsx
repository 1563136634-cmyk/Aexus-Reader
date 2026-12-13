import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open as chooseSource, save as chooseDestination } from "@tauri-apps/plugin-dialog";
import { ChevronLeft, FileText, House, Plus, Save, X } from "lucide-react";
import { api } from "../../api/tauri";
import { useText } from "../../store/i18n";
import { dispatchLiveCommand, useLiveCommands, type LiveRequest, type LiveResult } from "../../store/liveCommands";
import { waitForLiveValue } from "../../store/liveWait";
import { useAexusStore, type AppRoute } from "../../store/useAexusStore";
import { hasPrimaryModifier } from "./ShortcutCatalog";
import type { Workbook } from "../../types/aexus";
import { blankWorkbook, documentController, fileStatus, StandaloneDocument, type DocumentEditor, type WorkbookDocument } from "./StandaloneDocument";
import { rememberOpenedWorkbook, StandaloneHome, workbookTitle } from "./StandaloneHome";
import { dispatchStandaloneOutline, prepareStandaloneScene } from "./StandaloneScenes";
import { StandaloneNavigationMotion } from "./StandaloneNavigationMotion";
import "./StandaloneWorkbook.css";

interface Documents { list: WorkbookDocument[]; active: string | null; last: string | null }
type Destination = { kind: "route"; route: AppRoute } | { kind: "window" } | { kind: "tab" | "reload"; id: string };
type Decision = { to: Destination; id: string; discarded: string[] };
type Busy = "open" | "save";
const describe = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);
type CloseProbe = { method: string; expired: boolean; signal?: AbortSignal; resolve(value: LiveResult): void; reject(cause: unknown): void };
const initial: Documents = { list: [], active: null, last: null };
const fileCommands = new Set(["mind.home","mind.resume-document","mind.next-document","mind.previous-document","mind.close-document","mind.open","mind.save","mind.new","mind.templates","mind.close-templates","mind.showcase","mind.template","mind.template-sheet"]);

export function StandaloneWorkbook({ path }: { path: string }) {
  const t = useText(), platform = useAexusStore(s => s.platform), isolated = useAexusStore(s => s.headlessHost);
  const setRoute = useAexusStore(s => s.setRoute), showToast = useAexusStore(s => s.showToast);
  const host = useRef<HTMLElement>(null), dialog = useRef<HTMLDialogElement>(null), alive = useRef(false);
  const editors = useRef(new Map<string, DocumentEditor>()), composing = useRef(new Set<string>()), pendingInputs = useRef(new Set<string>());
  const working = useRef<Busy | null>("open"), departing = useRef(false), closingWindow = useRef(false), counter = useRef(0);
  const [busy, setBusy] = useState<Busy | null>("open"), [error, setError] = useState(""), [attempt, retry] = useState(0);
  const [model, setModel] = useState<Documents>(initial), latest = useRef<Documents>(initial);
  const [decision, setDecision] = useState<Decision | null>(null), pendingDecision = useRef<Decision | null>(null);
  const [scene, setScene] = useState("documents"), [appearance, setAppearance] = useState<"dark" | "light" | null>(null);
  const [templates, setTemplates] = useState(false), [homeSection, setHomeSection] = useState<"recent" | "favorites">("recent");
  const [homeVisit, newHomeVisit] = useState(0);
  const dragTab = useRef<string | null>(null), nativeProbe = useRef<CloseProbe | null>(null), nativeListenerReady = useRef(false), initialOpened = useRef(false);
  const [navigation] = useState(() => new StandaloneNavigationMotion());
  const inputEpoch = useRef(0);
  const deliveredKeys = useRef(new WeakMap<KeyboardEvent, Promise<unknown>>());

  function getDoc(id: string | null) { return latest.current.list.find(doc => doc.id === id); }
  function publish(next: Documents) {
    if (!alive.current) return;
    latest.current = next;
    setModel(next);
    const active = next.list.find(doc => doc.id === next.active);
    useAexusStore.setState({ standaloneFile: active ? fileStatus(active) : null });
  }
  function revise(id: string, change: (doc: WorkbookDocument) => WorkbookDocument) {
    const state = latest.current;
    if (getDoc(id)) publish({ ...state, list: state.list.map(doc => doc.id === id ? change(doc) : doc) });
  }
  function newRecord(book: Workbook, source: string | null, revision: string | null) {
    if (!book.sheets.length) throw new Error(t("工作簿缺少工作表。", "This workbook has no sheets."));
    counter.current += 1;
    const title = book.sheets[0].root.title.trim();
    const defaultName = t("未命名", "Untitled") + (counter.current > 1 ? " " + counter.current : "");
    return { id: crypto.randomUUID(), name: source ? workbookTitle(source) : title && !["Central Topic","中心主题"].includes(title) ? title : defaultName,
      path: source, fileRevision: revision, revision: 0, generation: 0, book, saved: book };
  }
  function addRecord(doc: WorkbookDocument) {
    publish({ list: [...latest.current.list, doc], active: doc.id, last: doc.id });
  }
  async function changeActive(nextID: string | null, apply: () => void, signal?: AbortSignal) {
    requireAvailable(signal);
    const root = host.current, state = latest.current, input = inputEpoch.current;
    if (!root || state.active === nextID) { apply(); return; }
    await navigation.move({
      root, isolated, visible:() => getCurrentWindow().isVisible(), raster:api.captureWorkbookTransitionLayer,
      check:() => {
        requireAvailable(signal);
        if (latest.current !== state || inputEpoch.current !== input) throw new Error(t("导航期间文档已更改，请重试。","The document changed during navigation. Try again."));
      },
      apply, mounted:() => rendered(nextID,signal),
    });
  }
  function insert(doc: WorkbookDocument, signal?: AbortSignal) {
    return changeActive(doc.id,() => addRecord(doc),signal);
  }
  function keyFor(file: string) { return platform === "windows" ? file.replaceAll("\\", "/").toLowerCase() : file; }
  function byPath(file: string) { return latest.current.list.find(doc => doc.path && keyFor(doc.path) === keyFor(file)); }
  function presentDecision(value: Decision | null) { pendingDecision.current = value; setDecision(value); }
  function requireAvailable(signal?: AbortSignal) {
    if (!alive.current || signal?.aborted) throw new Error(t("工作区已关闭或操作已取消。", "The workspace was closed or the operation was cancelled."));
  }
  function enter(kind: Busy) {
    if (working.current) throw new Error(t("请等待当前文件操作完成。", "Wait for the current file operation to finish."));
    working.current = kind; setBusy(kind); setError("");
  }
  function release() { working.current = null; if (alive.current) setBusy(null); }
  function dirty(doc: WorkbookDocument) { return doc.saved !== doc.book || pendingInputs.current.has(doc.id); }

  useLayoutEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false; navigation.dispose();
      const global = useAexusStore.getState().standaloneFile;
      if (global && getDoc(global.sessionID)) useAexusStore.setState({ standaloneFile: null });
    };
  }, []);
  useEffect(() => {
    let cancelled = false;
    working.current = "open"; setBusy("open"); setError("");
    api.openWorkbookFile(path).then(({ workbook, revision }) => {
      if (cancelled) return;
      const doc = newRecord(workbook, path, revision); initialOpened.current = true; addRecord(doc);
      if (!isolated) rememberOpenedWorkbook(path);
    }).catch(cause => { if (!cancelled) setError(describe(cause)); })
      .finally(() => { if (!cancelled) release(); });
    return () => { cancelled = true; };
  }, [path, attempt]);

  async function flush(id = latest.current.active) {
    if (!id) return;
    if (composing.current.has(id)) throw new Error(t("请先完成当前文字输入。", "Finish composing the current text first."));
    const field = document.activeElement;
    if (field instanceof HTMLElement && field.closest<HTMLElement>("[data-standalone-owner]")?.dataset.standaloneOwner === id &&
      (field.matches("input,textarea") || field.isContentEditable)) field.blur();
    const editor = editors.current.get(id);
    if (!editor || !await editor.flush()) throw new Error(t("请先修正编辑器中的输入。", "Resolve the current editor input first."));
    pendingInputs.current.delete(id);
  }
  function activate(id: string, signal?: AbortSignal) {
    if (!getDoc(id)) throw new Error("The requested document is no longer open");
    return changeActive(id,() => publish({ ...latest.current, active:id, last:id }),signal);
  }
  async function switchTo(id: string, signal?: AbortSignal) {
    if (id !== latest.current.active) { await flush(); requireAvailable(signal); await activate(id,signal); }
    await rendered(id, signal);
  }
  async function rendered(id: string | null, signal?: AbortSignal) {
    await waitForLiveValue(() => {
      if (latest.current.active !== id || !host.current) return null;
      if (id === null) return host.current.querySelector(".workbook-home-page")?.getClientRects().length || null;
      return host.current.querySelector<HTMLElement>('[data-standalone-owner="' + CSS.escape(id) + '"] .mm-workspace')?.getClientRects().length || null;
    }, signal);
  }
  function resetHome(section = "recent") {
    setHomeSection(section === "favorites" ? "favorites" : "recent"); setTemplates(section === "templates"); newHomeVisit(n => n+1);
  }
  function home(section = "recent", signal?: AbortSignal) {
    if (!["recent","favorites","templates"].includes(section)) throw new Error("Unknown workbook home section");
    return changeActive(null,() => { resetHome(section); publish({ ...latest.current, active:null }); },signal);
  }
  async function showHome(section = "recent", signal?: AbortSignal) {
    await flush(); requireAvailable(signal); await home(section,signal); await rendered(null, signal);
  }
  function resumeTarget() {
    const id = latest.current.last ?? latest.current.list.at(-1)?.id;
    if (!id) throw new Error("There is no open workbook to resume");
    return id;
  }
  async function openPath(source: string, signal?: AbortSignal) {
    const existing = byPath(source);
    if (existing) { await switchTo(existing.id, signal); return; }
    enter("open");
    try {
      await flush(); requireAvailable(signal);
      const { workbook, revision } = await api.openWorkbookFile(source);
      requireAvailable(signal);
      const doc = newRecord(workbook, source, revision);
      await insert(doc,signal); if (!isolated) rememberOpenedWorkbook(source); await rendered(doc.id, signal);
    } finally { release(); }
  }
  async function newDocument(book: Workbook, signal?: AbortSignal) {
    enter("open");
    try { await flush(); requireAvailable(signal); const doc = newRecord(book, null, null); await insert(doc,signal); await rendered(doc.id, signal); }
    finally { release(); }
  }
  async function chooseFile() {
    const source = await chooseSource({ title: t("打开思维导图", "Open Mind Map"), multiple: false,
      filters: [{ name: t("思维导图", "Mind maps"), extensions: ["xmind","json"] }] });
    if (typeof source === "string" && alive.current) await openPath(source);
  }
  async function saveDocument(id: string | null, target?: string, copy = false, signal?: AbortSignal) {
    const current = getDoc(id);
    if (!current) throw new Error("No active workbook to save");
    enter("save");
    try {
      await flush(current.id); requireAvailable(signal);
      const doc = getDoc(current.id);
      const editor = editors.current.get(current.id);
      if (!doc || !editor) throw new Error("The workbook was closed before saving");
      // Sheet navigation is view state. Only the file snapshot needs its archive ID.
      const sheet = doc.book.sheets[editor.selection().sheetIndex];
      const snapshot = {...doc.book, metadata:{...doc.book.metadata, activeSheetId:sheet.foreignID ?? sheet.id}};
      let file = target ?? (copy ? null : doc.path);
      if (!file) {
        if (isolated) throw new Error("An explicit destination is required for this isolated workbook");
        file = await chooseDestination({ title: copy ? t("另存工作簿副本", "Save a workbook copy") : t("保存思维导图", "Save Mind Map"),
          defaultPath: (doc.path ? doc.path.replace(/\.(?:xmind|json)$/i, "") : doc.name.replace(/[<>:"/\\|?*]/g, "-")) + (copy ? t(" - 副本", " - copy") : "") + ".xmind",
          filters: [{ name: "XMind", extensions: ["xmind"] }, { name: "JSON", extensions: ["json"] }] });
      }
      if (!file) return false;
      requireAvailable(signal);
      const other = byPath(file);
      if (other && (other.id !== doc.id || copy)) throw new Error(t("此路径已在窗口中打开。", "That path is already open in this window."));
      let revision: string;
      if (doc.path && keyFor(file) === keyFor(doc.path) && doc.fileRevision && !copy) {
        if (doc.saved === doc.book) return true;
        revision = await api.saveWorkbookFile(doc.path, snapshot, doc.fileRevision);
      } else revision = await api.createWorkbookFile(file, snapshot);
      if (alive.current && !copy) {
        const savedPath = file;
        revise(doc.id, item => ({ ...item, path: savedPath, name: workbookTitle(savedPath), saved: doc.book, fileRevision: revision }));
        if (!isolated) rememberOpenedWorkbook(savedPath);
      }
      requireAvailable(signal);
      return copy || getDoc(doc.id)?.book === doc.book;
    } finally { release(); }
  }
  async function reloadDocument(id: string) {
    const doc = getDoc(id);
    if (!doc?.path) throw new Error("This document has no saved file");
    enter("open");
    try {
      const {workbook,revision} = await api.openWorkbookFile(doc.path);
      requireAvailable();
      if (!workbook.sheets.length) throw new Error("The file contains no sheets");
      revise(id, item => ({ ...item, book: workbook, saved: workbook, fileRevision: revision, revision: item.revision + 1, generation: item.generation + 1 }));
      pendingInputs.current.delete(id);
    } finally { release(); }
  }
  async function remove(id: string, signal?: AbortSignal) {
    const state = latest.current, index = state.list.findIndex(doc => doc.id === id);
    if (index < 0) return;
    const list = state.list.filter(doc => doc.id !== id);
    const active = state.active === id ? list[Math.min(index, list.length - 1)]?.id ?? null : state.active;
    const last = state.last === id ? active ?? list.at(-1)?.id ?? null : state.last;
    await changeActive(active,() => {
      pendingInputs.current.delete(id); composing.current.delete(id);
      if (!list.length) resetHome();
      publish({list,active,last});
    },signal);
  }
  function alertError(cause: unknown) {
    if (!alive.current) return;
    const message = describe(cause);
    setError(/revision conflict/i.test(message) ? t("磁盘文件已更改。可保留编辑另存副本，或重新载入磁盘文件。", "The file changed on disk. Save your edits as a copy, or reload the disk version.") : message);
  }
  function invoke(operation: () => Promise<unknown>) { void operation().catch(alertError); }

  async function requestDeparture(to: Destination, discarded: string[] = []) {
    if (working.current) throw new Error(t("请等待文件操作完成。", "Wait for the file operation to finish."));
    const current = latest.current.active;
    if (current && !discarded.includes(current)) {
      try { await flush(current); }
      catch (cause) {
        if ("id" in to && to.id !== current) throw cause;
        pendingInputs.current.add(current);
        alertError(cause); presentDecision({ to, id: current, discarded }); return;
      }
    }
    requireAvailable();
    const docs = "id" in to ? latest.current.list.filter(doc => doc.id === to.id) : latest.current.list;
    const unsaved = docs.find(doc => dirty(doc) && !discarded.includes(doc.id));
    if (unsaved) { presentDecision({ to, id: unsaved.id, discarded }); return; }
    presentDecision(null);
    if (to.kind === "tab") { await remove(to.id); return; }
    if (to.kind === "reload") { await reloadDocument(to.id); return; }
    departing.current = true;
    try {
      if (to.kind === "route") setRoute(to.route);
      else {
        closingWindow.current = true;
        try { await getCurrentWindow().close(); } catch (cause) { closingWindow.current = false; throw cause; }
      }
    } finally { departing.current = false; }
  }
  async function closeActiveOrWindow(decisionOnly = false) {
    const id = latest.current.active;
    if (decisionOnly && id) throw new Error("The window close decision requires Home");
    if (id) {
      await flush(id);
      const doc = getDoc(id);
      if (doc && (!isolated || !dirty(doc))) await requestDeparture({kind:"tab",id});
      await rendered(latest.current.active);
      return false;
    }
    const clean = !latest.current.list.some(dirty);
    if (decisionOnly) return clean;
    if (!isolated || clean) await requestDeparture({kind:"window"});
    return false;
  }
  async function nativeCloseReceived() {
    const probe = nativeProbe.current;
    nativeProbe.current = null;
    if (!probe) { await closeActiveOrWindow(); return; }
    try {
      requireAvailable(probe.signal);
      if (probe.expired) throw new Error("The native close probe expired");
      if (probe.method === "performClose" && !latest.current.active && !latest.current.list.some(dirty)) {
        throw new Error("Closing the clean Home window would terminate this capture");
      }
      const windowShouldClose = await closeActiveOrWindow(probe.method === "delegate-decision");
      const win = getCurrentWindow();
      if (await win.isVisible()) throw new Error("The isolated window became visible during the close request");
      probe.resolve({windowShouldClose,nativeClose:{method:probe.method,event:"tauri://close-requested",
        windowLabel:win.label,windowShouldClose,documentCount:latest.current.list.length},...status()});
    } catch (cause) { probe.reject(cause); }
  }
  async function replayWindowClose(method: string, signal?: AbortSignal) {
    const win = getCurrentWindow();
    if (!isolated || !nativeListenerReady.current || nativeProbe.current || !await win.isClosable() || await win.isVisible()) throw new Error("The hidden native window cannot be probed");
    requireAvailable(signal);
    return new Promise<LiveResult>((resolve,reject) => {
      const timer = window.setTimeout(() => {
        if (nativeProbe.current) nativeProbe.current.expired = true;
        reject(new Error("The native close event did not arrive"));
      },4000);
      const finish = (fn: () => void) => { window.clearTimeout(timer); fn(); };
      nativeProbe.current = {method,expired:false,signal,resolve:value => finish(() => resolve(value)),reject:cause => finish(() => reject(cause))};
      void win.close().catch(cause => { nativeProbe.current = null; finish(() => reject(cause)); });
    });
  }
  const handlers = useRef({ requestDeparture, openPath, saveDocument, nativeCloseReceived, closeActiveOrWindow, showHome });
  useLayoutEffect(() => { handlers.current = { requestDeparture, openPath, saveDocument, nativeCloseReceived, closeActiveOrWindow, showHome }; });
  useEffect(() => {
    let cancelled = false, detach: (() => void) | undefined;
    if (isTauri()) void getCurrentWindow().onCloseRequested(event => {
      if (closingWindow.current) { closingWindow.current = false; return; }
      event.preventDefault(); invoke(handlers.current.nativeCloseReceived);
    }).then(fn => { if (cancelled) fn(); else { detach = fn; nativeListenerReady.current = true; } }).catch(alertError);
    function leave(event: Event) {
      if (departing.current) return;
      event.preventDefault();
      const target = (event as CustomEvent<AppRoute>).detail;
      if (target.kind === "workbook") invoke(() => handlers.current.openPath(target.path));
      else invoke(() => handlers.current.requestDeparture({ kind:"route", route:target }));
    }
    // Cmd+W closes a tab. Quit must visit every unsaved workbook, including background tabs.
    function quit(event: Event) {
      if ((event as CustomEvent<string>).detail==="app.quit" && !isolated && !pendingDecision.current)
        invoke(()=>handlers.current.requestDeparture({kind:"window"}));
    }
    function key(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || composing.current.has(latest.current.active ?? "") ||
          event.altKey || !hasPrimaryModifier(event, useAexusStore.getState().platform) || pendingDecision.current) return;
      const name = event.key.toLowerCase();
      if (name === "h" && event.shiftKey) { event.preventDefault(); if (!event.repeat) invoke(() => handlers.current.showHome()); return; }
      if (event.shiftKey || (name !== "w" && name !== "s") || (name === "s" && !latest.current.active)) return;
      event.preventDefault();
      const delivery = event.repeat ? Promise.resolve() : name === "w" ? handlers.current.closeActiveOrWindow() : handlers.current.saveDocument(latest.current.active);
      deliveredKeys.current.set(event, delivery);
      void delivery.catch(alertError);
    }
    function unload(event: BeforeUnloadEvent) {
      if (!departing.current && latest.current.list.some(dirty)) { event.preventDefault(); event.returnValue = ""; }
    }
    window.addEventListener("aexus-menu-action", quit);
    window.addEventListener("aexus-leave-workbook", leave); window.addEventListener("keydown", key); window.addEventListener("beforeunload", unload);
    return () => { cancelled = true; nativeListenerReady.current = false; detach?.(); window.removeEventListener("aexus-menu-action",quit); window.removeEventListener("aexus-leave-workbook", leave); window.removeEventListener("keydown", key); window.removeEventListener("beforeunload", unload); };
  }, []);
  useEffect(() => { const node = dialog.current; if (decision && node && !node.open) node.showModal(); else if (!decision && node?.open) node.close(); }, [decision]);

  function status(): LiveResult {
    const state = latest.current, doc = getDoc(state.active ?? state.last);
    const map = doc ? editors.current.get(doc.id)?.inspect() : undefined;
    const homeButton = host.current?.querySelector<HTMLElement>('[data-shell-element="documents.home"]');
    const rect = homeButton?.getBoundingClientRect();
    const homeVisible = !!rect && rect.width > 0 && rect.height > 0;
    const top = rect && document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
    return { ...(map ?? {}), ...(doc ? fileStatus(doc) : {sessionID:null,filePath:null,fileRevision:null,revision:null}),
      standalone:true, ...(!state.active && {mode:"templates"}), home: !state.active, active:state.active, activeID:state.active, lastActiveID:state.last, isDirty: !!doc && (dirty(doc) || map?.isDirty === true),
      documentCount: state.list.length, documents: state.list.map(item => ({id:item.id,title:item.name,filePath:item.path,isDirty:dirty(item),revision:item.revision})),
      hasMarkedText: !!state.active && composing.current.has(state.active),
      homeVisible, homeHittable:homeVisible && !!top && !!homeButton?.contains(top),
    };
  }
  async function documentAction(action: string, step: Record<string, unknown>, signal?: AbortSignal, requestID?: string): Promise<LiveResult> {
    if (action === "motion-cleanup" && requestID) { navigation.cancel(requestID); return {}; }
    requireAvailable(signal);
    if (action === "motion-begin" || action === "motion-sample" || action === "motion-end") {
      const root = host.current;
      if (!requestID || !isolated || !root) throw new Error("A document transition requires the current isolated capture");
      await waitForLiveValue(() => navigation.settled || null,signal);
      const visible = await getCurrentWindow().isVisible(); requireAvailable(signal);
      if (visible) throw new Error("The isolated document transition window became visible");
      const began = performance.now();
      if (action === "motion-begin") navigation.begin(root,requestID,visible,signal);
      else if (action === "motion-end") navigation.end(requestID);
      else navigation.sample(requestID,Number(step.time),visible);
      const motion = navigation.state(root,visible);
      return {motion,updateMilliseconds:Math.max(0,performance.now()-began),width:innerWidth,height:innerHeight,documentState:status()};
    }
    if (action === "lifecycle-frame") {
      if (!isolated || typeof step.commitFrame !== "boolean") throw new Error("Lifecycle capture requires the active isolated document host");
      const sample = await api.sampleWorkbookLifecycle(step.commitFrame);
      requireAvailable(signal); return {...sample};
    }
    if (action === "window-close") return replayWindowClose(String(step.method),signal);
    if (action === "window-info") {
      const win = getCurrentWindow(); const [decorated,closable,visible,size] = await Promise.all([win.isDecorated(),win.isClosable(),win.isVisible(),win.innerSize()]);
      requireAvailable(signal); if (visible || !isolated) throw new Error("The replay window must remain hidden");
      return {windowAlive:size.width > 0 && size.height > 0, nativeChrome:decorated && closable, windowVisible:visible};
    }
    if (action === "shortcut") {
      if (step.key !== "w") throw new Error("The document router expects the close shortcut");
      if (composing.current.has(latest.current.active ?? "")) throw new Error("Finish composing text before delivering a document shortcut");
      if (!step.repeat && !latest.current.active && !latest.current.list.some(dirty)) throw new Error("The shortcut would close the isolated Home window");
      const target = document.activeElement instanceof HTMLElement ? document.activeElement : host.current;
      if (!target) throw new Error("No document responder can receive the shortcut");
      const onMac = platform === "macos"; const event = new KeyboardEvent("keydown",{key:"w",code:"KeyW",metaKey:onMac,ctrlKey:!onMac,repeat:step.repeat === true,bubbles:true,cancelable:true});
      target.dispatchEvent(event); const task = deliveredKeys.current.get(event);
      if (task) await task;
      requireAvailable(signal); return {...status(),routerHandled:!!task && event.defaultPrevented,shortcutDelivery:{key:"w",routerHandled:!!task && event.defaultPrevented,physicalKeyEvent:false,repeat:event.repeat,responderClass:target.constructor.name}};
    }
    if (action === "home") { await showHome(String(step.section ?? "recent"), signal); return status(); }
    if (action === "resume") { await switchTo(resumeTarget(), signal); return status(); }
    if (action === "new") {
      const id = typeof step.template === "string" ? step.template.trim() : "";
      const book = id ? await api.makeMindmapTemplate(id) : blankWorkbook();
      await newDocument(book, signal); return status();
    }
    if (action === "open") {
      if (typeof step.path !== "string" || !step.path) throw new Error("An explicit file path is required");
      await openPath(step.path, signal); return status();
    }
    const id = step.document === undefined || step.document === "active" ? latest.current.active : step.document === "last" ? latest.current.last : String(step.document);
    const doc = getDoc(id);
    if (!doc) throw new Error("The requested document is not open");
    if (action === "lifecycle-objects") {
      if (!isolated) throw new Error("Lifecycle evidence requires the hidden document workspace");
      return waitForLiveValue(() => {
        requireAvailable(signal);
        if (latest.current.active !== doc.id) throw new Error("The lifecycle document changed while mounting");
        const view = host.current?.querySelector<HTMLElement>('[data-standalone-owner="' + CSS.escape(doc.id) + '"]');
        const controller = view && documentController(view), canvas = view?.querySelector<HTMLCanvasElement>("canvas.gs-canvas");
        if (!controller?.active() || !canvas?.getClientRects().length || !view?.getClientRects().length) return null;
        return {id:doc.id,document:new WeakRef(doc),store:new WeakRef(controller),canvas:new WeakRef(canvas),host:new WeakRef(view)};
      },signal);
    }
    if (action === "inspect") return { ...editors.current.get(doc.id)?.inspect(), ...fileStatus(doc), book:doc.book };
    const target = typeof step.path === "string" ? step.path : undefined;
    if (action === "activate") { await switchTo(doc.id, signal); return status(); }
    if (action === "save" || action === "save-as") {
      const result = await saveDocument(doc.id, target, false, signal); return { ...status(), result };
    }
    if (action === "close") {
      if (id === latest.current.active || dirty(doc)) await flush(id);
      requireAvailable(signal);
      const refreshed = getDoc(doc.id);
      if (!refreshed) throw new Error("The document closed during the operation");
      if (dirty(refreshed)) {
        if (step.decision === "cancel") return { ...status(), result:false };
        if (step.decision === "save") { if (!await saveDocument(doc.id, target, false, signal)) return {...status(),result:false}; }
        else if (step.decision !== "discard") throw new Error("A close decision is required");
      }
      requireAvailable(signal); await remove(doc.id,signal); await rendered(latest.current.active, signal); return { ...status(), result:true };
    }
    throw new Error("Unsupported document operation: " + action);
  }
  async function prepareOutlineJSON(signal?: AbortSignal) {
    if (!isolated) throw new Error("A private JSON copy requires an isolated standalone workbook");
    const id = latest.current.active;
    if (!id) throw new Error("Open a workbook before creating the replay copy");
    enter("save");
    try {
      await flush(id); requireAvailable(signal);
      const source = getDoc(id);
      if (!source) throw new Error("The source workbook was closed");
      const result = await api.createWorkbookReplayJson(source.book);
      requireAvailable(signal);
      if (latest.current.active !== id || getDoc(id) !== source || !/\.json$/i.test(result.path) ||
          (source.path && keyFor(source.path) === keyFor(result.path))) throw new Error("The active workbook changed while preparing the private file");
      revise(id, doc => ({ ...doc, path: result.path, name:workbookTitle(result.path), saved:doc.book, fileRevision:result.revision }));
      return result.path;
    } finally { release(); }
  }

  async function handleFileCommand(request: LiveRequest): Promise<LiveResult> {
    requireAvailable(request.signal);
    if (working.current || pendingDecision.current) throw new Error("The file workspace has an active dialog or operation");
    const cmd = request.command.slice(5), { path: source, value } = request.args;
    if (cmd === "home") await showHome("recent",request.signal);
    else if (cmd === "templates") { await showHome("templates",request.signal); await waitForLiveValue(() => host.current?.querySelector(".workbook-home-page [data-gallery-state=ready]")?.getClientRects().length || null,request.signal); }
    else if (cmd === "close-templates") { if (latest.current.last) await switchTo(resumeTarget(),request.signal); }
    else if (cmd === "resume-document") await switchTo(resumeTarget(),request.signal);
    else if (cmd === "next-document" || cmd === "previous-document") {
      const state = latest.current;
      if (!state.list.length) throw new Error("No documents are open");
      const current = state.list.findIndex(doc => doc.id === state.active), direction = cmd === "next-document" ? 1 : -1;
      const to = current < 0 ? (direction > 0 ? 0 : state.list.length-1) : (current + direction + state.list.length) % state.list.length;
      await switchTo(state.list[to].id,request.signal);
    } else if (cmd === "open") {
      if (!source) throw new Error("A workbook path is required");
      await openPath(source,request.signal);
    } else if (cmd === "save") {
      const id = latest.current.active ?? latest.current.last;
      if (!id) throw new Error("No open document. Use live new, open, template or showcase first.");
      if (!source && !getDoc(id)?.path) throw new Error("Path required");
      if (!await saveDocument(id,source,false,request.signal)) throw new Error("Workbook save did not complete");
    } else if (cmd === "new") {
      await newDocument(blankWorkbook(value?.trim() || "Central Topic"),request.signal);
    } else if (cmd === "showcase") {
      await newDocument(await api.makeMindmapShowcase(),request.signal);
    } else if (cmd === "template") {
      if (!value?.trim()) throw new Error("A template ID is required");
      await newDocument(await api.makeMindmapTemplate(value),request.signal);
    } else if (cmd === "template-sheet") {
      if (!latest.current.active || !value?.trim()) throw new Error("An open document and template ID are required");
      await dispatchLiveCommand({...request,command:"mind.editor-append-template",args:{id:value}});
    } else if (cmd === "close-document") {
      const id = latest.current.active;
      if (!id) throw new Error("There is no active document to close");
      await flush(id); requireAvailable(request.signal);
      const doc = getDoc(id);
      if (!doc) throw new Error("The document is no longer open");
      if (dirty(doc)) {
        if (!isolated) await requestDeparture({kind:"tab",id});
        return {...status(),result:false,pending:!isolated};
      }
      await remove(id,request.signal); await rendered(latest.current.active,request.signal);
    }
    requireAvailable(request.signal);
    return {...status(),result:true};
  }

  useLiveCommands(request => {
    if (fileCommands.has(request.command)) return handleFileCommand(request);
    if (request.command === "mind.status" && !latest.current.active && !working.current && initialOpened.current) return status();
    if (request.command === "mind.file-outline-replay") return dispatchStandaloneOutline(host.current, request);
    if (request.command !== "mind.snapshot-scene") return undefined;
    if (!isolated || !latest.current.list.length || working.current || pendingDecision.current) throw new Error("The isolated standalone workbook is unavailable");
    return prepareStandaloneScene({ host:() => host.current, commit:() => flush(), status,
      save:() => saveDocument(latest.current.active, undefined, false, request.signal), workbook:() => getDoc(latest.current.active ?? latest.current.last)?.book,
      documentAction:(action, step) => documentAction(action,step,request.signal,request.id), prepareOutlineJSON:() => prepareOutlineJSON(request.signal),
      async show(page, nextScene, style) {
        setScene(nextScene); setAppearance(style);
        if (page === "home") await home("recent",request.signal); else if (!latest.current.active) await activate(resumeTarget(),request.signal);
      },
    },request);
  });

  const current = model.list.find(doc => doc.id === model.active), last = model.list.find(doc => doc.id === model.last);
  const isHome = !current && (model.list.length > 0 || (!busy && !error));
  const decisionDoc = model.list.find(doc => doc.id === decision?.id);
  async function decide(save: boolean) {
    const pending = pendingDecision.current;
    if (!pending) return;
    if (save && !await saveDocument(pending.id)) return;
    await requestDeparture(pending.to, save ? pending.discarded : [...pending.discarded,pending.id]);
  }
  return <section ref={host} className="workbook-window" aria-label={current?.name ?? t("首页","Home")} data-shell-page={current ? "documents":"home"} data-shell-scene={scene}
    data-theme={appearance ? (appearance === "dark" ? "darkBlack" : "lightWhite") : undefined}>
    {(isHome || scene !== "gallery") && <header className="workbook-header" data-platform={platform} data-shell-element="documents.tabs" data-tauri-drag-region>
      <button type="button" data-shell-element="documents.home" aria-pressed={isHome} disabled={!!busy} onClick={() => invoke(() => showHome())} aria-label={t("首页","Home")}><House size={17}/></button>
      <div className="wb-tab-strip">{model.list.map(doc => <div className="wb-tab-group" key={doc.id} data-shell-element={"documents.tab."+doc.id} data-active={doc.id === model.active}
        draggable onDragStart={() => { dragTab.current = doc.id; }} onDragEnd={() => { dragTab.current = null; }} onDragOver={e => e.preventDefault()} onDrop={e => {
          e.preventDefault(); const source = getDoc(dragTab.current); dragTab.current = null;
          if (!source || source.id === doc.id) return;
          const state = latest.current, index = state.list.findIndex(item => item.id === doc.id);
          const list = state.list.filter(item => item !== source); list.splice(index,0,source); publish({...state,list});
        }}>
        <button className="wb-doc-tab" type="button" data-shell-element={"documents.activate."+doc.id} title={doc.path ?? doc.name} aria-pressed={doc.id === model.active} disabled={!!busy}
          onClick={() => invoke(() => switchTo(doc.id))}><FileText size={13}/><span>{doc.name}</span>{doc.saved !== doc.book && <b aria-label={t("有未保存的更改","Unsaved changes")}>•</b>}</button>
        <button type="button" className="wb-close-tab" data-shell-element={"documents.close."+doc.id} title={t("关闭文档","Close document")} aria-label={t("关闭文档","Close document")+" "+doc.name} disabled={!!busy}
          onClick={() => invoke(() => requestDeparture({kind:"tab",id:doc.id}))}><X size={12}/></button>
      </div>)}</div>
      <button type="button" data-shell-element="documents.new" aria-label={t("新建思维导图","New Mind Map")} disabled={!!busy}
        onClick={() => invoke(() => newDocument(blankWorkbook()))}><Plus size={16}/></button>
      <i data-tauri-drag-region/>
      {!isolated && <button type="button" disabled={!!busy} onClick={() => setRoute({kind:"library",section:"documents"})}><ChevronLeft size={14}/>{t("文库","Library")}</button>}
      {current && <button type="button" disabled={!!busy} onClick={() => invoke(() => saveDocument(current.id))}><Save size={14}/>{busy === "save" ? t("正在保存…","Saving…") : t("保存","Save")}</button>}
    </header>}
    {error && <div className="workbook-error" role="alert"><span>{error}</span>
      {(current?.path || !model.list.length) && <button disabled={!!busy} onClick={() => { if (current) invoke(() => requestDeparture({kind:"reload",id:current.id})); else retry(n => n+1); }}>{current ? t("从磁盘重新载入","Reload from disk") : t("重试","Retry")}</button>}
      {current && dirty(current) && !isolated && <button disabled={!!busy} onClick={() => invoke(async () => { if (await saveDocument(current.id,undefined,true)) showToast(t("副本已保存。","Copy saved.")); })}>{t("另存副本","Save a copy")}</button>}
    </div>}
    {busy === "open" && !model.list.length && <p className="workbook-loading" role="status">{t("正在读取工作簿…","Opening workbook…")}</p>}
    {isHome && <div className="workbook-home-page" data-shell-element="documents.content"><StandaloneHome key={homeVisit} isolated={isolated} resumeTitle={last?.name ?? null} initialSection={homeSection}
      templates={templates} setTemplates={setTemplates} resume={() => invoke(() => switchTo(resumeTarget()))} choose={() => invoke(chooseFile)}
      open={source => invoke(() => openPath(source))} create={newDocument}/></div>}
    {model.list.map(doc => <StandaloneDocument key={doc.id} document={doc} active={model.active === doc.id} busy={busy === "open"}
      current={getDoc} isActive={id => latest.current.active === id}
      bind={(id, editor) => { if (editor) editors.current.set(id,editor); else editors.current.delete(id); }}
      change={(id, book) => revise(id, item => item.book === book ? item : {...item,book,revision:item.revision+1})}
      input={(id, kind) => { inputEpoch.current++; if (kind === "start") composing.current.add(id); if (kind === "end") composing.current.delete(id); if (kind === "input") pendingInputs.current.add(id); }}/>)}
    <div className="wb-navigation-layer" aria-hidden="true"/>
    <dialog ref={dialog} className="workbook-leave-dialog" aria-labelledby="workbook-leave-title" onCancel={e => { if (busy) { e.preventDefault(); return; } presentDecision(null); }}>
      <h2 id="workbook-leave-title">{t("保留对工作簿的更改？","Keep your workbook changes?")}</h2><p>{decisionDoc?.name}</p>
      {error && <p role="alert">{error}</p>}
      <footer><button autoFocus disabled={!!busy} onClick={() => presentDecision(null)}>{t("继续编辑","Keep editing")}</button>
        <button disabled={!!busy} onClick={() => invoke(() => decide(false))}>{t("放弃更改","Discard changes")}</button>
        {decision?.to.kind !== "reload" && <button className="workbook-primary" disabled={!!busy} onClick={() => invoke(() => decide(true))}>{t("保存并离开","Save and leave")}</button>}
      </footer>
    </dialog>
  </section>;
}
