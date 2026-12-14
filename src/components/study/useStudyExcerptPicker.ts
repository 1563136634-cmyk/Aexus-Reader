import { useCallback, useLayoutEffect, useMemo, useReducer, useRef, useState, type RefObject } from "react";
import { api } from "../../api/tauri";
import { textFor } from "../../store/i18n";
import { useAexusFields, useAexusStore, type AppRoute } from "../../store/useAexusStore";
import type { Excerpt } from "../../types/aexus";
import type { StudyExcerptCatalog } from "../../types/studyExcerptCatalog";
import type { StudyExcerptFilterState } from "../mindmap/StudyExcerptFilter";
import { foldedText } from "../reader/readerFindText";

interface Scope {
  studyID: string;
  dbPath: string;
  route: AppRoute;
}

interface Owner {
  scope: Scope;
  host: HTMLElement;
  sequence: number;
}

interface Criteria {
  query: string;
  documentID: string | null;
  colorIndex: number | null;
  active: boolean;
}

interface Snapshot {
  owner: Owner;
  catalog?: StudyExcerptCatalog;
  criteria: Criteria;
  loading: boolean;
  error: string;
}

const initial: Criteria = { query: "", documentID: null, colorIndex: null, active: false };
const noRows: Excerpt[] = [];

// Reuse the reader's case and diacritic folding. Keep fields separate and discard DOM offsets.
function searchFields(row: Excerpt) {
  return [row.text, row.ocrText, row.commentText, ...row.tags]
    .filter((field): field is string => !!field)
    .map(field => foldedText(field).value);
}

export function useStudyExcerptPicker(studyID: string, stage: RefObject<HTMLElement | null>) {
  const { dbPath, route } = useAexusFields("dbPath", "route");
  const [epoch, nextEpoch] = useReducer((value: number) => value + 1, 0);
  const scope = useMemo<Scope>(() => ({ studyID, dbPath, route }), [studyID, dbPath, route, epoch]);
  const live = useRef<Owner | null>(null);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const state = snapshot?.owner.scope === scope ? snapshot : null;
  const owner = state?.owner;

  const owns = useCallback((session: Owner | null | undefined): session is Owner => {
    if (!session || live.current !== session || session.scope !== scope || stage.current !== session.host ||
        !session.host.isConnected || session.host.closest<HTMLElement>(".study-shell")?.dataset.studySetId !== studyID) return false;
    const current = useAexusStore.getState();
    return current.ready && current.dbPath === dbPath && current.route === route &&
      route.kind === "study" && route.studySetId === studyID &&
      current.studySets.some(row => row.id === studyID && !row.isTrashed);
  }, [scope, stage, studyID, dbPath, route]);

  const loadExcerpts = useCallback(async (quiet = false): Promise<boolean> => {
    const session = live.current;
    if (!owns(session)) return false;
    const request = ++session.sequence;
    const current = () => owns(session) && session.sequence === request;
    const publish = (patch: Partial<Pick<Snapshot, "catalog" | "loading" | "error">>) => {
      setSnapshot(previous => previous && previous.owner === session ? { ...previous, ...patch } : previous);
    };
    if (!quiet) publish({ loading: true, error: "" });
    try {
      const catalog = await api.studyExcerptCatalog(studyID);
      if (!current()) return false;
      if (catalog.studySetID !== studyID) {
        const settings = useAexusStore.getState().settings;
        throw new Error(textFor(settings.language ?? settings["ui.language"])(
          "摘录所属的学习集不一致", "The excerpt catalog belongs to a different study set"));
      }
      publish({ catalog, loading: false, error: "" });
      return true;
    } catch (reason) {
      if (current()) {
        const settings = useAexusStore.getState().settings;
        const message = String(reason) || textFor(settings.language ?? settings["ui.language"])(
          "读取摘录失败", "Could not load excerpts");
        publish({ loading: false, error: message });
      }
      return false;
    }
  }, [owns, studyID]);

  useLayoutEffect(() => {
    const host = stage.current;
    if (!host || route.kind !== "study" || route.studySetId !== studyID) return;
    const session = { scope, host, sequence: 0 };
    live.current = session;
    setSnapshot({ owner: session, criteria: initial, loading: true, error: "" });
    // Catch even an immediate return to the same route object before React commits a render.
    const unsubscribe = useAexusStore.subscribe((next, previous) => {
      if (live.current === session && (next.route !== previous.route || next.dbPath !== previous.dbPath)) {
        live.current = null;
        nextEpoch();
      }
    });
    void loadExcerpts();
    return () => {
      unsubscribe();
      if (live.current === session) live.current = null;
    };
  }, [scope, stage, route, studyID, loadExcerpts]);

  const ownsPicker = useCallback(() => owns(owner), [owner, owns]);
  const change = useCallback((patch: Partial<Criteria>) => {
    if (!owner || !owns(owner)) return;
    setSnapshot(previous => {
      if (!previous || previous.owner !== owner || (patch.active && !previous.catalog)) return previous;
      return { ...previous, criteria: { ...previous.criteria, ...patch } };
    });
  }, [owner, owns]);
  const disable = useCallback(() => change({ active: false }), [change]);

  const criteria = state?.criteria ?? initial;
  const catalog = state?.catalog;
  const excerpts = catalog?.excerpts ?? noRows;
  const { query, documentID, colorIndex, active } = criteria;
  const term = query.trim();
  const searching = term.length > 0;
  const index = useMemo(() => searching ? excerpts.map(searchFields) : null, [excerpts, searching]);
  const matches = useMemo(() => {
    if (!index && documentID === null && colorIndex === null) return excerpts;
    const needle = foldedText(term).value;
    return excerpts.filter((row, i) =>
      (documentID === null || row.documentID === documentID) &&
      (colorIndex === null || row.colorIndex === colorIndex) &&
      (!index || (!!needle && index[i].some(field => field.includes(needle)))));
  }, [excerpts, index, term, documentID, colorIndex]);
  const colors = useMemo(() => [...new Set(excerpts.map(row => row.colorIndex))].sort((a, b) => a - b), [excerpts]);
  const matchingExcerptIDs = useMemo(() => matches.map(row => row.id), [matches]);
  const excerptFilter = useMemo<StudyExcerptFilterState | undefined>(() => catalog ? {
    studySetID: catalog.studySetID, active, matchingExcerptIDs,
    virtualGroupByExcerptID: catalog.virtualGroupByExcerptID, disable,
  } : undefined, [catalog, active, matchingExcerptIDs, disable]);

  return {
    excerpts, excerptsLoaded: Boolean(catalog), exLoading: state?.loading ?? true, exError: state?.error ?? "", loadExcerpts,
    excerptFilter, criteria, change, colors, matches, ownsPicker,
  };
}

export type StudyExcerptPickerModel = ReturnType<typeof useStudyExcerptPicker>;
