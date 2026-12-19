import { canLeaveReader, leaveNotebookFor, useNotebookSession } from "../../store/useNotebookSession";
import { flushReaderPositions } from "./readerPersistence";
import { ReaderImmersiveChrome } from "./ReaderImmersiveChrome";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { BookOpen, FileDown, Globe, History, Maximize2, Network, Plus } from "lucide-react";
import { open as openFiles } from "@tauri-apps/plugin-dialog";
import { api } from "../../api/tauri";
import { handleNativeDocumentPointerDown, wasNativeDragClickSuppressed } from "../../store/nativeFileDrag";
import { showNativeContextMenu } from "../../api/nativeContextMenu";
import { useLiveCommands } from "../../store/liveCommands";
import { hasInputFocus } from "../../store/desktopCommands";
import { assertLiveDocument, readerBoolean, renderedTabs, reorderedTabs, confirmReaderChrome, confirmStandaloneTabs,
  getStandaloneReaderTabIDs, setStandaloneReaderTabs as setOpenIds, useStandaloneReaderTabs } from "./DirectReaderControls";
import { useAexusStore, useAexusFields } from "../../store/useAexusStore";
import type { PresentationRequest } from "../../types/presentation";
import { finishPresentation } from "../../store/presentationAck";
import { useText } from "../../store/i18n";
import type { Excerpt, ReaderToolMode } from "../../types/aexus";
import { ThemePopover } from "../common/ThemePopover";
import { DocumentReaderPane, supportedReaderTools } from "./DocumentReaderPane";
import { useReaderOrganizer } from "./useReaderOrganizer";
import { useReaderResearchCommand } from "./readerResearchCommand";
import { DocumentToolbar } from "./DocumentToolbar";
import { StudyResearchDrawer, runResearchBrowser } from "../study/StudyResearchDrawer";
import { DocumentAttachSheet } from "./DocumentAttachSheet";
import { DocumentPdfExport } from "./DocumentPdfExport";
import { DocumentBrowser } from "./DocumentBrowser";
import { DocumentTabContent, DocumentTabCloseGlyph } from "./DocumentTabContent";
import { ReaderGlyph } from "../common/ReaderGlyph";
import "./DocumentWorkspace.css";

interface Props { documentId: string; initialPage?: number }

export function DocumentWorkspace({ documentId, initialPage }: Props) {
  const { documents, folders, ready, platform, setSetting, setRoute, refreshLibrary, showToast } = useAexusFields("documents", "folders", "ready", "platform", "setSetting", "setRoute", "refreshLibrary", "showToast");
  const t = useText();
  const docs = useMemo(() => documents.filter(d => !d.isTrashed), [documents]);
  const byId = useMemo(() => new Map(docs.map(item => [item.id, item] as const)), [docs]);
  const doc = byId.get(documentId);
  useNotebookSession("document",doc?.id,flushReaderPositions);
  // A fast A → B → A switch can beat the asynchronous progress write and the next library refresh.
  const tabPages = useRef(new Map<string,number>());
  const rememberPage = useCallback((id:string, page:number) => { tabPages.current.set(id,page); }, []);
  const openIds = useStandaloneReaderTabs();
  const sidebar = useAexusStore(s => (s.settings["reader.library-visible"] ?? s.settings["reader.library_visible"]) === "true");
  const immersive = useAexusStore(s => s.settings["reader.immersive"] === "true");
  const [immersiveDockVisible,setImmersiveDockVisible]=useState(true);
  useEffect(()=>{if(immersive)setImmersiveDockVisible(true);},[immersive]);
  const tabsPreference = useAexusStore(s => (s.settings["reader.shows-tabs"] ?? s.settings["reader.shows_tabs"]) !== "false");
  const research = useAexusStore(s => (s.settings["reader.inspector-visible"] ?? s.settings["reader.inspector_visible"]) === "true");
  const [researchRequest,setResearchRequest] = useState<{id:string;text:string} | null>(null);
  const [sourceExcerpts,setSourceExcerpts] = useState<{docId:string;rows:Excerpt[]} | null>(null);
  const [excerptRevision,setExcerptRevision] = useState(0);
  const selectedTerm = useRef("");
  const root = useRef<HTMLElement>(null);
  useReaderResearchCommand({studySetID:null,documentID:documentId,getHost:()=>root.current?.dataset.organizerExpanded === 'true' ? null : root.current});
  function changeVisibility(key: string, value: boolean) {
    void setSetting(key,String(value)).catch(error => showToast(String(error)));
  }
  const setSidebar = (value: boolean) => { if(value !== sidebar) changeVisibility("reader.library-visible",value); };
  const setImmersive = (value: boolean): boolean => {
    if (value === immersive) return true;
    if (!canLeaveReader()) return false;
    changeVisibility("reader.immersive", value);
    return true;
  };
  const [surface, setSurface] = useState<"picker" | "appearance" | "attach" | "pdf-export" | null>(null);
  const [tool, setTool] = useState<ReaderToolMode>("selectText");
  const [color, setColor] = useState(1);
  const [pageJumpOwner,setPageJumpOwner]=useState<string|null>(null);
  const [navigatorRequest,setNavigatorRequest]=useState<{documentID:string;isPresented:boolean}|null>(null);
  const [jump, setJump] = useState<{ documentId: string; pageIndex: number; excerptId?:string; nonce: number } | null>(null);
  const researchLocation = useRef<{docId:string;pageIndex:number;excerptId?:string} | null>(null);
  const [importing, setImporting] = useState(false);
  const importLock = useRef(false);
  const menu = useRef<HTMLDivElement>(null);
  const [appearanceRequest, setAppearanceRequest] = useState<PresentationRequest | null>(null);
  const pendingAppearance = useRef<PresentationRequest | null>(null);
  const mountedDocument = useRef<string | null>(documentId);
  const tabs = useRef<HTMLDivElement>(null);
  const [tabOrderDrag, setTabOrderDrag] = useState<string | null>(null);
  const pageNonce = useRef(0);

  useEffect(() => {
    if (useAexusStore.getState().documents.some(d => d.id === documentId && !d.isTrashed)) setOpenIds(ids => ids.includes(documentId) ? ids : [...ids, documentId]);
    setSurface(null);
    setPageJumpOwner(null);
    setNavigatorRequest(null);
    selectedTerm.current = "";
    setResearchRequest(null);
    const location = researchLocation.current;
    researchLocation.current = null;
    setJump(location?.docId === documentId ? {documentId, pageIndex:location.pageIndex, excerptId:location.excerptId, nonce:++pageNonce.current} : null);
    setTool("selectText");
  }, [documentId]);
  useEffect(() => {
    if (initialPage !== undefined && Number.isInteger(initialPage) && initialPage >= 0) {
      setJump({ documentId, pageIndex: initialPage, nonce: ++pageNonce.current });
    }
  }, [documentId, initialPage]);

  useEffect(() => {
    if (!research || immersive) return;
    let current = true;
    api.listExcerpts(null,documentId).then(rows => {
      if (current) setSourceExcerpts({docId:documentId,rows:rows.filter(ex => ex.documentID === documentId && !ex.studySetID)});
    }).catch(error => { if (current) showToast(String(error)); });
    return () => { current = false; };
  },[research,immersive,documentId,excerptRevision,showToast]);

  const visibleIds = openIds.filter(id => byId.has(id));
  if (doc && !visibleIds.includes(doc.id)) visibleIds.push(doc.id);
  const tabCount=visibleIds.length;
  const openDocs = visibleIds.map(id => byId.get(id)!);
  const organizer = useReaderOrganizer({host:root, source:doc, tabs:openDocs, study:"", available:!immersive});
  const showTabs = tabsPreference || organizer.expanded;
  useLayoutEffect(()=>{
    const strip=tabs.current;
    if (!strip || !tabCount) return;
    function fit() {
      if (!strip) return;
      const width=strip.clientWidth;
      if (!width) return;
      const fitted=Math.max(136,Math.min(340,Math.floor(width/tabCount)));
      strip.style.setProperty("--doc-tab-width",fitted+"px");
      const active=strip.querySelector<HTMLElement>(".doc-ws-tab.active");
      if (active && strip.scrollWidth>width) {
        const offset=active.getBoundingClientRect().left-strip.getBoundingClientRect().left;
        strip.scrollLeft+=offset+(active.offsetWidth-width)/2;
      }
    }
    fit();
    const resize=new ResizeObserver(fit);
    resize.observe(strip);
    return ()=>resize.disconnect();
  },[documentId,tabCount,showTabs,immersive,ready]);
  const leave = (section: "documents" | "versions") => leaveNotebookFor({kind:"library",section});
  const goHome = () => void leave("documents");
  const openDoc = (id: string): boolean => {
    setSurface(null);
    if (id === documentId || !byId.has(id) || !canLeaveReader()) return false;
    setOpenIds(ids => ids.includes(id) ? ids : [...ids, id]);
    setRoute({ kind: "document", documentId: id });
    return true;
  };
  function closeTab(id: string): Promise<void> {
    const ids = getStandaloneReaderTabIDs();
    const index = ids.indexOf(id);
    if (index < 0 || (id === documentId && !canLeaveReader())) return Promise.resolve();
    const next = ids.filter(v => v !== id);
    setOpenIds(next);
    if (id !== documentId) return Promise.resolve();
    if (next.length) { openDoc(next[Math.min(index, next.length - 1)]); return Promise.resolve(); }
    return leave("documents");
  }

  const importFiles = useCallback(async () => {
    if (importLock.current) return;
    const origin = useAexusStore.getState().route;
    importLock.current = true;
    setImporting(true);
    try {
      const selected = await openFiles({ multiple: true, directory: false, title: t("导入文档", "Import documents") });
      if (!selected) return;
      const imported: string[] = [];
      const failures: string[] = [];
      for (const path of Array.isArray(selected) ? selected : [selected]) {
        try {
          imported.push((await api.importDocument(path, useAexusStore.getState().activeFolderId)).id);
        } catch (err) {
          failures.push(path.split(/[\\/]/).pop() + " · " + String(err));
        }
      }
      if (imported.length) {
        await refreshLibrary();
        if (useAexusStore.getState().route === origin && canLeaveReader()) {
          setOpenIds(ids => [...new Set([...ids, ...imported])]);
          setSurface(null);
          setRoute({ kind: "document", documentId: imported[0] });
        }
      }
      if (failures.length) showToast(failures.join("\n"));
    } catch (err) {
      showToast(String(err));
    } finally {
      importLock.current = false;
      setImporting(false);
    }
  }, [refreshLibrary, setRoute, showToast, t]);

  useEffect(() => {
    mountedDocument.current = documentId;
    return () => {
      const pending = pendingAppearance.current;
      mountedDocument.current = null;
      if (pending) queueMicrotask(() => {
        if (mountedDocument.current !== documentId && pendingAppearance.current === pending) {
          pendingAppearance.current = null;
          finishPresentation(pending, false, "Document reader left before appearance was applied");
        }
      });
    };
  }, [documentId]);

  useEffect(() => {
    if (!appearanceRequest || pendingAppearance.current !== appearanceRequest) return;
    const contextMatches = !!doc && (!appearanceRequest.documentID || appearanceRequest.documentID === doc.id);
    const present = surface === "appearance" && !!menu.current?.querySelector("dialog.ax-theme-right[open]");
    const applied = contextMatches && present === appearanceRequest.isPresented;
    pendingAppearance.current = null;
    finishPresentation(appearanceRequest, applied, applied ? undefined : "Document appearance did not reach the requested state");
  }, [appearanceRequest, surface, doc]);

  const requestPageJump=useCallback(async()=>{
    if (!doc || doc.format==="media" || importLock.current) return;
    const id=doc.id;
    setSurface(null);
    if (immersive) {
      if (!canLeaveReader()) return;
      try {await setSetting("reader.immersive","false");}
      catch(error) {showToast(String(error));return;}
    }
    if (mountedDocument.current===id) setPageJumpOwner(id);
  },[doc,immersive,setSetting,showToast]);

  useEffect(()=>{
    if (!pageJumpOwner) return;
    if (pageJumpOwner!==documentId || surface) {setPageJumpOwner(null);return;}
    if (immersive) return;
    const frame=requestAnimationFrame(()=>{
      if (mountedDocument.current===pageJumpOwner && !document.querySelector("dialog[open]")) {
        window.dispatchEvent(new CustomEvent("aexus-reader-jump",{detail:{documentID:pageJumpOwner}}));
      }
      setPageJumpOwner(null);
    });
    return ()=>cancelAnimationFrame(frame);
  },[pageJumpOwner,documentId,surface,immersive]);

  const requestNavigator=useCallback(async()=>{
    if (!doc || importLock.current) return;
    const id=doc.id;
    const reader=root.current?.querySelector<HTMLElement>('.ar-reader[data-reader-role="primary"]');
    const isPresented=immersive || reader?.dataset.navigatorEnabled!=="true";
    if (immersive) {
      if (!canLeaveReader()) return;
      try {await setSetting("reader.immersive","false");}
      catch(error) {showToast(String(error));return;}
    }
    if (mountedDocument.current===id) setNavigatorRequest({documentID:id,isPresented});
  },[doc,immersive,setSetting,showToast]);

  useEffect(()=>{
    if (!navigatorRequest) return;
    if (navigatorRequest.documentID!==documentId || surface || immersive) {setNavigatorRequest(null);return;}
    let frame:number;
    const present=()=>{
      const route=useAexusStore.getState().route, host=root.current;
      if (!host?.isConnected || mountedDocument.current!==documentId || route.kind!=="document" || route.documentId!==documentId) {setNavigatorRequest(null);return;}
      const reader=host.querySelector<HTMLElement>('.ar-reader[data-reader-role="primary"]');
      if (!reader || reader.dataset.readerDocumentId!==documentId) {setNavigatorRequest(null);return;}
      if (!reader.offsetWidth || !reader.offsetHeight) {frame=requestAnimationFrame(present);return;}
      window.dispatchEvent(new CustomEvent("aexus-reader-navigator",{detail:navigatorRequest}));
      setNavigatorRequest(null);
    };
    frame=requestAnimationFrame(present);
    return ()=>cancelAnimationFrame(frame);
  },[navigatorRequest,documentId,surface,immersive]);

  const toggleRecallMask=useCallback(()=>{
    const enabled=useAexusStore.getState().settings["excerpt.recall-mask"]!=="true";
    void setSetting("excerpt.recall-mask",String(enabled)).then(ok=>{
      if(ok)showToast(enabled?t("已开启荧光笔遮挡回忆模式","Recall mask enabled"):t("已关闭荧光笔遮挡回忆模式","Recall mask disabled"));
    }).catch(error=>showToast(String(error)));
  },[setSetting,showToast,t]);

  useEffect(() => {
    function nativeAction(ev: Event) {
      const id = (ev as CustomEvent<string>).detail;
      if (window.document.querySelector("dialog[open]")) return;
      if (id === "view.toggle_sidebar") {
        if (immersive) {
          if (!setImmersive(false)) return;
          setSidebar(true);
        } else {
          setSidebar(!sidebar);
        }
      }
      if (id === "file.import_docs") void importFiles();
      if (id === "export.pdf" && useAexusStore.getState().route.kind === "document") {
        if (doc?.format === "pdf") setSurface("pdf-export");
        else showToast(t("请先打开 PDF 文档。","Open a PDF document to export it."));
      }
    }
    function presentation(ev: Event) {
      const request = (ev as CustomEvent<PresentationRequest>).detail;
      if (!request || request.surface !== "appearance") return;
      if (request.studySetID || (request.documentID && request.documentID !== documentId)) {
        finishPresentation(request, false, "Appearance request belongs to another document");
        return;
      }
      const old = pendingAppearance.current;
      if (old && old.id !== request.id) finishPresentation(old, false, "Document appearance request superseded");
      pendingAppearance.current = request;
      setAppearanceRequest(request);
      if (request.isPresented) {
        if (!setImmersive(false)) {
          pendingAppearance.current = null;
          setAppearanceRequest(null);
          finishPresentation(request, false, "Finish the current reader edit before leaving immersive mode");
          return;
        }
        setSurface("appearance");
      } else {
        setSurface(current => current === "appearance" ? null : current);
      }
    }
    function key(ev: KeyboardEvent) {
      const target=ev.target instanceof Element?ev.target:document.activeElement;
      const state=useAexusStore.getState();
      if (ev.defaultPrevented || ev.repeat || ev.isComposing || ev.keyCode===229 || ev.getModifierState("AltGraph") ||
        !doc || !root.current?.isConnected || state.route.kind!=="document" || state.route.documentId!==documentId ||
        state.showOmniSearch || state.showShortcuts || importLock.current || hasInputFocus(target) ||
        (target!==document.activeElement && hasInputFocus()) || target?.closest('dialog,[role="dialog"]')) return;
      const mod=platform==="macos" ? ev.metaKey && !ev.ctrlKey : ev.ctrlKey && !ev.metaKey;
      const shiftOnly=ev.shiftKey && !ev.altKey && !ev.ctrlKey && !ev.metaKey;
      const key=ev.key.toLowerCase();
      const consume=()=>{ev.preventDefault();ev.stopImmediatePropagation();};
      if (ev.key==="Escape" && !ev.shiftKey && !ev.altKey && !ev.ctrlKey && !ev.metaKey && (surface || immersive)) {
        consume();
        if (surface) setSurface(null); else setImmersive(false);
        return;
      }
      if (surface || pageJumpOwner || organizer.expanded) return;
      if (mod && !ev.shiftKey && !ev.altKey && (key==="0" || ev.code==="Digit0")) {
        consume();void requestNavigator();return;
      }
      if ((shiftOnly && (key==="s" || ev.code==="KeyS")) ||
        (mod && ev.shiftKey && !ev.altKey && (key==="d" || ev.code==="KeyD"))) {
        consume();captureSelection();toggleResearch();return;
      }
      if ((shiftOnly && (key==="z" || ev.code==="KeyZ")) ||
        (mod && ev.shiftKey && !ev.altKey && (key==="m" || ev.code==="KeyM"))) {
        consume();toggleRecallMask();return;
      }
      if (mod && key==="g" && !ev.altKey && !ev.shiftKey && doc.format!=="media") {
        consume();void requestPageJump();
      }
    }
    function outside(ev: PointerEvent) {
      if (ev.target instanceof Element && ev.target.closest("[data-doc-popover-toggle]")) return;
      if (surface === "appearance" && ev.target instanceof Node && !menu.current?.contains(ev.target)) setSurface(null);
    }
    window.addEventListener("aexus-menu-action", nativeAction);
    window.addEventListener("aexus-presentation", presentation);
    window.addEventListener("keydown", key);
    window.addEventListener("pointerdown", outside);
    return () => {
      window.removeEventListener("aexus-menu-action", nativeAction);
      window.removeEventListener("aexus-presentation", presentation);
      window.removeEventListener("keydown", key);
      window.removeEventListener("pointerdown", outside);
    };
  }, [doc, documentId, surface, immersive, organizer.expanded, sidebar, research, platform, pageJumpOwner, importFiles, requestPageJump, requestNavigator, toggleRecallMask, setSetting, showToast, t]);

  useLiveCommands(request => {
    const aliases: Record<string,string> = {tabs:"reader.tabs",research:"reader.research",
      "reader.list-tabs":"app.reader-tabs","reader.select-tab":"app.select-reader-doc","reader.close-tab":"app.close-reader-doc"};
    const command = aliases[request.command] ?? request.command;
    const appTabs = ["app.reader-tabs","app.select-reader-doc","app.close-reader-doc"].includes(command);
    const reorder = ["tab-reorder","reader.tab-reorder","reader.tabs-reorder"].includes(command);
    const options: Record<string,{key:string;current:boolean;selector:string}> = {
      "reader.tabs": {key:"reader.shows-tabs",current:showTabs,selector:".doc-ws-tabs"},
      "reader.library": {key:"reader.library-visible",current:sidebar,selector:".doc-sidebar"},
      "reader.immersive": {key:"reader.immersive",current:immersive,selector:".doc-immersive-exit"},
    };
    options["reader.inspector"] = {key:"reader.inspector-visible",current:research,selector:".study-research"};
    const option = Object.hasOwn(options,command) ? options[command] : undefined;
    if (!appTabs && !reorder && !option && command !== "reader.research" && command !== "reader.browser") return undefined;
    const host = assertLiveDocument(request,root.current,documentId);
    // Menus and file dialogs retain ownership of their current interaction.
    const openSurface = '[role="dialog"],[role="menu"],[data-toc-menu-open]';
    if (!doc || (organizer.expanded && !appTabs && !reorder) || surface || importing || host.querySelector(openSurface)) throw new Error("The document reader is unavailable or busy");
    if (appTabs) {
      const keys = Object.keys(request.args);
      if (command === "app.reader-tabs") {
        if (keys.length || request.documentID) throw new Error("reader-tabs accepts no arguments");
        return confirmStandaloneTabs(request,documentId,visibleIds);
      }
      const target = request.args.documentID;
      if (keys.length !== 1 || !target?.trim() || (request.documentID && request.documentID !== target)) {
        throw new Error("Specify exactly one documentID");
      }
      return (async () => {
        await refreshLibrary();
        assertLiveDocument(request,root.current,documentId);
        if (host.querySelector(openSurface) || importLock.current) throw new Error("The reader is busy");
        const ids = getStandaloneReaderTabIDs();
        const index = ids.indexOf(target);
        if (index < 0) throw new Error("Reader tab not found");
        if (command === "app.select-reader-doc") {
          if (target !== documentId) openDoc(target);
          return confirmStandaloneTabs(request,target,ids);
        }
        const remaining = ids.filter(id => id !== target);
        const active = target === documentId ? remaining[Math.min(index,remaining.length-1)] ?? null : documentId;
        closeTab(target);
        return confirmStandaloneTabs(request,active,remaining);
      })();
    }
    const target = request.documentID || request.args.documentID || request.args.documentId;
    if (reorder) {
      if (!target || !showTabs || immersive || !tabs.current?.getClientRects().length) throw new Error("Reordering needs an open, visible reader tab");
      const previous = renderedTabs(host);
      if (previous.join("|") !== visibleIds.join("|")) throw new Error("Tab order is changing");
      const next = reorderedTabs(previous,target,request.args);
      setOpenIds(next);
      return confirmReaderChrome(request,host,documentId,() => {
        const actual = renderedTabs(host);
        return actual.length === next.length && actual.every((id,i) => id === next[i]);
      }).then(() => ({activeDocumentID:documentId,openDocumentIDs:renderedTabs(host)}));
    }
    if (target && target !== documentId) throw new Error("Open the requested document first");
    const openResearch = async () => {
      if (immersive) {
        if (!canLeaveReader()) throw new Error("Finish the current reader edit first");
        await setSetting("reader.immersive","false");
      }
      assertLiveDocument(request,host,documentId);
      if (!research) await setSetting("reader.inspector-visible","true");
      await confirmReaderChrome(request,host,documentId,() => {
        const drawer = host.querySelector<HTMLElement>(".study-research[data-browser-owner]");
        return drawer?.dataset.browserOwner === documentId && drawer.dataset.browserDocument === documentId && !!drawer.getClientRects().length;
      });
    };
    if (command === "reader.browser") {
      return runResearchBrowser({...request,documentID:documentId},openResearch);
    }
    if (command === "reader.research") {
      const text = request.args.text ?? request.args.value ?? request.args.query;
      if (!text?.trim()) throw new Error("Research requires a non-empty query");
      return (async () => {
        await openResearch();
        assertLiveDocument(request,host,documentId);
        setResearchRequest({id:request.id,text});
        const result = () => {
          const drawer = host.querySelector<HTMLElement>(".study-research");
          const input = drawer?.querySelector<HTMLTextAreaElement>(".study-research-query");
          return drawer?.dataset.researchRequest === request.id && drawer.getClientRects().length && input ? input.value : null;
        };
        await confirmReaderChrome(request,host,documentId,() => result() === text.replace(/\r\n?/g,"\n"));
        return {activeDocumentID:documentId,research:{requestId:request.id,query:result(),visible:true}};
      })();
    }
    if (!option) return undefined;
    if (immersive && command !== "reader.immersive") throw new Error("Exit immersive reading before changing hidden controls");
    const next = request.args.value === undefined ? option.current : readerBoolean(request.args.value,option.current);
    return (async () => {
      if (next !== option.current) {
        if (command === "reader.immersive" && !canLeaveReader()) throw new Error("Finish the current reader edit first");
        await setSetting(option.key,String(next));
      }
      await confirmReaderChrome(request,host,documentId,() => {
        const control = host.querySelector<HTMLElement>(option.selector);
        return Boolean(control?.getClientRects().length) === next;
      });
      return {activeDocumentID:documentId, preference:option.key, value:next};
    })();
  });

  if (!doc) return <section className="doc-missing" aria-live="polite"><BookOpen size={28} />
    <strong>{ready ? t("此文档已不可用", "Document unavailable") : t("正在打开文档…", "Opening document…")}</strong>
    <button onClick={goHome}>{t("返回文档库", "Back to library")}</button></section>;

  const supported=supportedReaderTools(doc.format);
  const activeTool=supported.includes(tool)?tool:"hand";
  function captureSelection() {
    const selection=window.getSelection();
    selectedTerm.current=selection?.anchorNode && root.current?.querySelector(".ar-reader")?.contains(selection.anchorNode) ? selection.toString().trim() : "";
  }
  function toggleResearch() {
    const next=immersive || !research, query=selectedTerm.current;
    if (immersive && !canLeaveReader()) return;
    void (async()=>{
      if (immersive) await setSetting("reader.immersive","false");
      if (mountedDocument.current!==documentId || !root.current?.isConnected) return;
      if (next && query) setResearchRequest({id:crypto.randomUUID(),text:query});
      await setSetting("reader.inspector-visible",String(next));
    })().catch(error=>showToast(String(error)));
  }
  function enterImmersive() { setSurface(null);setImmersive(true); }
  function openDocTabContextMenu(event: React.MouseEvent, tabId: string) {
    event.preventDefault();
    event.stopPropagation();
    const index = visibleIds.indexOf(tabId);
    if (index < 0) return;
    const hasOthers = visibleIds.length > 1;
    const hasRight = index < visibleIds.length - 1;
    const canMoveLeft = index > 0;
    const canMoveRight = index < visibleIds.length - 1;
    void showNativeContextMenu([
      { kind: "item", id: "close", label: t("关闭文档", "Close document"), enabled: true },
      { kind: "item", id: "close-others", label: t("关闭其他文档", "Close other documents"), enabled: hasOthers },
      { kind: "item", id: "close-right", label: t("关闭右侧标签页", "Close tabs to the right"), enabled: hasRight },
      { kind: "separator" },
      { kind: "item", id: "move-left", label: t("向左移动", "Move left"), enabled: canMoveLeft },
      { kind: "item", id: "move-right", label: t("向右移动", "Move right"), enabled: canMoveRight },
      { kind: "separator" },
      { kind: "item", id: "reveal", label: platform === "macos" ? t("在访达中显示原文件", "Reveal in Finder") : t("在文件资源管理器中显示原文件", "Show in File Explorer"), enabled: true },
    ]).then(result => {
      if (!result.handled || !result.selectedId) return;
      if (mountedDocument.current !== documentId || !root.current?.isConnected ||
          JSON.stringify(getStandaloneReaderTabIDs()) !== JSON.stringify(visibleIds)) return;
      if (result.selectedId === "close") closeTab(tabId);
      else if (result.selectedId === "close-others") {
        if (tabId !== documentId && !canLeaveReader()) return;
        setOpenIds([tabId]);
        if (tabId !== documentId) openDoc(tabId);
      } else if (result.selectedId === "close-right") {
        const next = visibleIds.slice(0, index + 1);
        if (!next.includes(documentId) && !canLeaveReader()) return;
        setOpenIds(next);
        if (!next.includes(documentId)) openDoc(tabId);
      } else if (result.selectedId === "move-left" && index > 0) {
        const next = [...visibleIds];
        [next[index - 1], next[index]] = [next[index], next[index - 1]];
        setOpenIds(next);
      } else if (result.selectedId === "move-right" && index < visibleIds.length - 1) {
        const next = [...visibleIds];
        [next[index + 1], next[index]] = [next[index], next[index + 1]];
        setOpenIds(next);
      } else if (result.selectedId === "reveal") {
        void api.revealDocumentSource(tabId).catch(err => showToast(String(err)));
      }
    });
  }
  const tabStrip = <div className="doc-ws-tabs" ref={tabs} role="tablist" aria-label={t("已打开的文档", "Open documents")}>
    {visibleIds.map(id => {
      const tab = byId.get(id)!;
      const nativeTabDrag = isTauri();
      return <div key={id} className={"doc-ws-tab" + (id === documentId ? " active" : "")} draggable={!nativeTabDrag}
        onContextMenu={e => openDocTabContextMenu(e, id)}
        onPointerDown={nativeTabDrag ? e => {
          let lastOverId: string | null = null;
          handleNativeDocumentPointerDown(e, () => [id], {
            verticalExitBand: () => tabs.current?.getBoundingClientRect() ?? null,
            onHorizontalReorder: (clientX, clientY) => {
              const over = document.elementFromPoint(clientX, clientY)?.closest<HTMLElement>('[role="tab"][data-document-id]');
              const overId = over?.dataset.documentId;
              if (!overId || overId === id || overId === lastOverId) return;
              lastOverId = overId;
              const current = getStandaloneReaderTabIDs().filter(v => byId.has(v));
              const from = current.indexOf(id), to = current.indexOf(overId);
              if (from < 0 || to < 0 || from === to) return;
              const next = current.filter(v => v !== id);
              next.splice(to, 0, id);
              setOpenIds(next);
            },
          });
        } : undefined}
        onDragStart={nativeTabDrag ? undefined : e => { setTabOrderDrag(id); e.dataTransfer.setData("text/plain", id); }}
        onDragEnd={() => setTabOrderDrag(null)} onDragOver={e => { if (!organizer.over(e,id) && tabOrderDrag) e.preventDefault(); }}
        onDrop={e => {
          if (organizer.drop(e,id) || !tabOrderDrag || tabOrderDrag === id) return;
          e.preventDefault();
          const next = visibleIds.filter(v => v !== tabOrderDrag);
          next.splice(visibleIds.indexOf(id), 0, tabOrderDrag);
          setOpenIds(next); setTabOrderDrag(null);
        }}>
        <button role="tab" data-document-id={id} aria-selected={id === documentId} title={tab.title} onClick={() => { if (wasNativeDragClickSuppressed()) return; openDoc(id); }}
          onKeyDown={e => {
            if (e.key === "Delete") { e.preventDefault(); closeTab(id); return; }
            if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
            e.preventDefault(); e.stopPropagation();
            const next = (visibleIds.indexOf(id) + (e.key === "ArrowLeft" ? -1 : 1) + visibleIds.length) % visibleIds.length;
            openDoc(visibleIds[next]);
            tabs.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
          }}><DocumentTabContent document={tab} active={id === documentId}/></button>
        <button className="doc-tab-close" aria-label={t("关闭", "Close") + " " + tab.title} onClick={() => closeTab(id)}><span><DocumentTabCloseGlyph/></span></button>
      </div>;
    })}
  </div>;
  const browserProps = { docs, folders, current: documentId, openIds: visibleIds, importing, onOpen: openDoc, onCloseTab: closeTab, onImport: importFiles, translate: t };
  return <section ref={root} data-organizer-expanded={organizer.expanded} data-immersive={immersive} data-immersive-dock={immersiveDockVisible} data-research-enabled={research} data-active-document={documentId} data-open-reader-tabs={JSON.stringify(visibleIds)} className="doc-ws" aria-label={t("文档阅读器", "Document reader")}>
    {!immersive && <header className={"doc-ws-title" + (platform === "macos" ? " mac" : "")} data-tauri-drag-region>
      <div><button className="doc-icon" aria-pressed={sidebar} title={t("文档侧栏", "Document sidebar")} aria-label={t("文档侧栏", "Document sidebar")} onClick={() => setSidebar(!sidebar)}><ReaderGlyph kind="sidebar" size={18}/></button>
        <button className="doc-icon" aria-label={t("返回文档库", "Back to library")} title={t("返回文档库", "Back to library")} onClick={goHome}><ReaderGlyph kind="home" size={18}/></button>
        <span className="doc-mode">{t("文档", "Document")}</span></div>
      <strong data-tauri-drag-region title={doc.title}>{doc.title}</strong>
      <button className="doc-text-btn" onClick={() => setSurface("attach")}><Network size={14} />{t("加入学习集", "Add to study set")}</button>
    </header>}
    <div className="doc-ws-body">
      {sidebar && !immersive && <DocumentBrowser {...browserProps} kind="sidebar" onClose={() => setSidebar(false)} />}
      <main className="doc-ws-stage">
        <DocumentReaderPane key={doc.id} organizer={organizer} document={doc} studySetId="" toolMode={activeTool}
          onToolChange={setTool} onExcerptCreated={()=>setExcerptRevision(v=>v+1)} onExcerptChanged={()=>setExcerptRevision(v=>v+1)} activeColorIndex={color} onSelectColor={setColor}
          initialPage={initialPage ?? (researchLocation.current?.docId===documentId ? researchLocation.current.pageIndex : tabPages.current.get(documentId))}
          onPageCommitted={rememberPage} jumpRequest={jump?.documentId === documentId ? jump : null} immersive={immersive}
          onRequestTocImportDialog={doc.format !== "media" && doc.format !== "image" ? () => {
            void (async () => {
              try {
                const created = await api.createStudySet(doc.title, [doc.id], doc.folderID ?? null);
                await refreshLibrary();
                setRoute({ kind: "study", studySetId: created.id, initialDocId: doc.id, openTocImport: true });
              } catch (err) {
                showToast(String(err));
              }
            })();
          } : undefined}
          onDocumentUpdated={() => { void refreshLibrary().catch(err => showToast(String(err))); }}
          headerCenter={showTabs ? tabStrip : undefined}
          immersiveToolbar={actions=><ReaderImmersiveChrome documents={openDocs} document={doc} actions={actions} tool={activeTool} supportedTools={supported}
            appearanceOpen={surface==="appearance"} onTool={setTool} onHome={goHome} onExit={()=>setImmersive(false)} onOpen={openDoc} onAttach={()=>setSurface("attach")} onAppearance={()=>setSurface("appearance")} onDockVisible={setImmersiveDockVisible}/>}
          directToolbar={actions=><DocumentToolbar format={doc.format} actions={actions} tool={activeTool} onTool={setTool}
            appearance={surface==="appearance"} onAppearance={()=>setSurface(current=>current==="appearance"?null:"appearance")}
            onImmersive={enterImmersive} research={research} captureSelection={captureSelection} onResearch={toggleResearch}/>}
          directMoreItems={dismiss=><>
            <button data-control-id="document.history" onClick={()=>{dismiss();void leave("versions");}}><History size={14}/>{t("历史版本…","Version history…")}</button>
            {!showTabs&&<button onClick={()=>{dismiss();setSurface("picker");}}><Plus size={14}/>{t("打开文档","Open document")}</button>}
            <label className="ar-setting-check"><input type="checkbox" checked={tabsPreference} onChange={e=>changeVisibility("reader.shows-tabs",e.target.checked)}/><span>{t("显示文档标签栏","Show document tabs")}</span></label>
            <button onClick={()=>{dismiss();enterImmersive();}}><Maximize2 size={14}/>{t("沉浸阅读","Immersive reading")}</button>
            <button onPointerDown={captureSelection} onClick={()=>{dismiss();toggleResearch();}}><Globe size={14}/>{t("研究","Research")}</button>
            {doc.format!=="media" && <button onClick={()=>{dismiss();void requestPageJump();}}>{t("跳转到页","Go to page")}</button>}
            {doc.format==="pdf" && <button onClick={()=>{dismiss();setSurface("pdf-export");}}><FileDown size={14}/>{t("导出 PDF","Export PDF")}</button>}
          </>}
          headerRightExtra={<>{showTabs && <label className="doc-ws-open-tabs" title={t("打开的标签列表", "Select an open tab")}>
            <ReaderGlyph kind="documentList" size={15}/><select value={documentId} onChange={e => openDoc(e.target.value)} aria-label={t("打开的标签列表", "Select an open tab")}>
              {visibleIds.map(id => <option key={id} value={id}>{byId.get(id)?.title}</option>)}
            </select></label>}
            <button className="doc-icon" {...organizer.createDrop} aria-label={t("打开文档", "Open document")} title={t("打开文档", "Open document")}
              onClick={() => setSurface("picker")}><Plus size={17} /></button></>} />
        {surface === "appearance" && <div ref={menu} className="doc-ws-pop"><ThemePopover anchor="right" onClose={() => setSurface(null)} reading={{documentId:doc.id, colorIndex:color, onColor:setColor, continuousPdfSpread:true, markdownPaging:true}} /></div>}
      </main>
      {research && !immersive && <StudyResearchDrawer study={null} documents={documents}
        excerpts={sourceExcerpts?.docId === documentId ? sourceExcerpts.rows : []} activeDocumentId={documentId}
        request={researchRequest} onClose={()=>{changeVisibility("reader.inspector-visible",false);setResearchRequest(null);}}
        onJump={(id,pageIndex,excerptId)=>{
          if (!docs.some(d=>d.id === id)) {showToast(t("找不到原文文档","Source document unavailable"));return;}
          if (id === documentId) {setJump({documentId:id,pageIndex,excerptId,nonce:++pageNonce.current});return;}
          if (openDoc(id)) researchLocation.current={docId:id,pageIndex,excerptId};
        }}/>}
    </div>
    {surface === "picker" && <DocumentBrowser {...browserProps} kind="picker" onClose={() => setSurface(null)} />}
    {surface === "pdf-export" && doc.format === "pdf" && <DocumentPdfExport key={doc.id} documents={[doc]} activeDocumentId={doc.id} onClose={()=>setSurface(null)}/>}
    {surface === "attach" && <DocumentAttachSheet key={doc.id} doc={doc} translate={t} onDismiss={() => setSurface(null)} />}
  </section>;
}
