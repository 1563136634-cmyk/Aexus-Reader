import { api } from "../../api/tauri";
import { useAexusStore } from "../../store/useAexusStore";
import type { Workbook } from "../../types/aexus";
import type { RecordedWorkbookCommit } from "../../types/studyHistory";
import type { StudyWorkbookEnvelope as Envelope } from "../../types/studyWorkbook";
import { StudyHistoryLedger, type HistoryIntent, type StudyHistorySummary } from "./StudyHistoryLedger";
import { WorkbookHistoryLease } from "./WorkbookHistoryLease";
import {
  WorkbookRecordedEdits, dispatchEdit, historyIntent, planHistory, verifyCommit,
  type HistoryGuard, type HistoryOperation, type LocalEdit, type ReplacementOptions,
} from "./WorkbookRecordedEdits";
import { rejectedByCore, sameRecord, type WorkbookInterruption } from "./WorkbookRecordProtection";

export interface WorkbookCanonicalPublication {
  source: Workbook;
  workbook: Workbook;
  revision: number;
}
export type WorkbookReplacementReceipt =
  | { committed: false }
  | { committed: true; revision: number; workbook: Workbook; adopted: boolean };
interface SessionState {
  book: Workbook | null;
  revision: number;
  dirty: boolean;
  saving: boolean;
  error: string;
  conflict: Envelope | null;
  publication: WorkbookCanonicalPublication | null;
  blocked: WorkbookInterruption | null;
  history: StudyHistorySummary;
}

const sessions = new Map<string, WorkbookSession>();
export function studySession(id: string) {
  const key = JSON.stringify([useAexusStore.getState().dbPath, id]);
  let session = sessions.get(key);
  if (!session) {
    session = new WorkbookSession(id);
    sessions.set(key, session);
  }
  return session;
}

// A restored study can reuse a deleted ID with a lower revision. Drop only
// detached clean sessions, never a draft, a conflict or an editor still saving.
export function invalidateRestoredWorkbooks(studyId?:string) {
  const db = useAexusStore.getState().dbPath;
  for (const [key,session] of sessions) {
    if ((!studyId || session.id===studyId) && session.canDiscard(db)) sessions.delete(key);
  }
}

const autosaveDelay = 100;
const editLabel = ["编辑导图", "Edit Mind Map"] as const;

export class WorkbookSession {
  private readonly dbPath = useAexusStore.getState().dbPath;
  private ledger = new StudyHistoryLedger();
  private edits = new WorkbookRecordedEdits();
  private state: SessionState = {
    book:null, revision:0, dirty:false, saving:false, error:"", conflict:null, publication:null,
    blocked:null, history:this.ledger.snapshot(),
  };
  private readonly listeners = new Set<() => void>();
  private tail: Promise<void> = Promise.resolve();
  private pendingOperations = 0;
  private reading: Promise<boolean> | null = null;
  private scheduled?: ReturnType<typeof setTimeout>;
  private base: Workbook | null = null;
  private epoch = 0;
  private lease: WorkbookHistoryLease | null = null;

  canDiscard(db:string) {
    return this.dbPath===db && !this.lease && !this.state.dirty && !this.state.saving &&
      !this.state.conflict && !this.state.blocked && !this.edits.pending;
  }

  captureOwner = (): (() => boolean) => {
    const lease = this.lease;
    if (!lease?.active()) return () => false;
    return () => this.lease === lease && lease.active();
  };

  // Preflight only. A dispatched restore itself counts as a pending operation.
  canRestoreTitleWithDraft = ():boolean => {
    const {book, dirty, saving, error, conflict, blocked} = this.state;
    return !!this.lease?.initialized && this.lease.active() && this.pendingOperations === 0 &&
      this.reading === null && this.scheduled === undefined && !this.edits.pending &&
      !!book && this.base === book && !dirty && !saving && !error && !conflict && !blocked;
  };

  constructor(readonly id: string) {}

  snapshot = () => this.state;
  lastSaved = () => this.base;
  canonicalPublication = () => this.state.publication;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private update(patch:Partial<SessionState>) {
    this.state = {...this.state, ...patch, history:this.ledger.snapshot(this.edits.intents)};
    for (const listener of this.listeners) listener();
  }

  // All loads, saves and conflict resolutions for this study share one serialization queue.
  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    // Count work as soon as it is requested, including work waiting behind an active read.
    this.pendingOperations++;
    const result = this.tail.then(operation).finally(() => { this.pendingOperations--; });
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }

  private cancelAutosave() {
    clearTimeout(this.scheduled);
    this.scheduled = undefined;
  }

  mount = (ownerKey:string, owns:()=>boolean) => {
    if (this.lease) this.release(this.lease);
    const lease = new WorkbookHistoryLease(ownerKey, this.dbPath, owns);
    this.lease = lease;
    if (!this.state.blocked) {
      this.ledger = new StudyHistoryLedger();
      this.update({});
      // A cached workbook can mount before its wrapper's passive load effect.
      // Queue initialization first. Never await another queued load inside this tail.
      void this.load().then(loaded => {
        if (loaded && this.lease === lease) lease.initialized = true;
      });
      void this.enqueue(async () => {
        if (!lease.active() || !lease.initialized || !this.base || this.state.blocked || this.state.error) return;
        try { await lease.open(this.id); }
        catch (reason) { if (lease.active()) this.update({error:String(reason)}); }
      });
    }
    return () => this.release(lease);
  };

  private release(lease:WorkbookHistoryLease) {
    if (lease !== this.lease) return;
    lease.revoke();
    this.lease = null;
    this.cancelAutosave();
    if (this.edits.pending && !this.state.blocked)
      this.stop(new Error("The study editor closed with unsaved changes."));
    void this.enqueue(() => lease.close()).then(() => {
      if (!this.lease && this.canDiscard(this.dbPath)) {
        const key = JSON.stringify([this.dbPath, this.id]);
        if (sessions.get(key) === this) sessions.delete(key);
      }
    }, reason => {
      if (!this.lease && !this.state.blocked) this.update({error:String(reason)});
    });
  }

  private stop(reason:unknown, commit:RecordedWorkbookCommit|null = null, draft = this.state.book) {
    this.cancelAutosave();
    if (!draft) { this.update({error:String(reason)}); return; }
    const blocked = {reason, commit, draft};
    this.update({error:String(reason), blocked, conflict:commit, publication:null});
  }

  private publish(saved:Envelope, source?:Workbook) {
    this.epoch++;
    this.base = saved.workbook;
    const publication = source ? {source, workbook:saved.workbook, revision:saved.revision} : null;
    this.update({book:saved.workbook, revision:saved.revision, dirty:false, conflict:null, blocked:null, error:"", publication});
  }

  record = (source:Workbook, next:Workbook, options:LocalEdit):symbol|null => {
    if (!this.lease?.active() || this.state.book !== source)
      throw new Error("The study changed before this edit could be recorded.");
    const key = this.edits.record(source, next, options);
    this.epoch++;
    this.update({book:next, dirty:true, publication:null});
    this.cancelAutosave();
    if (!this.state.blocked && !this.state.conflict && !this.state.error)
      this.scheduled = setTimeout(() => void this.flush(), autosaveDelay);
    return key;
  };

  setBook = (book:Workbook) => {
    const source = this.state.book;
    if (!source) throw new Error("The study workbook is not loaded.");
    this.record(source, book, {label:editLabel});
  };

  cancelPending = (key:symbol):Workbook|null => {
    if (!this.lease?.active() || this.state.blocked || this.state.conflict) return null;
    // If a prior redo exists, a local pop would resurrect it. Let the existing
    // recorded flush + undo branch retire it at the real Core boundary instead.
    if (this.ledger.snapshot().redo) return null;
    const source = this.edits.cancel(key, this.state.book);
    if (!source) return null;
    this.epoch++;
    const dirty = this.edits.pending;
    if (!dirty) this.cancelAutosave();
    const book = dirty ? source : this.base ?? source;
    this.update({book, dirty, publication:null});
    return book;
  };

  flush = ():Promise<boolean> => {
    this.cancelAutosave();
    const lease = this.lease;
    return this.enqueue(() => this.savePending(lease));
  };

  appendTopicComment = (
    topicId: string,
    text: string,
    label: readonly [string, string],
    sourceCardId?: string | null,
  ): Promise<"added" | "duplicate" | "failed"> => {
    this.cancelAutosave();
    const lease = this.lease;
    return this.enqueue<"added" | "duplicate" | "failed">(async () => {
      if (!await this.savePending(lease)) return "failed";
      if (!lease?.active() || lease !== this.lease || this.state.blocked || this.state.conflict || !this.state.book) {
        return "failed";
      }
      const {book,revision} = this.state;
      if (!book) return "failed";
      const epoch = this.epoch, ledger = this.ledger;
      const ready = () => this.ledger === ledger && this.ownsHead(lease,book,revision,epoch);
      if (!ready()) return "failed";
      const scope = await lease.open(this.id).catch(reason => {
        if (ready()) this.update({error:String(reason)});
        return null;
      });
      if (!scope || !ready()) return "failed";
      const intent = historyIntent(label);
      this.update({saving:true,error:""});
      try {
        if (!ready()) return "failed";
        const plan = ledger.planSave(intent);
        let saved:RecordedWorkbookCommit;
        try {
          const res = await api.appendStudyTopicCommentRecorded(scope, revision, topicId, text, plan.historyGroupId, sourceCardId);
          if (res.status === "duplicate" || !res.commit) {
            ledger.adoptSave(intent,null);
            return res.status === "duplicate" && ready() ? "duplicate" : "failed";
          }
          verifyCommit(res.commit,revision,"workbook");
          saved = res.commit;
        } catch (reason) {
          if (!rejectedByCore(reason)) this.stop(reason);
          else {
            ledger.adoptSave(intent,null);
            if (ready()) this.update({error:reason.message});
          }
          return "failed";
        }
        try {
          // A concurrent preview or remount must not be replaced by this receipt.
          if (!ready()) throw new Error("The study changed while appending the definition.");
          this.publish(saved);
          if (ledger !== this.ledger || !this.ownsHead(lease,saved.workbook,saved.revision,epoch+1))
            throw new Error("The definition was superseded during publication.");
          ledger.adoptSave(intent,saved.history);
          this.update({});
          return "added";
        } catch (reason) {
          this.stop(reason,saved);
          return "failed";
        }
      } finally {
        this.update({ saving: false });
      }
    });
  };

  private async savePending(lease:WorkbookHistoryLease|null):Promise<boolean> {
    if (this.state.blocked || this.state.conflict || this.dbPath !== useAexusStore.getState().dbPath) return false;
    if (!this.edits.pending) return !!this.state.book && !this.state.dirty;
    if (!lease?.active() || lease !== this.lease || !this.base || !lease.initialized) return false;
    this.update({saving:true, error:""});
    try {
      const scope = await lease.open(this.id);
      while (this.edits.pending) {
        if (!lease.active() || this.state.blocked) return false;
        const job = this.edits.head;
        const startRevision = this.state.revision;
        let revision = startRevision;
        job.dispatched = true;
        let saved: RecordedWorkbookCommit | null = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            saved = await dispatchEdit(scope, this.ledger, revision, job);
            break;
          } catch (reason) {
            // If an in-app Reader action (e.g. excerpt capture/color/delete) advanced the
            // study revision while our autosave was queued, rebase up to 3 times against the
            // latest revision without mutating this.base/state.revision mid-flight.
            if (attempt < 2 && rejectedByCore(reason) && reason.code === "revisionConflict" && lease.active() && !this.state.blocked) {
              const remote = await api.getStudyWorkbook(this.id);
              if (!lease.active() || this.state.blocked || !Number.isSafeInteger(remote.revision) || remote.revision <= revision) {
                throw reason;
              }
              revision = remote.revision;
              continue;
            }
            throw reason;
          }
        }
        if (!saved) throw new Error("Unable to save workbook edit.");
        verifyCommit(saved, revision, job.intent ? "workbook" : "setActiveSheet");
        try {
          if (!lease.active() || this.state.blocked || this.state.revision !== startRevision)
            throw new Error("The editor changed while saving the study.");
          this.edits.confirm(job, this.ledger, saved);
        } catch (reason) {
          this.stop(reason, saved);
          return false;
        }
        if (this.edits.pending) {
          // Confirm the prefix without showing it over a newer preview. Core receives
          // the next job's original source and merges only its authorized changes.
          this.base = saved.workbook;
          this.update({revision:saved.revision, publication:null});
        } else {
          this.publish(saved, job.workbook);
        }
      }
      return !this.state.blocked && !this.state.dirty;
    } catch (reason) {
      this.stop(reason);
      return false;
    } finally {
      this.update({saving:false});
    }
  }

  private ownsHead(lease:WorkbookHistoryLease, book:Workbook, revision:number, epoch:number) {
    return lease === this.lease && lease.active() && this.epoch === epoch &&
      this.state.book === book && this.state.revision === revision && !this.state.dirty &&
      !this.state.conflict && !this.state.blocked;
  }

  applyReplacement = async (
    expected:Workbook, next:Workbook, revision:number, canCommit?:()=>boolean,
    canAdopt?:(canonical:Workbook)=>boolean, options?:ReplacementOptions,
  ):Promise<boolean> => {
    const receipt = await this.applyReplacementResult(expected, next, revision, canCommit, canAdopt, options);
    return receipt.committed && receipt.adopted;
  };

  applyReplacementResult = (
    expected:Workbook, next:Workbook, revision:number, canCommit?:()=>boolean,
    canAdopt?:(canonical:Workbook)=>boolean, options:ReplacementOptions = {},
  ):Promise<WorkbookReplacementReceipt> => {
    const lease = this.lease, epoch = this.epoch;
    const ready = () => !!lease && this.ownsHead(lease, expected, revision, epoch) && canCommit?.() !== false;
    return this.enqueue<WorkbookReplacementReceipt>(async () => {
      if (!lease || !ready()) return {committed:false};
      const scope = await lease.open(this.id);
      if (!ready()) return {committed:false};
      const request = historyIntent(options.label ?? editLabel, options.group);
      const {edit} = options;
      const intent:HistoryIntent = edit?.kind === "cardTitle" ? {
        ...request, cardTitle:Object.freeze({kind:edit.kind, sheetId:edit.sheetId, topicId:edit.topicId}),
      } : request;
      this.update({saving:true, error:""});
      try {
        if (!ready() || options.canDispatch?.() === false) return {committed:false};
        let saved:RecordedWorkbookCommit;
        try {
          saved = await dispatchEdit(scope, this.ledger, revision, {source:expected, workbook:next, intent}, edit);
          verifyCommit(saved, revision, edit?.kind ?? "workbook");
        } catch (reason) {
          if (!rejectedByCore(reason)) {
            this.stop(reason, null, this.state.book === expected ? next : this.state.book);
            throw reason;
          }
          this.update({error:reason.message});
          return {committed:false};
        }
        const receipt = {committed:true as const, revision:saved.revision, workbook:saved.workbook};
        try {
          if (!ready() || canAdopt?.(saved.workbook) === false ||
              !this.ownsHead(lease, expected, revision, epoch))
            throw new Error("The study changed before the saved edit could be adopted.");
          this.publish(saved);
          if (!this.ownsHead(lease, saved.workbook, saved.revision, epoch + 1))
            throw new Error("The saved workbook was superseded during publication.");
          this.ledger.adoptSave(intent, saved.history);
          this.update({});
          return {...receipt, adopted:true};
        } catch (reason) {
          this.stop(reason, saved, this.state.book === expected ? next : this.state.book);
          return {...receipt, adopted:false};
        }
      } finally {
        this.update({saving:false});
      }
    });
  };

  performHistory = (op:HistoryOperation, guard:HistoryGuard):Promise<void> => {
    const lease = this.lease, epoch = this.epoch, {book, revision} = this.state;
    return this.enqueue(async () => {
      if (!lease || !book) throw new Error("History requires a mounted study editor.");
      let published:RecordedWorkbookCommit|null = null;
      const check = () => {
        guard.check();
        const valid = published ? this.ownsHead(lease, published.workbook, published.revision, epoch + 1)
          : this.ownsHead(lease, book, revision, epoch);
        if (!valid) throw new Error("The study changed during the history operation.");
      };
      check();
      const scope = await lease.open(this.id);
      check();
      const operation = planHistory(scope, this.ledger, revision, op);
      this.update({saving:true, error:""});
      try {
        check();
        let commit:RecordedWorkbookCommit;
        try {
          commit = await operation.dispatch();
          verifyCommit(commit, revision, op.kind);
        } catch (reason) {
          if (!rejectedByCore(reason)) this.stop(reason);
          throw reason;
        }
        try {
          check();
          const publish = () => {
            if (published) throw new Error("The workbook has already been published.");
            check();
            published = commit;
            this.publish(commit);
          };
          const adopted = await guard.adopt(commit, publish, check);
          if (!published || !adopted) throw new Error("The committed study was not adopted by its original editor.");
          check();
          operation.adopt(commit);
          this.update({});
        } catch (reason) {
          this.stop(reason, commit, this.state.book === commit.workbook ? book : this.state.book);
          throw reason;
        }
      } finally {
        this.update({saving:false});
      }
    });
  };

  private async adoptRead(remote:Envelope, reset = false):Promise<Envelope> {
    if (!Number.isSafeInteger(remote.revision) || remote.revision < this.state.revision)
      throw new Error("The study returned a stale workbook revision.");
    const changed = remote.revision !== this.state.revision;
    if (!reset && !changed && this.base && sameRecord(this.base, remote.workbook)) {
      if (this.state.error) this.update({error:""});
      return {workbook:this.base, revision:remote.revision};
    }
    const prior = this.lease;
    if (reset || changed) {
      this.ledger = new StudyHistoryLedger();
      this.edits = new WorkbookRecordedEdits();
    }
    this.publish(remote);
    if (prior && (reset || changed)) await prior.close();
    return remote;
  }

  // The layout CLI has already committed its own transaction. This path may only read
  // that transaction; an autosave, pending input or another queued operation wins.
  refreshLayout = async (canAdopt: () => boolean): Promise<Envelope> => {
    const initial = this.state;
    const {book, revision} = initial;
    const epoch = this.epoch;
    if (!book) throw new Error("Layout reload requires a loaded workbook");
    const assertIdle = (expectedOperations: number) => {
      if (this.dbPath !== useAexusStore.getState().dbPath || !canAdopt()) throw new Error("Layout reload cancelled because the editor is busy, changed or no longer active");
      if (this.epoch !== epoch || this.state !== initial || this.state.book !== book || this.state.revision !== revision) {
        throw new Error("Workbook changed during layout reload");
      }
      if (this.state.conflict || this.state.blocked) throw new Error("Resolve the workbook revision conflict before reloading its layout");
      if (this.state.dirty || this.state.saving || this.scheduled !== undefined) {
        throw new Error("Layout reload deferred because the workbook has pending edits or a save");
      }
      if (this.reading !== null || this.pendingOperations !== expectedOperations) {
        throw new Error("Layout reload deferred because another workbook operation is active or queued");
      }
    };
    assertIdle(0);
    return this.enqueue(async () => {
      assertIdle(1);
      let remote: Envelope;
      try {
        remote = await api.getStudyWorkbook(this.id);
      } catch (reason) {
        assertIdle(1);
        throw new Error("Unable to read the committed workbook for layout reload: " + String(reason));
      }
      assertIdle(1);
      const refreshed = await this.adoptRead(remote);
      if (this.state.book !== refreshed.workbook || this.state.dirty || this.state.revision !== refreshed.revision)
        throw new Error("Workbook changed while publishing the refreshed layout");
      return refreshed;
    });
  };

  load = ():Promise<boolean> => {
    if (this.reading) return this.reading;
    const pending = this.enqueue(async () => {
      if (this.state.blocked || this.state.conflict || this.dbPath !== useAexusStore.getState().dbPath) return false;
      const lease = this.lease;
      if (this.state.dirty && lease?.initialized && !await this.savePending(lease)) return false;
      const epoch = this.epoch;
      try {
        const remote = await api.getStudyWorkbook(this.id);
        if (this.state.blocked || this.state.conflict || this.dbPath !== useAexusStore.getState().dbPath) return false;
        if (epoch !== this.epoch || this.state.dirty) {
          if (remote.revision !== this.state.revision) {
            this.cancelAutosave();
            this.update({conflict:remote, error:"workbook-revision-conflict", publication:null});
            return false;
          }
        } else {
          await this.adoptRead(remote);
        }
        if (lease && this.lease === lease) lease.initialized = true;
        return true;
      } catch (reason) {
        this.update({error:String(reason)});
        return false;
      }
    });
    this.reading = pending;
    const cleanup = () => { if (this.reading === pending) this.reading = null; };
    void pending.then(cleanup, cleanup);
    return pending;
  };

  // A native backup dialog can outlive an editor or a later local edit.
  restoreRemoteAfterBackup = (
    backedUp:Workbook, conflict:Envelope|null, blocked:WorkbookInterruption|null = null,
  ):Promise<boolean> => {
    const lease = this.lease, epoch = this.epoch;
    const current = () => !!(conflict || blocked) && this.epoch === epoch && this.lease === lease &&
      !!lease?.active() && this.state.book === backedUp && this.state.conflict === conflict &&
      this.state.blocked === blocked;
    return this.enqueue(async () => {
      if (!current()) return false;
      try {
        const latest = await api.getStudyWorkbook(this.id);
        if (!current()) return false;
        this.cancelAutosave();
        await this.adoptRead(latest, true);
        if (lease) lease.initialized = true;
        return this.lease === lease && this.state.book === latest.workbook && !this.state.dirty;
      } catch (reason) {
        this.update({error:String(reason)});
        return false;
      }
    });
  };
}
