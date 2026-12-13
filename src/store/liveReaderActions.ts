import type { CodableRect } from "../types/aexus";
import { getStandaloneReaderTabIDs, closeBackgroundStandaloneReaderTab } from "../components/reader/DirectReaderControls";
import { joinedSourceRects } from "../components/reader/readerSourceJump";
import { studySession } from "../components/mindmap/WorkbookSession";
import { hasLiveCodeDraft } from "../components/mindmap/LiveCodeDrafts";
import { hasStudyCardDraft } from "../components/study/StudyCardModel";
import type { LiveRequest, LiveResult } from "./liveCommands";
import { useAexusStore, type AppRoute } from "./useAexusStore";

type Navigate = (destination: AppRoute, request: LiveRequest) => Promise<void>;
type Owner = (request: LiveRequest) => Promise<LiveResult>;
type Status = () => LiveResult;

const tabCommands: Record<string,string> = {
  "app.reader-tabs":"reader.list-tabs", "app.select-reader-doc":"reader.select-tab", "app.close-reader-doc":"reader.close-tab",
  "reader.list-tabs":"reader.list-tabs", "reader.select-tab":"reader.select-tab", "reader.close-tab":"reader.close-tab",
};

function active(request: LiveRequest, route: AppRoute) {
  if (request.signal?.aborted || useAexusStore.getState().route !== route) throw new Error("The active workspace changed during the request.");
}

export function guardLiveDeparture(request: LiveRequest, route: AppRoute) {
  active(request, route);
  const store = useAexusStore.getState();
  if (store.backupNeedsReload) {
    throw new Error("Reload the library after backup restoration before switching workspaces.");
  }
  if (route.kind === "library" && route.section === "backup" && store.backupScheduleUnsaved) {
    throw new Error("Save or discard the unsaved backup schedule before switching workspaces.");
  }
  if (route.kind === "review" && store.reviewUnsaved) {
    throw new Error("Save or close the current review form before switching workspaces.");
  }
  const composingEditor = document.activeElement?.closest('[data-livecode-editor=true][data-composing=true]');
  if (composingEditor || document.querySelector('dialog[open],[aria-modal=true],[data-reader-pending-edit=true],[data-workbook-editing=true],.gs-editor,.mm-tree-text input,.mm-sheetbar input,.mm-outline-notes,.mm-task-pop')) {
    throw new Error("Finish the current dialog or edit before switching readers.");
  }
  if (route.kind === "workbook" && store.standaloneFile?.isDirty) {
    throw new Error("Save the standalone workbook before switching workspaces.");
  }
  if (route.kind !== "study") return;
  const session = studySession(route.studySetId).snapshot();
  if (session.dirty || session.saving || session.conflict || hasStudyCardDraft(route.studySetId) ||
      (session.book && hasLiveCodeDraft(session.book))) throw new Error("The study has pending edits.");
}

function readTab(request: LiveRequest, listing: boolean) {
  if (request.studySetID || request.nodeID || request.folderID) throw new Error("Unexpected standalone reader context.");
  const keys = Object.keys(request.args);
  if (listing) {
    if (keys.length || request.documentID) throw new Error("reader-tabs accepts no arguments.");
    return undefined;
  }
  const target = request.args.documentID ?? request.documentID;
  if (!target?.trim() || keys.some(key => key !== "documentID") || (request.documentID && request.documentID !== target)) {
    throw new Error("Specify a single documentID.");
  }
  return target;
}

async function standaloneTabs(req: LiveRequest, command: string, navigate: Navigate, owner: Owner, status: Status) {
  const listing = command === "reader.list-tabs";
  const target = readTab(req, listing);
  const route = useAexusStore.getState().route;
  active(req, route);
  if (route.kind === "document") {
    if (target && ((command === "reader.select-tab" && target !== route.documentId) ||
        (command === "reader.close-tab" && target === route.documentId))) guardLiveDeparture(req,route);
    return owner({...req,command,args:target ? {documentID:target} : {}});
  }
  const ids = getStandaloneReaderTabIDs();
  if (target && !ids.includes(target)) throw new Error("The standalone reader tab is not open.");
  if (command === "reader.select-tab" && target) {
    guardLiveDeparture(req, route);
    const destination: AppRoute = {kind:"document",documentId:target};
    await navigate(destination, req);
    active(req, destination);
    const current = await owner({...req,command:"reader.list-tabs",args:{},documentID:null});
    if (current.activeDocumentID !== target) throw new Error("The selected reader did not mount.");
    return current;
  }
  const result = status();
  // A study may display a source even though none of the standalone tabs is active.
  const studyReader = route.kind === "study" ? document.querySelector<HTMLElement>(".study-shell .study-doc .ar-reader") : null;
  const activeDocumentID = studyReader?.getClientRects().length ? studyReader.dataset.readerDocumentId ?? null : null;
  const openReaderDocumentIDs = target ? closeBackgroundStandaloneReaderTab(target) : ids;
  return {...result,activeDocumentID,activeReaderDocumentID:null,openReaderDocumentIDs};
}

interface Source { documentID:string; pageIndex:number; excerptID?:string; rects?:CodableRect[] }

function validSource(value: unknown): value is Source {
  if (!value || typeof value !== "object") return false;
  const source = value as Partial<Source>;
  return typeof source.documentID === "string" && !!source.documentID && typeof source.pageIndex === "number" &&
    Number.isSafeInteger(source.pageIndex) && source.pageIndex >= 0 &&
    (source.excerptID === undefined || typeof source.excerptID === "string") &&
    (source.rects === undefined || (Array.isArray(source.rects) && source.rects.every(r =>
      r && [r.x,r.y,r.width,r.height].every(Number.isFinite) && r.width > 0 && r.height > 0)));
}

async function resolveNode(req: LiveRequest, studyID: string, route: AppRoute, owner: Owner) {
  const query = req.nodeID || req.args.nodeID;
  if (!query) throw new Error("A node ID is required for source focus.");
  const context = {...req,studySetID:studyID,documentID:null,nodeID:query,args:{nodeID:query}};
  const lookup = await owner({...context,command:"mind.source-locations"});
  active(req,route);
  const id = lookup.nodeID;
  if (lookup.studySetID !== studyID || typeof id !== "string" || !id ||
      !Array.isArray(lookup.sources) || !lookup.sources.every(validSource)) throw new Error("The workspace did not return valid node sources.");
  const candidates: Source[] = lookup.sources;
  const doc = req.args.sourceDocumentID || req.documentID || req.args.documentID;
  const excerpt = req.args.excerptID ?? req.args.excerptId;
  const page = req.args.pageIndex ?? req.args.page;
  const matches = candidates.filter(s => (!doc || s.documentID === doc) && (!excerpt || s.excerptID === excerpt) &&
    (page === undefined || s.pageIndex === Number(page)));
  if (!matches.length) throw new Error("The selected node has no matching reading source.");
  if (matches.length !== 1) throw new Error("The selected node has multiple sources. Specify a document, page, or excerpt.");
  if (req.command === "reader.focus") {
    // The explicit jump below owns the chosen source. Normal map linkage could
    // first navigate to a different excerpt and persist its page.
    const selection = await owner({...context,command:"study.select-source-node",nodeID:id,args:{nodeID:id}});
    active(req,route);
    if (selection.studySetID !== studyID || selection.nodeID !== id || !Array.isArray(selection.selectedNodeIDs) ||
        selection.selectedNodeIDs.length !== 1 || selection.selectedNodeIDs[0] !== id ||
        selection.focusedNodeID !== id) throw new Error("The requested node is not selected.");
  }
  return {id,source:matches[0]};
}

async function sourceJump(req: LiveRequest, navigate: Navigate, owner: Owner) {
  const state = useAexusStore.getState();
  let route = state.route;
  active(req, route);
  const args = {...req.args};
  const originalNode = req.nodeID ?? args.nodeID;
  let nodeID = originalNode;
  let documentID: string | undefined = req.documentID ?? args.documentID;
  let studyID: string | undefined = req.studySetID ?? args.studySetID;
  if ((req.documentID && args.documentID && req.documentID !== args.documentID) ||
      (req.studySetID && args.studySetID && req.studySetID !== args.studySetID) ||
      (req.nodeID && args.nodeID && req.nodeID !== args.nodeID)) throw new Error("Conflicting reader source identifiers.");
  if (req.folderID) throw new Error("A folder cannot identify a reader source.");
  const page = args.pageIndex ?? args.page;
  if (page !== undefined && (!/^\d+$/.test(page) || !Number.isSafeInteger(Number(page)))) {
    throw new Error("Source page indices must be nonnegative integers.");
  }
  if (req.command === "reader.focus" && !nodeID) throw new Error("A node ID is required for source focus.");
  const currentStudyID = route.kind === "study" ? route.studySetId : null;
  const currentStudy = state.studySets.find(s => s.id === currentStudyID && !s.isTrashed);
  if (!studyID && currentStudy && (originalNode || !documentID || currentStudy.documentIDs.includes(documentID))) studyID = currentStudy.id;
  const study = studyID ? state.studySets.find(set => set.id === studyID && !set.isTrashed) : undefined;
  if (studyID && !study) throw new Error("The source study is unavailable.");
  if (documentID && !state.documents.some(doc => doc.id === documentID && !doc.isTrashed)) throw new Error("The source document is unavailable.");
  if (documentID && study && !study.documentIDs.includes(documentID)) throw new Error("The document is not bound to the requested study.");
  if (nodeID && !study) throw new Error("Node sources require their mounted study set.");
  if (study && (route.kind !== "study" || route.studySetId !== study.id)) {
    guardLiveDeparture(req, route);
    route = {kind:"study",studySetId:study.id};
    await navigate(route,req);
    active(req,route);
  }
  if (nodeID && study) {
    const {id,source} = await resolveNode(req, study.id, route, owner);
    nodeID = id;
    documentID ??= source.documentID;
    args.pageIndex = String(source.pageIndex);
    if (source.excerptID) args.excerptID = source.excerptID;
    const format = useAexusStore.getState().documents.find(doc => doc.id === documentID && !doc.isTrashed)?.format;
    // Reflowable excerpts use the current quote layout. Media has a time range.
    const fixedRegion = format === "pdf" || format === "image" || (!source.excerptID && format !== "media");
    if (fixedRegion && args.rect === undefined && args.highlightRect === undefined && source.rects?.length) {
      const region = joinedSourceRects(source.rects);
      if (region) {
        args.rect = [region.x,region.y,region.width,region.height].join(",");
        const normalized = region.isNormalized ?? (region.x >= 0 && region.y >= 0 && region.x + region.width <= 1 && region.y + region.height <= 1);
        args.rectNormalized = String(normalized);
      }
    }
  }
  if (!documentID) {
    if (route.kind === "document") documentID = route.documentId;
    if (route.kind === "study") {
      const mounted = document.querySelector<HTMLElement>(".study-shell .study-doc .ar-reader");
      if (mounted?.getClientRects().length) documentID = mounted.dataset.readerDocumentId;
    }
  }
  active(req, route);
  const latest = useAexusStore.getState();
  if (latest.dbPath !== state.dbPath || !documentID || !latest.documents.some(doc => doc.id === documentID && !doc.isTrashed)) {
    throw new Error("Specify a source document or open its reader first.");
  }
  if (study) {
    const current = latest.studySets.find(set => set.id === study.id && !set.isTrashed);
    if (!current?.documentIDs.includes(documentID)) throw new Error("The source is not bound to its active study set.");
    const mounted = await owner({...req,command:"study.prepare-source",studySetID:study.id,documentID,args:{studySetID:study.id,documentID}});
    if (mounted.studySetID !== study.id || mounted.documentID !== documentID) throw new Error("The requested study reader did not mount.");
  } else if (route.kind !== "document" || route.documentId !== documentID) {
    guardLiveDeparture(req,route);
    route = {kind:"document",documentId:documentID};
    await navigate(route,req);
  }
  active(req,route);
  const result = await owner({...req,documentID,studySetID:study?.id ?? null,nodeID,args:{...args,documentID}});
  active(req,route);
  const viewport = result.viewport as {documentID?:string;pageIndex?:number} | undefined;
  if (result.documentID !== documentID || viewport?.documentID !== documentID || viewport.pageIndex !== result.pageIndex ||
      (result.studySetID ?? null) !== (study?.id ?? null) || (nodeID && result.nodeID !== nodeID)) {
    throw new Error("The reader did not confirm the requested source.");
  }
  return result;
}

export function runReaderRouteAction(req: LiveRequest, changeRoute: Navigate, requireOwner: Owner, activeStatus: Status): Promise<LiveResult> | undefined {
  if (Object.prototype.hasOwnProperty.call(tabCommands,req.command)) {
    return standaloneTabs(req,tabCommands[req.command],changeRoute,requireOwner,activeStatus);
  }
  if (["reader.jump","reader.goto","reader.focus"].includes(req.command)) return sourceJump(req,changeRoute,requireOwner);
  return undefined;
}
