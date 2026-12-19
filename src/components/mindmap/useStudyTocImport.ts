import { useLayoutEffect, useRef } from "react";
import type { Sheet, Workbook } from "../../types/aexus";
import { useAexusStore } from "../../store/useAexusStore";
import type { WorkbookReplacementReceipt } from "./WorkbookSession";
import {
  planStudyTocImport, snapshotStudyTocImportRequest,
  type StudyTocImportOptions, type StudyTocImportReceipt, type StudyTocImportRequest,
} from "./StudyTocImportPlan";

export interface StudyTocImportOwnerSnapshot {
  book: Workbook; studySetID: string | null; sheetID: string; ids: readonly string[];
  focusBranchID: string | null; revision: number | null; generation: number;
}
export interface StudyTocImportOwner {
  read(): StudyTocImportOwnerSnapshot;
  host(): HTMLElement | null;
  /** Lifecycle only: this must remain true during this import's own inert/applying interval. */
  active(): boolean;
  /** Commit live input and refuse conflicting editors or other workbook operations. */
  prepare(): Promise<boolean>;
  /** Check canCommit again at the head of the storage queue, before the one revision CAS. */
  apply(before: Workbook, next: Workbook, revision: number, canCommit: () => boolean): Promise<WorkbookReplacementReceipt>;
  select(ids: string[], sheet: Sheet): void;
  /** Optional post-import camera fit hook for bulk TOC framework creation. */
  fitWorkbook?(next: Workbook): void;
}
export interface StudyTocImportController {
  importTOC(request: StudyTocImportRequest, options: StudyTocImportOptions): Promise<StudyTocImportReceipt>;
  busy(): boolean;
}

function sameSelection(current: StudyTocImportOwnerSnapshot, initial: StudyTocImportOwnerSnapshot): boolean {
  return current.studySetID === initial.studySetID && current.sheetID === initial.sheetID &&
    current.focusBranchID === initial.focusBranchID && current.ids.length === initial.ids.length &&
    current.ids.every((id, index) => id === initial.ids[index]);
}

function storageRevision(value: number | null): number {
  if (value === null || !Number.isSafeInteger(value) || value < 0) {
    throw new Error("The study workbook has no usable storage revision.");
  }
  return value;
}

/** The reader owns the source; one mounted workbook owns the destination and its history. */
export function useStudyTocImport(owner: StudyTocImportOwner): StudyTocImportController {
  const latest = useRef(owner), alive = useRef(true), running = useRef(false), sequence = useRef(0);
  useLayoutEffect(() => { latest.current = owner; });
  useLayoutEffect(() => {
    alive.current = true;
    return () => { alive.current = false; sequence.current++; running.current = false; };
  }, []);

  async function importTOC(input: StudyTocImportRequest, options: StudyTocImportOptions): Promise<StudyTocImportReceipt> {
    if (running.current) throw new Error("A TOC import is already in progress.");
    const request = snapshotStudyTocImportRequest(input);
    if (!options || typeof options.ownsSource !== "function") throw new Error("The TOC source needs an ownership predicate.");
    const ownsSource = options.ownsSource, signal = options.signal;
    const token = ++sequence.current, element = latest.current.host();
    const dbPath = useAexusStore.getState().dbPath;
    const initial = latest.current.read(), anchor = { ...initial, ids: [...initial.ids] };
    running.current = true;
    function owns(): boolean {
      if (!alive.current || sequence.current !== token || signal?.aborted ||
          !element?.isConnected || latest.current.host() !== element || !latest.current.active()) return false;
      const state = useAexusStore.getState();
      if (state.dbPath !== dbPath || state.route.kind !== "study" || state.route.studySetId !== request.studySetID ||
          latest.current.read().studySetID !== request.studySetID) return false;
      const shell = element.closest<HTMLElement>(".study-shell[data-study-set-id]");
      if (!shell?.isConnected || shell.dataset.studySetId !== request.studySetID) return false;
      const study = state.studySets.find(value => value.id === request.studySetID && !value.isTrashed);
      const document = state.documents.find(value => value.id === request.documentID && !value.isTrashed);
      if (!study?.documentIDs.includes(request.documentID) || !document || document.pageCount !== request.pageCount) return false;
      try { return ownsSource(); } catch { return false; }
    }
    function checkScope() {
      if (!owns() || !sameSelection(latest.current.read(), anchor)) {
        throw new Error("The TOC source, study or selected parent changed before import.");
      }
    }
    function receipt(sheetID: string, revision: number, createdIDs: string[], rootIDs: string[]): StudyTocImportReceipt {
      return { studySetID: request.studySetID, documentID: request.documentID, sheetID, revision,
        createdCount: createdIDs.length, createdIDs, rootIDs };
    }
    try {
      checkScope();
      if (request.mode === "all" && !request.items.length) {
        const current = latest.current.read();
        if (!current.book.sheets.some(sheet => sheet.id === current.sheetID)) {
          throw new Error("The active TOC worksheet is unavailable.");
        }
        return receipt(current.sheetID, storageRevision(current.revision), [], []);
      }
      if (!await latest.current.prepare()) throw new Error("The pending workbook input could not be committed.");
      checkScope();
      const before = latest.current.read();
      if (before.book === anchor.book && before.generation !== anchor.generation) {
        throw new Error("The workbook was replaced and restored while preparing the TOC import.");
      }
      const revision = storageRevision(before.revision);
      if (revision === Number.MAX_SAFE_INTEGER) throw new Error("The next workbook revision cannot be represented exactly.");
      const plan = planStudyTocImport(before.book, {
        sheetID: before.sheetID, selectedTopicID: before.ids[0] ?? null, focusBranchID: before.focusBranchID,
      }, request);
      const canCommit = () => {
        if (!owns()) return false;
        const current = latest.current.read();
        return sameSelection(current, anchor) && current.book === before.book &&
          current.revision === revision && current.generation === before.generation;
      };
      if (!canCommit()) throw new Error("The workbook changed before the TOC import could be stored.");
      if (plan.workbook === before.book) return receipt(plan.sheetID, revision, [], []);
      const stored = await latest.current.apply(before.book, plan.workbook, revision, canCommit);
      if (!stored.committed) {
        throw new Error("The TOC import was not committed because its workbook or source changed.");
      }
      // Storage success is independent of local adoption or later source loss. Return the
      // acknowledged revision so retrying a UI conflict cannot duplicate the import.
      const result = receipt(plan.sheetID, stored.revision, plan.createdIDs, plan.rootIDs);
      if (stored.adopted && owns()) {
        const current = latest.current.read();
        const destination = stored.workbook.sheets.find(sheet => sheet.id === plan.sheetID);
        if (destination && current.book === stored.workbook && sameSelection(current, anchor)) {
          const selectTargets = request.mode === "single"
            ? (plan.selectCreated ? [...plan.createdIDs] : [])
            : plan.rootIDs.length ? [plan.rootIDs[0]] : [];
          if (selectTargets.length) {
            try { latest.current.select(selectTargets, destination); }
            catch { /* The import is committed even if its optional selection callback can no longer run. */ }
          }
          if (request.mode === "all") {
            try { latest.current.fitWorkbook?.(stored.workbook); } catch { /* Optional camera fit. */ }
          }
        }
      }
      return result;
    } finally {
      if (sequence.current === token) running.current = false;
    }
  }

  return { importTOC, busy: () => running.current };
}
