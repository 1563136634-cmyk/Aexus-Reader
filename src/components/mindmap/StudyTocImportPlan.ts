import type { Sheet, TocItem, Topic, Workbook } from "../../types/aexus";
import { HIGHLIGHT_PALETTE } from "../../types/aexus";
import { nodeKey, rawDetail, writeDetails } from "../study/StudyCardModel";
import { ownedSheets } from "./MapChildSheet";
import { entries, newTopic, type Entry } from "./workbookEditing";

type ImportSource = { studySetID: string; documentID: string; pageCount: number };
export type StudyTocImportRequest = ImportSource & (
  | { mode: "single"; item: Pick<TocItem, "id" | "title" | "pageIndex">; colorIndex: number }
  | {
    mode: "all";
    items: readonly TocItem[];
    /** Optional book/section wrapper topic title created as the parent of all imported chapters. */
    wrapTitle?: string | null;
    /** Automatically collapse imported chapters that have children at depth >= this value (0 = top-level chapters). */
    collapseFromDepth?: number | null;
    /** Omit noisy "章节定位 · P.X" body boilerplate so framework nodes stay crisp while preserving page jump links. */
    cleanFramework?: boolean;
    /** Override insertion anchor: "sheetRoot" always attaches under the canvas root even if a topic is selected. */
    targetRoot?: "selected" | "sheetRoot";
  }
);
export interface StudyTocImportOptions { ownsSource: () => boolean; signal?: AbortSignal }
export interface StudyTocImportReceipt {
  studySetID: string; documentID: string; sheetID: string; revision: number;
  createdCount: number; createdIDs: string[]; rootIDs: string[];
}
export interface StudyTocImportTarget {
  sheetID: string; selectedTopicID: string | null; focusBranchID: string | null;
}
export interface StudyTocImportPlan {
  workbook: Workbook; sheetID: string; createdIDs: string[]; rootIDs: string[];
  /** Native single-card creation selects only within the original child-map scope. */
  selectCreated: boolean;
}
interface SourceRow {
  id: string; title: string; pageIndex: number; level: number; depth: number; order: number; parent: number | null;
}
interface Insertion {
  sheet: Sheet; parent: Topic | null; nativeParent: string | null;
  anchor: Topic | null; siblings: readonly Topic[]; selectCreated: boolean;
  expandOutside?: { sheet: Sheet; topic: Topic };
}
interface Point { x: number; y: number }

const childMapKey = "aexus.margin.childMapID";
const legacyKey = "aexus.margin.legacyNodeID";
const geometry = {
  width: 236, singleHeight: 92, allHeight: 76,
  singleStepX: 290, singleStepY: 114, collisionRadius: 8,
  allStepX: 280, allStepY: 104, allOrigin: { x: 80, y: 120 },
  singleOrigin: { x: 100, y: 140 }, projectedStepY: 116,
} as const;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const identity = (value: string) => uuid.test(value) ? value.toLowerCase() : value;
const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** Normalize both nested PDF TOC trees and flat level-encoded EPUB/Markdown TOC lists into a clean tree. */
export function normalizeTocTree(items: readonly TocItem[]): TocItem[] {
  if (!items.length) return [];
  const hasNestedChildren = items.some(item => Array.isArray(item.children) && item.children.length > 0);
  if (hasNestedChildren) {
    const clone = (list: readonly TocItem[], depth: number): TocItem[] =>
      list.map(node => ({
        id: node.id,
        title: node.title,
        pageIndex: node.pageIndex,
        level: Number.isSafeInteger(node.level) && node.level >= 0 ? node.level : depth,
        children: Array.isArray(node.children) ? clone(node.children, depth + 1) : [],
      }));
    return clone(items, 0);
  }
  const hasVaryingLevels = items.some(item => Number.isSafeInteger(item.level) && item.level > 0);
  if (!hasVaryingLevels) {
    return items.map(node => ({
      id: node.id,
      title: node.title,
      pageIndex: node.pageIndex,
      level: 0,
      children: [],
    }));
  }
  const roots: TocItem[] = [];
  const stack: Array<{ level: number; node: TocItem }> = [];
  for (const raw of items) {
    const level = Number.isSafeInteger(raw.level) && raw.level >= 0 ? raw.level : 0;
    const node: TocItem = { id: raw.id, title: raw.title, pageIndex: raw.pageIndex, level, children: [] };
    while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
    if (stack.length) stack[stack.length - 1].node.children.push(node);
    else roots.push(node);
    stack.push({ level, node });
  }
  return roots;
}

export function tocImportIdentityKey(pageIndex: number, title: string): string {
  return `${Math.max(0, pageIndex)}::${title.trim().toLowerCase()}`;
}

/** Collect `(pageIndex, normalizedTitle)` keys already present on `sheet` for `documentID`. */
export function collectImportedTocKeys(sheet: Sheet | null | undefined, documentID: string): Set<string> {
  const keys = new Set<string>();
  if (!sheet || !documentID) return keys;
  const docKey = identity(documentID);
  for (const { topic } of entries(sheet)) {
    const extraDoc = topic.extras.aexusDocumentID;
    const detail = rawDetail(topic);
    const matchesDoc =
      (typeof extraDoc === "string" && identity(extraDoc) === docKey) ||
      (typeof detail.documentID === "string" && identity(detail.documentID) === docKey);
    if (!matchesDoc) continue;
    const page = typeof topic.extras.aexusPageIndex === "number"
      ? topic.extras.aexusPageIndex
      : typeof detail.pageIndex === "number"
        ? detail.pageIndex
        : null;
    if (page !== null && Number.isFinite(page) && topic.title.trim()) {
      keys.add(tocImportIdentityKey(page, topic.title));
    }
  }
  return keys;
}

function sourceRows(request: StudyTocImportRequest): SourceRow[] {
  if (!text(request.studySetID) || !text(request.documentID) ||
      !Number.isSafeInteger(request.pageCount) || request.pageCount < 0) {
    throw new Error("The TOC import needs a document and a valid page count.");
  }
  const lastPage = Math.max(1, request.pageCount) - 1;
  function item(value: Pick<TocItem, "id" | "title" | "pageIndex">) {
    if (!value || typeof value !== "object" || !text(value.id) || typeof value.title !== "string" ||
        !Number.isSafeInteger(value.pageIndex)) throw new Error("A TOC chapter has an invalid identity, title or page.");
    return { id: value.id, title: value.title, pageIndex: Math.max(0, Math.min(lastPage, value.pageIndex)) };
  }
  if (request.mode === "single") {
    if (!Number.isInteger(request.colorIndex) || !HIGHLIGHT_PALETTE[request.colorIndex]) {
      throw new Error("The chapter card color is unavailable.");
    }
    return [{ ...item(request.item), level: 0, depth: 0, order: 0, parent: null }];
  }
  if (request.mode !== "all" || !Array.isArray(request.items)) throw new Error("Unknown TOC import mode.");
  const normalized = normalizeTocTree(request.items);
  const rows: SourceRow[] = [], seen = new Set<object>(), ids = new Set<string>();
  const pending = normalized.map((value, order) => ({ value, depth: 0, order, parent: null as number | null })).reverse();
  while (pending.length) {
    const next = pending.pop();
    if (!next) break;
    const value = next.value, fields = item(value);
    if (seen.has(value) || ids.has(identity(value.id))) throw new Error("The TOC contains a cycle or a repeated chapter identity.");
    if (!Array.isArray(value.children) || !Number.isSafeInteger(value.level) || value.level < 0) {
      throw new Error("A TOC chapter has an invalid children list or level.");
    }
    seen.add(value); ids.add(identity(value.id));
    const parent = rows.length;
    rows.push({ ...fields, level: value.level, depth: next.depth, order: next.order, parent: next.parent });
    for (let order = value.children.length - 1; order >= 0; order--) {
      pending.push({ value: value.children[order], depth: next.depth + 1, order, parent });
    }
  }
  return rows;
}

/** Capture an independent reader intent before any input commit or storage await. */
export function snapshotStudyTocImportRequest(request: StudyTocImportRequest): StudyTocImportRequest {
  const rows = sourceRows(request);
  const source = { studySetID: request.studySetID, documentID: request.documentID, pageCount: request.pageCount };
  if (request.mode === "single") {
    return { ...source, mode: "single", colorIndex: request.colorIndex,
      item: { id: request.item.id, title: request.item.title, pageIndex: request.item.pageIndex } };
  }
  const copies: TocItem[] = [], roots: TocItem[] = [];
  for (const row of rows) {
    const item: TocItem = { id: row.id, title: row.title, pageIndex: row.pageIndex, level: row.level, children: [] };
    copies.push(item);
    if (row.parent === null) roots.push(item); else copies[row.parent].children.push(item);
  }
  return {
    ...source,
    mode: "all",
    items: roots,
    wrapTitle: request.wrapTitle ?? null,
    collapseFromDepth: request.collapseFromDepth ?? null,
    cleanFramework: request.cleanFramework,
    targetRoot: request.targetRoot,
  };
}

function scope(sheet: Sheet): string | null {
  const value = sheet.extras[childMapKey];
  if (value == null) return null;
  if (!text(value)) throw new Error("The child-map owner identity is invalid.");
  return value;
}
function ownerTopic(book: Workbook, key: string): { sheet: Sheet; topic: Topic } {
  const matches = book.sheets.flatMap(sheet => entries(sheet).map(row => ({ sheet, topic: row.topic })))
    .filter(({ topic }) => identity(topic.id) === identity(key) || identity(nodeKey(topic)) === identity(key));
  if (matches.length !== 1) throw new Error("The child-map owner is missing or ambiguous.");
  return matches[0];
}

/** Migration and childSheetPlan can introduce a display root without a native card. */
function containerRoot(sheet: Sheet, owner: Topic | null): boolean {
  const root = sheet.root;
  if (Object.keys(root.extras).length || root.notes || root.labels.length || root.markers.length ||
      root.image || root.task || root.equation || root.callout || root.sticker || root.position) return false;
  if (root.title !== sheet.title) return false;
  if (!root.link) return true;
  return !!owner && root.link.toLowerCase() === ("xmind:#" + owner.id).toLowerCase();
}
function scopeInsertion(sheet: Sheet, anchor: Topic | null, nativeParent: string | null, selectCreated: boolean): Insertion {
  const container = containerRoot(sheet, anchor);
  const siblings = container ? [...sheet.root.children, ...sheet.floating] : [sheet.root, ...sheet.floating];
  return { sheet, parent: container && !sheet.options.freePosition ? sheet.root : null,
    nativeParent, anchor, siblings, selectCreated };
}
function insertion(book: Workbook, current: Sheet, target: StudyTocImportTarget, request: StudyTocImportRequest): Insertion {
  const index = new Map(entries(current).map(row => [row.topic.id, row.topic]));
  const useSheetRoot = request.mode === "all" && request.targetRoot === "sheetRoot";
  const selected = !useSheetRoot && target.selectedTopicID ? index.get(target.selectedTopicID) : undefined;
  if (!useSheetRoot && target.selectedTopicID && !selected) throw new Error("The selected TOC parent is no longer in the worksheet.");
  if (request.mode === "all") {
    const parent = selected ?? current.root;
    return { sheet: current, parent, nativeParent: nodeKey(parent), anchor: parent,
      siblings: parent.children, selectCreated: true };
  }
  const focused = !selected && target.focusBranchID ? index.get(target.focusBranchID) : undefined;
  if (!selected && target.focusBranchID && !focused) throw new Error("The focused TOC parent is no longer in the worksheet.");
  const parent = selected ?? focused;
  if (parent) {
    const children = ownedSheets(book, parent);
    if (children.length > 1) throw new Error("More than one child map owns the selected parent.");
    if (children.length) {
      const child = children[0];
      const result = scopeInsertion(child, parent, nodeKey(parent), scope(child) === scope(current));
      if (child !== current && parent.collapsed) result.expandOutside = { sheet: current, topic: parent };
      return result;
    }
    if (rawDetail(parent).hasChildMindMap === true) throw new Error("The selected parent's child map is unavailable.");
    return { sheet: current, parent, nativeParent: nodeKey(parent), anchor: parent,
      siblings: parent.children, selectCreated: true };
  }
  const owner = scope(current), outside = owner ? ownerTopic(book, owner) : null;
  const result = scopeInsertion(current, outside?.topic ?? null, owner, true);
  if (outside && outside.sheet !== current && outside.topic.collapsed) result.expandOutside = outside;
  return result;
}

function center(topic: Topic | null): Point | null {
  if (!topic) return null;
  const point = topic.position;
  if (point && finite(point.x) && finite(point.y)) return { x: point.x, y: point.y };
  const detail = rawDetail(topic);
  return finite(detail.x) && finite(detail.y) ? { x: detail.x, y: detail.y } : null;
}
function siblingOrder(topic: Topic, index: number): number {
  const order = rawDetail(topic).sortOrder;
  return typeof order === "number" && Number.isSafeInteger(order) ? order : index;
}
function singlePoint(target: Insertion): Point {
  const anchor = center(target.anchor) ?? geometry.singleOrigin;
  const siblings = target.siblings.map((topic, index) => ({ topic, index, order: siblingOrder(topic, index) }))
    .sort((left, right) => left.order - right.order || left.index - right.index);
  const last = siblings.at(-1);
  const lastY = last ? center(last.topic)?.y ?? geometry.singleOrigin.y + geometry.projectedStepY * last.index : anchor.y;
  const x = anchor.x + (target.anchor ? geometry.singleStepX : 0);
  const y = lastY + (last ? geometry.singleStepY : 0);
  // Each 8-point collision can block at most one 114-point candidate.
  const blocked = new Set<number>();
  for (const { topic } of entries(target.sheet)) {
    const point = center(topic);
    if (!point || Math.abs(point.x - x) >= geometry.collisionRadius) continue;
    const step = Math.round((point.y - y) / geometry.singleStepY);
    if (step >= 0 && Math.hypot(point.x - x, point.y - y - step * geometry.singleStepY) < geometry.collisionRadius) blocked.add(step);
  }
  let step = 0;
  while (blocked.has(step)) step++;
  return { x, y: y + step * geometry.singleStepY };
}

/** Copy only the insertion path. Unchanged topics, annotations and workbook resources stay shared. */
function appendRoots(sheet: Sheet, parent: Topic | null, roots: Topic[], expand: boolean): Sheet {
  if (!parent) return { ...sheet, floating: [...sheet.floating, ...roots] };
  const rows = new Map(entries(sheet).map(row => [row.topic.id, row]));
  let row: Entry | undefined = rows.get(parent.id);
  if (!row) throw new Error("The TOC insertion parent disappeared.");
  let changed: Topic = { ...row.topic, children: [...row.topic.children, ...roots],
    collapsed: expand ? false : row.topic.collapsed };
  while (row.parent) {
    const previous = changed, ancestor: Topic = row.parent;
    changed = { ...ancestor, children: ancestor.children.map(child => child.id === previous.id ? previous : child) };
    row = rows.get(ancestor.id);
    if (!row) throw new Error("The TOC insertion ancestry is incomplete.");
  }
  return sheet.root.id === changed.id ? { ...sheet, root: changed }
    : { ...sheet, floating: sheet.floating.map(topic => topic.id === changed.id ? changed : topic) };
}

/** Plan one production TOC import without changing the supplied graph or storing anything. */
export function planStudyTocImport(book: Workbook, target: StudyTocImportTarget, request: StudyTocImportRequest): StudyTocImportPlan {
  const source = sourceRows(request), current = book.sheets.find(sheet => sheet.id === target.sheetID);
  if (!current) throw new Error("The active TOC worksheet is unavailable.");
  if (!source.length) return { workbook: book, sheetID: current.id, createdIDs: [], rootIDs: [], selectCreated: false };
  const destination = insertion(book, current, target, request), used = new Set<string>();
  for (const sheet of book.sheets) for (const { topic } of entries(sheet)) {
    used.add(identity(topic.id));
    const legacy = topic.extras[legacyKey];
    if (text(legacy)) used.add(identity(legacy));
  }
  const allocUniqueId = (topic: Topic) => {
    while (used.has(identity(topic.id))) topic.id = crypto.randomUUID();
    used.add(identity(topic.id));
  };
  const base = center(destination.anchor) ?? geometry.allOrigin;
  const single = request.mode === "single" ? singlePoint(destination) : null;
  const cleanFramework = request.mode === "all" && request.cleanFramework === true;
  const collapseFromDepth = request.mode === "all" && typeof request.collapseFromDepth === "number"
    ? request.collapseFromDepth
    : null;
  const wrapTitle = request.mode === "all" && text(request.wrapTitle) ? request.wrapTitle.trim() : null;
  const baseParentDepth = destination.parent ? entries(destination.sheet).find(row => row.topic.id === destination.parent?.id)?.depth ?? 0 : -1;

  let wrapperTopic: Topic | null = null;
  if (wrapTitle) {
    wrapperTopic = newTopic(wrapTitle);
    allocUniqueId(wrapperTopic);
    const wrapPoint = { x: base.x + geometry.allStepX, y: base.y };
    wrapperTopic.extras = { aexusDocumentID: request.documentID, aexusPageIndex: source[0]?.pageIndex ?? 0 };
    if (destination.sheet.options.freePosition) wrapperTopic.position = wrapPoint;
    writeDetails({ topic: wrapperTopic, parent: destination.parent, sheet: destination.sheet, depth: baseParentDepth + 1 },
      request.studySetID, { body: "", color: 2 });
    wrapperTopic.extras["aexus.margin.nodeDetails"] = {
      ...rawDetail(wrapperTopic),
      parentID: destination.nativeParent,
      x: wrapPoint.x,
      y: wrapPoint.y,
      width: geometry.width,
      height: 54,
      sortOrder: destination.siblings.length,
    };
  }

  const topParent = wrapperTopic ?? destination.parent;
  const topNativeParent = wrapperTopic ? nodeKey(wrapperTopic) : destination.nativeParent;
  const parentDepth = wrapperTopic ? baseParentDepth + 1 : baseParentDepth;
  const chapterPalette = [2, 3, 1, 4, 5, 0];
  const topChapterIndices: number[] = [];
  let topChapterCounter = 0;

  const topics: Topic[] = [], chapterRoots: Topic[] = [];
  for (let index = 0; index < source.length; index++) {
    const item = source[index], topic = newTopic(item.title);
    allocUniqueId(topic);
    const parent = item.parent === null ? topParent : topics[item.parent];
    if (item.parent !== null && !parent) throw new Error("The TOC hierarchy has an invalid parent.");
    const chapterGroup = item.parent === null ? topChapterCounter++ : topChapterIndices[item.parent];
    topChapterIndices.push(chapterGroup);
    const xStep = item.depth + (wrapperTopic ? 2 : 1);
    const point = single ?? { x: base.x + xStep * geometry.allStepX, y: base.y + index * geometry.allStepY };
    topic.extras = { aexusDocumentID: request.documentID, aexusPageIndex: item.pageIndex };
    if (destination.sheet.options.freePosition) topic.position = point;
    const color = request.mode === "single"
      ? request.colorIndex
      : cleanFramework
        ? chapterPalette[chapterGroup % chapterPalette.length]
        : (item.depth * 3 + 7) % HIGHLIGHT_PALETTE.length;
    const body = request.mode === "single"
      ? "目录章节 · P." + (item.pageIndex + 1)
      : cleanFramework
        ? ""
        : "章节定位 · P." + (item.pageIndex + 1);
    writeDetails({ topic, parent, sheet: destination.sheet, depth: parentDepth + item.depth + 1 },
      request.studySetID, { body, color });
    topic.extras["aexus.margin.nodeDetails"] = { ...rawDetail(topic),
      parentID: item.parent === null ? topNativeParent : nodeKey(topics[item.parent]),
      x: point.x, y: point.y, width: geometry.width,
      height: request.mode === "single" ? geometry.singleHeight : (cleanFramework ? 52 : geometry.allHeight),
      sortOrder: request.mode === "single" ? destination.siblings.length : (item.parent === null && !wrapperTopic ? destination.siblings.length + item.order : item.order) };
    topics.push(topic);
    if (item.parent === null) chapterRoots.push(topic); else topics[item.parent].children.push(topic);
  }
  if (collapseFromDepth !== null) {
    for (let index = 0; index < source.length; index++) {
      if (source[index].depth >= collapseFromDepth && topics[index].children.length > 0) {
        topics[index].collapsed = true;
      }
    }
  }
  const roots = wrapperTopic ? (wrapperTopic.children = chapterRoots, [wrapperTopic]) : chapterRoots;
  const createdTopics = wrapperTopic ? [wrapperTopic, ...topics] : topics;
  const changed = appendRoots(destination.sheet, destination.parent, roots, true);
  const updates = new Map<Sheet, Sheet>([[destination.sheet, changed]]);
  const outside = destination.expandOutside;
  if (outside) updates.set(outside.sheet, appendRoots(outside.sheet, outside.topic, [], true));
  return { workbook: { ...book, sheets: book.sheets.map(sheet => updates.get(sheet) ?? sheet) },
    sheetID: changed.id, createdIDs: createdTopics.map(topic => topic.id), rootIDs: roots.map(topic => topic.id),
    selectCreated: destination.selectCreated };
}
