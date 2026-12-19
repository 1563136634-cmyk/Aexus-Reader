import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { api } from "../api/tauri";
import { invalidateEpubAssetCache } from "../api/epubAssetCache";
import { DEFAULT_THEME_PRESET, requireThemePreset } from "../types/themePresets";
import type {
  AexusDocument,
  CategoryFolder,
  LibraryStats,
  ReviewTab,
  SkeletonDescriptor,
  StudySet,
  ThemePreset,
} from "../types/aexus";

export type AppRoute =
  | { kind: "library"; section: "documents" | "studySets" | "review" | "versions" | "backup" | "trash" }
  | { kind: "workbook"; path: string }
  | { kind: "document"; documentId: string; initialPage?: number }
  | { kind: "study"; studySetId: string; initialDocId?: string; initialPage?: number; openTocImport?: boolean }
  | { kind: "review"; studySetId?: string | null; initialTab?: ReviewTab; initialDeckName?: string };

export interface StandaloneFileStatus {
  standalone: true;
  sessionID: string;
  filePath: string | null;
  revision: number;
  fileRevision: string | null;
  isDirty: boolean;
}

export function getStandaloneFileStatus() {
  return useAexusStore.getState().standaloneFile;
}

export function getUnavailableWorkspaceRoute(originalRoute?: AppRoute): AppRoute | null {
  const { route, documents, studySets } = useAexusStore.getState();
  if (originalRoute && route !== originalRoute) return null;
  if (route.kind === "document" && !documents.some((item) => item.id === route.documentId && !item.isTrashed)) return route;
  if ((route.kind === "study" || route.kind === "review") && route.studySetId &&
      !studySets.some((item) => item.id === route.studySetId && !item.isTrashed)) return route;
  return null;
}

/** Subscribe only to the fields rendered by a component. */
export function useAexusFields<K extends keyof AexusStore>(...keys: K[]): Pick<AexusStore, K> {
  return useAexusStore(useShallow((state: AexusStore) => {
    const selected = {} as Pick<AexusStore, K>;
    for (const key of keys) selected[key] = state[key];
    return selected;
  }));
}

interface AexusStore {
  standaloneFile: StandaloneFileStatus | null;
  ready: boolean;
  bootstrapError: string | null;
  appVersion: string;
  platform: string;
  readonly headlessHost: boolean;
  dbPath: string;
  theme: ThemePreset;
  route: AppRoute;
  folders: CategoryFolder[];
  documents: AexusDocument[];
  studySets: StudySet[];
  stats: LibraryStats | null;
  settings: Record<string, string>;
  skeletons: SkeletonDescriptor[];
  activeFolderId: string | null;
  activeTag: string | null;
  libraryView: "grid" | "rows";
  historyOrigin: Extract<AppRoute,{kind:"study"|"document"}> | null;
  showOmniSearch: boolean;
  showShortcuts: boolean;
  showUpdater: boolean;
  toastMessage: string | null;
  toastId: number;
  backupNeedsReload: boolean;
  backupScheduleUnsaved: boolean;
  reviewUnsaved: boolean;

  bootstrap: () => Promise<void>;
  reloadWorkspace: (signal?: AbortSignal) => Promise<void>;
  refreshLibrary: () => Promise<void>;
  setTheme: (preset: ThemePreset) => Promise<boolean>;
  setRoute: (route: AppRoute) => void;
  setActiveFolderId: (id: string | null) => void;
  setActiveTag: (tag: string | null) => void;
  setShowOmniSearch: (v: boolean) => void;
  setShowShortcuts: (v: boolean) => void;
  setShowUpdater: (v: boolean) => void;
  setBackupNeedsReload: (v: boolean) => void;
  setBackupScheduleUnsaved: (v: boolean) => void;
  setReviewUnsaved: (v: boolean) => void;
  showToast: (msg: string) => void;
  setSetting: (key: string, value: string) => Promise<boolean>;
}

// Deleting a folder moves its children to its parent, including the open shelf.
function retainedFolder(state: AexusStore, folders: CategoryFolder[]) {
  const id = state.activeFolderId;
  if (!id || folders.some(f=>f.id===id)) return id;
  const parent = state.folders.find(f=>f.id===id)?.parentID;
  return parent && folders.some(f=>f.id===parent) ? parent : null;
}

let bootstrapTask: Promise<void> | undefined;
let libraryRevision = 0;
let workspaceRevision = 0;
let settingWriteRevision = 0;
let toastTimer: number | undefined;

// Older library reads may still publish unrelated rows after a Study commit.
const activeStudyReads = new Set<Set<string>>();

function beginStudyRead() {
  const committed = new Set<string>();
  activeStudyReads.add(committed);
  return {
    merge(incoming: StudySet[], current: StudySet[]): StudySet[] {
      if (!committed.size) return incoming;
      const retained = new Map(current.filter(row => committed.has(row.id)).map(row => [row.id, row]));
      const result: StudySet[] = [];
      for (const row of incoming) {
        if (!committed.has(row.id)) result.push(row);
        else {
          const latest = retained.get(row.id);
          if (latest) result.push(latest);
          retained.delete(row.id);
        }
      }
      return result.concat([...retained.values()]);
    },
    finish() { activeStudyReads.delete(committed); },
  };
}

/** The mounted Study owner checks its route and queue before adopting a committed receipt. */
export function adoptCommittedStudy(study: StudySet, expectedDbPath: string): boolean {
  const state = useAexusStore.getState();
  if (!state.ready || state.dbPath !== expectedDbPath || study.isTrashed) return false;
  const index = state.studySets.findIndex(row => row.id === study.id && !row.isTrashed);
  if (index < 0) return false;
  const studySets = state.studySets.slice();
  studySets[index] = study;
  for (const read of activeStudyReads) read.add(study.id);
  useAexusStore.setState({ studySets });
  return true;
}

// Serialize edits to each preference so a slower earlier write cannot overwrite a newer one.
const pendingSettings = new Map<string, Promise<string>>();

/** Serialize by public key. The caller checks ownership again before publishing the receipt. */
export function persistSetting(key: string, value: string, checkOwner?: () => void): Promise<string> {
  settingWriteRevision += 1;
  const previous = pendingSettings.get(key);
  const save = async () => {
    checkOwner?.();
    return api.setSetting(key, value);
  };
  const task = previous ? previous.then(save, save) : save();
  pendingSettings.set(key, task);
  const clear = () => {
    if (pendingSettings.get(key) === task) pendingSettings.delete(key);
  };
  void task.then(clear, clear);
  return task;
}

function reason(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

const reviewSettingKeys = [
  { key: "review.algorithm", native: "review_algorithm" },
  { key: "review.desired-retention", native: "review.fsrs.desiredRetention" },
] as const;

// Current backends resolve these in PreferenceCatalog. Older list_settings responses
// contain the original storage keys alongside defaults for the public keys.
function reviewSettings(settings: Record<string, string>) {
  const result = { ...settings };
  for (const { key, native } of reviewSettingKeys) {
    let value = settings[key];
    const legacy = settings[native]?.trim().toLowerCase();
    if (legacy && key === "review.algorithm") {
      if (["fsrs", "fsrs5", "fsrsv5"].includes(legacy)) value = "fsrs";
      if (legacy === "sm2" || legacy === "sm-2") value = "sm2";
    } else if (legacy && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(legacy)) {
      const n = Number(legacy);
      if (n >= 0.7 && n <= 0.97) value = String(n);
    }
    if (value !== undefined) result[key] = result[native] = value;
  }
  return result;
}

function englishUI(settings: Record<string, string>) {
  return /^en(?:[-_]|$)/i.test(settings.language ?? settings["ui.language"] ?? "");
}

function applyDocumentTheme(theme: ThemePreset) {
  const root = document.documentElement;
  const previous = root.dataset.theme;
  root.dataset.theme = theme;
  if (!previous || previous === theme) return;
  // WKWebView caches resolved custom-property styles on mounted buttons/selects across
  // dynamic [data-theme] changes. Flush synchronously in one turn while preserving scroll & focus.
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const scrolled: Array<[HTMLElement, number, number]> = [];
  for (const el of document.querySelectorAll<HTMLElement>("*")) {
    if (el.scrollTop !== 0 || el.scrollLeft !== 0) scrolled.push([el, el.scrollTop, el.scrollLeft]);
  }
  const previousDisplay = root.style.display;
  root.style.display = "none";
  void root.offsetHeight;
  root.style.display = previousDisplay;
  void root.offsetHeight;
  for (const [el, top, left] of scrolled) {
    el.scrollTop = top;
    el.scrollLeft = left;
  }
  if (active && active.isConnected && document.activeElement !== active) {
    active.focus({ preventScroll: true });
  }
}

export const useAexusStore = create<AexusStore>((set, get) => ({
  ready: false,
  standaloneFile: null,
  bootstrapError: null,
  backupNeedsReload: false,
  backupScheduleUnsaved: false,
  reviewUnsaved: false,
  appVersion: "",
  platform: "",
  headlessHost: false,
  dbPath: "",
  theme: DEFAULT_THEME_PRESET,
  route: { kind: "library", section: "documents" },
  folders: [],
  documents: [],
  studySets: [],
  stats: null,
  settings: {},
  skeletons: [],
  activeFolderId: null,
  activeTag: null,
  libraryView: "grid",
  historyOrigin: null,
  showOmniSearch: false,
  showShortcuts: false,
  showUpdater: false,
  toastMessage: null,
  toastId: 0,

  bootstrap: () => {
    if (bootstrapTask) return bootstrapTask;
    if (get().ready) return Promise.resolve();
    set({ bootstrapError: null });
    const hostMode = api.hostWindowMode().catch(() => null);
    bootstrapTask = Promise.all([api.bootstrap(), hostMode]).then(([state, mode]) => {
      const { settings, theme } = state;
      applyDocumentTheme(theme);
      if (mode?.headless === true) document.documentElement.dataset.headlessHost = "true";
      else delete document.documentElement.dataset.headlessHost;
      const path = mode?.mindWorkbookPath;
      set({
        ...state, headlessHost: mode?.headless === true, theme, settings: reviewSettings(settings), ready: true,
        ...(path && { route: { kind: "workbook" as const, path } }),
      });
    }).catch((error: unknown) => {
      set({ bootstrapError: reason(error) });
    }).finally(() => {
      bootstrapTask = undefined;
    });
    return bootstrapTask;
  },

  reloadWorkspace: async (signal) => {
    const generation = ++workspaceRevision;
    const check = () => {
      if (signal?.aborted || generation !== workspaceRevision) {
        throw new DOMException("Workspace reload cancelled", "AbortError");
      }
    };
    for (;;) {
      check();
      if (pendingSettings.size) {
        await Promise.allSettled([...pendingSettings.values()]);
        continue;
      }
      const writeRevision = settingWriteRevision;
      const readRevision = ++libraryRevision;
      const read = beginStudyRead();
      try {
        const snapshot = await api.bootstrap();
        check();
        if (readRevision !== libraryRevision || writeRevision !== settingWriteRevision) continue;
        const settings = reviewSettings(snapshot.settings);
        const theme = snapshot.theme;
        applyDocumentTheme(theme);
        invalidateEpubAssetCache();
        set(state => ({
          ...snapshot, settings, theme, backupNeedsReload: false,
          activeFolderId: retainedFolder(state, snapshot.folders),
          studySets: snapshot.dbPath === state.dbPath
            ? read.merge(snapshot.studySets, state.studySets) : snapshot.studySets,
        }));
        return;
      } finally {
        read.finish();
      }
    }
  },

  refreshLibrary: async () => {
    const revision = ++libraryRevision;
    const read = beginStudyRead();
    try {
      const [folders, documents, studySets, stats] = await Promise.all([
        api.listFolders(),
        api.listDocuments(true),
        api.listStudySets(true),
        api.libraryStats(),
      ]);
      if (revision === libraryRevision) set(state => ({
        folders, documents, activeFolderId: retainedFolder(state, folders), studySets: read.merge(studySets, state.studySets), stats,
      }));
    } catch (error) {
      const label = englishUI(get().settings) ? "Could not refresh the library" : "文库刷新失败";
      if (revision === libraryRevision) get().showToast(`${label} · ${reason(error)}`);
      throw error;
    } finally {
      read.finish();
    }
  },

  setTheme: (preset) => get().setSetting("theme", preset),

  setRoute: (route) => {
    const current = get().route;
    if (get().backupNeedsReload && !(route.kind === "library" && route.section === "backup")) {
      const msg = englishUI(get().settings)
        ? "Reload the library after backup restoration before navigating away."
        : "恢复备份后请先重新载入资料库，再切换到其他页面。";
      get().showToast(msg);
      return;
    }
    if (current.kind === "library" && current.section === "backup" && get().backupScheduleUnsaved &&
        !(route.kind === "library" && route.section === "backup")) {
      const msg = englishUI(get().settings)
        ? "Save or discard your backup schedule changes first."
        : "请先保存或放弃当前本机备份计划的修改。";
      get().showToast(msg);
      return;
    }
    if (current.kind === "review" && get().reviewUnsaved &&
        (route.kind !== "review" || route.studySetId !== current.studySetId)) {
      const msg = englishUI(get().settings)
        ? "Save or close the current review form first."
        : "请先保存或关闭当前复习表单编辑。";
      get().showToast(msg);
      return;
    }
    if (current.kind === "workbook" && (route.kind !== "workbook" || route.path !== current.path)) {
      const request = new CustomEvent<AppRoute>("aexus-leave-workbook", { detail: route, cancelable: true });
      if (!window.dispatchEvent(request)) return;
    }
    const historyOrigin = route.kind === "library" && route.section === "versions" &&
      (current.kind === "document" || current.kind === "study") ? current : null;
    set({ route, historyOrigin, showOmniSearch: false, showShortcuts: false, showUpdater: false });
  },
  setActiveFolderId: (id) => set({ activeFolderId: id, activeTag: null }),
  setActiveTag: (tag) => set({ activeTag: tag, activeFolderId: null }),
  setShowOmniSearch: (value) => set({ showOmniSearch: value, ...(value && { showShortcuts: false, showUpdater: false }) }),
  setShowShortcuts: (value) => set({ showShortcuts: value, ...(value && { showOmniSearch: false, showUpdater: false }) }),
  setShowUpdater: (value) => set({ showUpdater: value, ...(value && { showOmniSearch: false, showShortcuts: false }) }),
  setBackupNeedsReload: (value) => set({ backupNeedsReload: value }),
  setBackupScheduleUnsaved: (value) => set({ backupScheduleUnsaved: value }),
  setReviewUnsaved: (value) => set({ reviewUnsaved: value }),

  showToast: (message) => {
    window.clearTimeout(toastTimer);
    set(state => ({ toastMessage: message, toastId: state.toastId + 1 }));
    toastTimer = window.setTimeout(() => set({ toastMessage: null }), 3200);
  },

  setSetting: async (key, value) => {
    try {
      const normalizedKey = key.trim().toLowerCase();
      const reviewKey = reviewSettingKeys.find((pair) =>
        normalizedKey === pair.key.toLowerCase() || normalizedKey === pair.native.toLowerCase());
      const themeSetting = normalizedKey === "theme" || normalizedKey === "theme_preset";
      const languageSetting = normalizedKey === "language" || normalizedKey === "ui.language";
      const publicKey = themeSetting ? "theme" : languageSetting ? "language" : reviewKey?.key ?? key;
      const saved = await persistSetting(publicKey, themeSetting ? requireThemePreset(value) : value);
      const theme = themeSetting ? requireThemePreset(saved) : undefined;
      if (theme) applyDocumentTheme(theme);
      set((state) => ({
        settings: {
          ...state.settings, [publicKey]: theme ?? saved,
          ...(reviewKey && { [reviewKey.native]: saved }),
          ...(languageSetting && Object.hasOwn(state.settings, "ui.language") && { "ui.language": saved }),
          ...(theme && Object.hasOwn(state.settings, "theme_preset") && { theme_preset: theme }),
        },
        ...(theme && { theme }),
      }));
      return true;
    } catch (error) {
      const label = englishUI(get().settings) ? "Could not save the setting" : "设置保存失败";
      get().showToast(`${label} · ${reason(error)}`);
      return false;
    }
  },
}));
