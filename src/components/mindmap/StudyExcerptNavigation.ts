import { HIGHLIGHT_PALETTE, type Excerpt, type Sheet, type Topic, type Workbook } from "../../types/aexus";
import { sourcesFor } from "./SourceMerge";
import { excerptTopicTitle } from "./StudyExcerptTitle";
import { entries, newTopic, type Entry } from "./workbookEditing";

type Groups = Readonly<Record<string, string>>;
const nativeKey = "aexus.margin.excerptIDs";

function excerptIDs(topic: Topic): readonly unknown[] {
  const ids = topic.extras[nativeKey];
  return Array.isArray(ids) ? ids : [];
}

/** The picker marks direct references only; aliases participate in lookup, not badges. */
export function linkedExcerptIDs(book: Workbook): ReadonlySet<string> {
  const linked = new Set<string>();
  for (const sheet of book.sheets) for (const {topic} of entries(sheet)) {
    for (const id of excerptIDs(topic)) if (typeof id === "string") linked.add(id);
  }
  return linked;
}

function excerptMatcher(ids: readonly string[], groups: Groups) {
  const group = (id: string) => Object.hasOwn(groups, id) ? groups[id] : id;
  const wanted = new Set(ids.map(group));
  return (id: unknown) => typeof id === "string" && wanted.has(group(id));
}

export function matchingTopics(sheet: Sheet, ids: readonly string[], groups: Groups) {
  const matched = new Set<string>();
  if (!ids.length) return matched;
  const matches = excerptMatcher(ids, groups);
  for (const {topic} of entries(sheet)) {
    if (excerptIDs(topic).some(matches)) matched.add(topic.id);
  }
  return matched;
}

export interface Destination {
  sheet: Sheet;
  row: Entry;
  rows: Entry[];
}

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

/** A canonical node anywhere in the book wins over aliases on an earlier sheet. */
export function topicDestination(book: Workbook, id: string, allowSources = true): Destination | undefined {
  if (!id) return;
  const folded = uuid.test(id) ? id.toLowerCase() : undefined;
  const matches = (value: unknown) => value === id ||
    (folded !== undefined && typeof value === "string" && value.toLowerCase() === folded);
  let alias: Destination | null | undefined;
  for (const sheet of book.sheets) {
    const rows = entries(sheet);
    for (const row of rows) {
      const {topic} = row;
      if (matches(topic.id)) return {sheet, rows, row};
      if (matches(topic.foreignID) || matches(topic.extras["aexus.margin.legacyNodeID"])) {
        alias = alias === undefined ? {sheet, rows, row} : null;
      }
    }
  }
  if (alias !== undefined || !allowSources) return alias ?? undefined;
  // Compatibility for archived branches and callers that passed a source ID.
  for (const sheet of book.sheets) {
    const rows = entries(sheet);
    const row = rows.find(({topic}) => sourcesFor(topic).some(item =>
      matches(item.id) || item.extras.aexusExcerptID === id));
    if (row) return {sheet, rows, row};
  }
}

/** Prefer native references across the whole book before considering older source formats. */
export function excerptDestination(book: Workbook, sheetID: string, ex: Excerpt, groups: Groups): Destination | undefined {
  const matches = excerptMatcher([ex.id], groups);
  const active = book.sheets.find(sheet => sheet.id === sheetID);
  const sheets = active ? [active, ...book.sheets.filter(sheet => sheet !== active)] : book.sheets;
  let legacy: Destination | undefined;
  for (const sheet of sheets) {
    const rows = entries(sheet);
    const row = rows.find(({topic}) => excerptIDs(topic).some(matches));
    if (row) return {sheet, rows, row};
    if (!legacy) {
      const old = rows.find(({topic}) => sourcesFor(topic).some(source => matches(source.extras.aexusExcerptID)));
      if (old) legacy = {sheet, rows, row:old};
    }
  }
  // linkedNodeID is only a reuse candidate for insertion; its old slot may be occupied.
  return legacy;
}

export function collapsedAncestors({rows, row}: Destination) {
  const parents = new Map(rows.map(entry => [entry.topic.id, entry.parent]));
  const hidden = new Set<string>();
  for (let parent = row.parent; parent; parent = parents.get(parent.id) ?? null) {
    if (parent.collapsed) hidden.add(parent.id);
  }
  return hidden;
}

/** New captures carry native IDs and the older reader's document address in one history edit. */
export function excerptTopic(ex: Excerpt) {
  const text = ex.text || ex.ocrText || "";
  const isDefaultGraphicCaption = (ex.kind === "rectImage" || ex.kind === "lassoImage") && Boolean(ex.imagePath) && (
    !text.trim()
    || text.startsWith("套索摘录 · ")
    || text.startsWith("区域摘录 · ")
    || text.startsWith("Lasso excerpt · ")
    || text.startsWith("Region excerpt · ")
  );
  const topic = newTopic(isDefaultGraphicCaption ? "" : excerptTopicTitle(text, ex.pageIndex));
  topic.notes = isDefaultGraphicCaption ? (ex.commentText || "") : [text, ex.commentText].filter(Boolean).join("\n\n");
  topic.labels = [...ex.tags];
  const count = HIGHLIGHT_PALETTE.length;
  topic.style.fill = HIGHLIGHT_PALETTE[((ex.colorIndex % count) + count) % count].cardHeader;
  topic.extras = {
    [nativeKey]: [ex.id], aexusExcerptID:ex.id, aexusDocumentID:ex.documentID,
    aexusPageIndex:ex.pageIndex, aexusColorIndex:ex.colorIndex,
    ...(ex.imagePath ? { "aexus.margin.nodeDetails": { excerptID: ex.id, documentID: ex.documentID, pageIndex: ex.pageIndex, highlightRect: ex.rects[0] ?? null, imagePath: ex.imagePath, colorIndex: ex.colorIndex } } : {}),
  };
  return topic;
}
