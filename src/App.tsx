import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { isTauri } from "@tauri-apps/api/core";
import { api } from "./api/tauri";
import { useAexusStore, type AppRoute } from "./store/useAexusStore";
import { useText } from "./store/i18n";
import { desktopCommand, keyCommand, nativeAccelerator, nativeMenuCommandAllowed, openWorkbook } from "./store/desktopCommands";
import { LiveWindow } from "./components/common/LiveWindow";
import { reportDesktopRootFailure, mountLiveControlBridge } from "./store/liveControlBridge";
import { useNativeMenuContext } from "./store/menuContext";
import { useNativeWindowTheme } from "./store/useNativeWindowTheme";
import { deliverRouteAction, releaseWorkspace } from "./store/workspaceNavigation";
import { clearNativePresentations, finishPresentation, nativePresentationPending, trackNativePresentation } from "./store/presentationAck";
import { isPresentationRequest } from "./types/presentation";
import { requestPresentation } from "./store/presentation";
import { LibraryWorkspace } from "./components/library/LibraryWorkspace";
import { OmniSearchModal } from "./components/common/OmniSearchModal";
import { ShortcutsModal } from "./components/common/ShortcutsModal";
import { AppUpdateModal } from "./components/common/AppUpdatePanel";

const workspaceLoaders = {
  document: () => import("./components/reader/DocumentWorkspace").then(m => m.DocumentWorkspace),
  study: () => import("./components/study/StudyWorkspace").then(m => m.StudyWorkspace),
  review: () => import("./components/review/ReviewWorkspace").then(m => m.ReviewWorkspace),
  workbook: () => import("./components/common/StandaloneWorkbook").then(m => m.StandaloneWorkbook),
};
type LoadedWorkspaces = { [K in keyof typeof workspaceLoaders]?: Awaited<ReturnType<typeof workspaceLoaders[K]>> };

function useWorkspaceModule(kind: AppRoute["kind"], ready: boolean) {
  const [loaded, setLoaded] = useState<LoadedWorkspaces>({});
  const [failure, setFailure] = useState<{ kind: AppRoute["kind"]; error: Error } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const mounted = ready && (kind === "library" || !!loaded[kind]);
  useEffect(() => {
    setFailure(null);
    if (!ready || kind === "library" || loaded[kind]) return;
    let current = true;
    void workspaceLoaders[kind]().then(component => {
      if (current) setLoaded(previous => ({ ...previous, [kind]: component }));
    }, reason => {
      if (current) setFailure({ kind, error: reason instanceof Error ? reason : new Error(String(reason)) });
    });
    return () => { current = false; };
  }, [ready, kind, loaded, attempt]);
  return { loaded, mounted, error: failure?.kind === kind ? failure.error : null,
    retry() { setFailure(null); setAttempt(n => n + 1); } };
}

function useDesktopEvents(ready: boolean, route: AppRoute, error: Error | null) {
  const [registration, setRegistration] = useState<{ ready: boolean; error?: Error }>({ready: !isTauri()});
  const [attempt, setAttempt] = useState(0);
  const mounted = useRef<AppRoute | null>(null);
  const failed = useRef<Error | null>(null);
  const pending = useRef<Array<{ run: () => void; fail?: (reason: Error) => void }>>([]);
  useEffect(() => {
    let active = true;
    const unlisten: UnlistenFn[] = [];
    const controls = mountLiveControlBridge();
    const subscriptions: Promise<unknown>[] = [controls.ready];
    const attach = (listener: Promise<UnlistenFn>) => {
      subscriptions.push(listener.then(stop => {
        if (active) unlisten.push(stop);
        else stop();
      }));
    };
    const whenReady = (run: () => void, fail?: (reason: Error) => void) => {
      if (mounted.current !== useAexusStore.getState().route) pending.current.push({run, fail});
      else if (failed.current) fail?.(failed.current);
      else run();
    };
    if (isTauri()) {
      attach(listen<string>("aexus://menu", ({payload}) => {
        if (!active || typeof payload !== "string") return;
        // Native menu accelerators do not pass through the dialog's DOM key handler.
        if (!nativeMenuCommandAllowed(payload)) return;
        whenReady(() => desktopCommand(payload));
      }));
      attach(listen<unknown>("aexus://presentation", ({payload}) => {
        if (!active || !isPresentationRequest(payload) || !trackNativePresentation(payload)) return;
        whenReady(() => { if (nativePresentationPending(payload)) void requestPresentation(payload); },
          reason => finishPresentation(payload, false, reason.message));
      }, {target:{kind:"WebviewWindow",label:"main"}}));
    }
    const onKey = (event: KeyboardEvent) => {
      const id = keyCommand(event);
      if (!id) return;
      if (isTauri() && nativeAccelerator(id)) return;
      event.preventDefault();
      whenReady(() => desktopCommand(id));
    };
    const onPresentation = (event: WindowEventMap["aexus-request-presentation"]) =>
      whenReady(() => requestPresentation(event.detail), reason => finishPresentation(event.detail, false, reason.message));
    const onOpen = () => whenReady(() => { void openWorkbook(); });
    const onRestore = (event: PageTransitionEvent) => {
      if (event.persisted) { setRegistration({ready: !isTauri()}); setAttempt(value => value + 1); }
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("aexus-request-presentation", onPresentation);
    window.addEventListener("aexus-open-workbook", onOpen);
    window.addEventListener("pageshow", onRestore);
    void Promise.all(subscriptions).then(() => {
      if (active) setRegistration({ready: true});
    }, reason => {
      if (active) setRegistration({ready: false, error: reason instanceof Error ? reason : new Error(String(reason))});
    });
    return () => {
      active = false;
      controls.unmount();
      clearNativePresentations();
      mounted.current = null;
      pending.current.length = 0;
      unlisten.forEach(stop => stop());
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("aexus-request-presentation", onPresentation);
      window.removeEventListener("aexus-open-workbook", onOpen);
      window.removeEventListener("pageshow", onRestore);
    };
  }, [attempt]);

  useEffect(() => {
    if (useAexusStore.getState().route !== route) return;
    const failure = registration.error ?? error;
    mounted.current = (ready && registration.ready) || failure ? route : null;
    failed.current = failure ?? null;
    if (mounted.current) deliverRouteAction(route, failure);
    while (mounted.current === useAexusStore.getState().route && pending.current.length) {
      const action = pending.current.shift()!;
      if (failure) action.fail?.(failure); else action.run();
    }
    return () => releaseWorkspace(route);
  }, [ready, route, error, registration]);
  return {...registration, retry() {
    setRegistration({ready: !isTauri()});
    setAttempt(value => value + 1);
  }};
}

// Preserve React's normal uncaught-error path while the native caller retains the original reason.
class DesktopErrorReporter extends React.Component<React.PropsWithChildren> {
  componentDidCatch(error: Error, info: React.ErrorInfo) {
    reportDesktopRootFailure(error, info.componentStack);
    throw error;
  }
  render() { return this.props.children; }
}

export function App() {
  return isTauri() ? <DesktopErrorReporter><ReaderApp /></DesktopErrorReporter> : <ReaderApp />;
}

function Toast() {
  const message = useAexusStore(s => s.toastMessage);
  const toastId = useAexusStore(s => s.toastId);
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current as (HTMLDivElement & { showPopover?: () => void; hidePopover?: () => void }) | null;
    if (!message || !el || typeof el.showPopover !== "function") return;
    try { el.hidePopover?.(); } catch { /* not currently open */ }
    try { el.showPopover(); } catch { /* popover already open or unsupported */ }
  }, [toastId, message]);
  if (!message) return null;
  return createPortal(
    <div ref={ref} popover="manual" className="aexus-toast" role="status">{message}</div>,
    document.body
  );
}

function ReaderApp() {
  const bootstrap = useAexusStore(s => s.bootstrap);
  const ready = useAexusStore(s => s.ready);
  const error = useAexusStore(s => s.bootstrapError);
  const route = useAexusStore(s => s.route);
  const t = useText();
  useEffect(() => { document.documentElement.lang = t("zh-CN", "en"); }, [t]);
  useEffect(() => {
    const blockFileNavigation = (event: DragEvent) => {
      if (event.defaultPrevented) return;
      const types = event.dataTransfer?.types ? Array.from(event.dataTransfer.types) : [];
      const inEditable = event.target instanceof Element && Boolean(event.target.closest('input,textarea,[contenteditable]:not([contenteditable="false"])'));
      if (types.includes("Files") || (types.includes("text/uri-list") && !inEditable)) {
        event.preventDefault();
        if (event.type === "dragover" && event.dataTransfer) event.dataTransfer.dropEffect = "none";
      }
    };
    window.addEventListener("dragover", blockFileNavigation);
    window.addEventListener("drop", blockFileNavigation);
    return () => {
      window.removeEventListener("dragover", blockFileNavigation);
      window.removeEventListener("drop", blockFileNavigation);
    };
  }, []);
  useEffect(() => {
    if (!ready || !isTauri()) return;
    let active = true;
    let chain = Promise.resolve();
    const drainExternalFiles = () => {
      chain = chain.then(async () => {
        if (!active) return;
        const paths = await api.takePendingOpenFiles().catch(() => []);
        if (!paths.length || !active) return;
        let lastDocId: string | null = null;
        for (const path of paths) {
          if (!active) return;
          try {
            const doc = await api.openExternalDocument(path);
            lastDocId = doc.id;
          } catch (err) {
            useAexusStore.getState().showToast(String(err));
          }
        }
        if (lastDocId && active) {
          await useAexusStore.getState().refreshLibrary().catch(() => {});
          if (active) useAexusStore.getState().setRoute({ kind: "document", documentId: lastDocId });
        }
      });
    };
    drainExternalFiles();
    let stop: UnlistenFn | undefined;
    void listen("aexus://open-external-files", () => {
      if (active) drainExternalFiles();
    }).then(fn => {
      if (active) stop = fn;
      else fn();
    });
    return () => {
      active = false;
      stop?.();
    };
  }, [ready]);
  const workspace = useWorkspaceModule(route.kind, ready);
  const { document: DocumentWorkspace, study: StudyWorkspace, review: ReviewWorkspace, workbook: StandaloneWorkbook } = workspace.loaded;
  const desktop = useDesktopEvents(workspace.mounted, route, workspace.error);
  const mounted = workspace.mounted && desktop.ready;
  useNativeMenuContext(mounted);
  useNativeWindowTheme();
  const problem = error || desktop.error?.message || workspace.error?.message;
  function retry() {
    if (error) void bootstrap();
    if (desktop.error) desktop.retry();
    if (workspace.error) workspace.retry();
  }

  return <div className="aexus-shell">
    {!mounted ? <main className="aexus-startup" aria-live="polite" aria-busy={!problem}>
      <div className="drag-rail" data-tauri-drag-region />
      <h1>{ready ? (problem ? t("工作区未能打开", "Could not open the workspace") : t("正在打开工作区", "Opening workspace")) :
        (problem ? t("文库未能打开", "Could not open the library") : t("正在打开文库", "Opening library"))}</h1>
      {problem ? <>
        <p>{problem}</p>
        <button type="button" className="pill-btn primary" onClick={retry}>{t("重试", "Retry")}</button>
        {ready && <button type="button" className="pill-btn" onClick={() => useAexusStore.getState().setRoute({kind:"library",section:"documents"})}>{t("返回资料库", "Back to library")}</button>}
      </> : <progress aria-label={t("正在载入", "Loading")} />}
    </main> : <>
      {route.kind === "library" && <LibraryWorkspace />}
      {route.kind === "document" && DocumentWorkspace && <DocumentWorkspace documentId={route.documentId} initialPage={route.initialPage} />}
      {route.kind === "study" && StudyWorkspace && <StudyWorkspace key={route.studySetId} studySetId={route.studySetId}
        initialDocId={route.initialDocId} initialPage={route.initialPage} openTocImport={route.openTocImport} />}
      {route.kind === "review" && ReviewWorkspace && <ReviewWorkspace key={route.studySetId || "all"} studySetId={route.studySetId} initialTab={route.initialTab} initialDeckName={route.initialDeckName} />}
      {route.kind === "workbook" && StandaloneWorkbook && <StandaloneWorkbook key={route.path} path={route.path} />}
    </>}
    {ready && desktop.ready && <>
      <LiveWindow />
      <OmniSearchModal />
      <ShortcutsModal />
      <AppUpdateModal />
    </>}
    <Toast />
  </div>;
}
