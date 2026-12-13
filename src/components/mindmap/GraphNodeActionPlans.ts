import type { Sheet, SheetLayout, SkeletonKey, Topic, TopicStyle, Workbook } from "../../types/aexus";
import type { GraphTopicSortOrder } from "./GraphNodeContextMenu";
import { planMapAction } from "./MapLiveActions";
import { assignCopiedTopicID, entries, newSheet, newTopic, reconcileTaskRollups, topicReferences } from "./workbookEditing";
import { topicTaskProgressState } from "./TopicTaskProgress";

export interface GraphNodeSelection { sheetId: string; ids: readonly string[] }
export interface GraphNodePlan { workbook: Workbook; sheetId: string; ids?: string[] }
export type GraphNodeMutation =
  | { kind: "duplicate" | "resetStyle" | "expandSubtree" | "collapseSubtree" | "expandAll" | "collapseAll" | "detachFloating" | "newSheetFromBranch" }
  | { kind: "pasteStyle"; style: TopicStyle }
  | { kind: "sortSubtopics"; order: GraphTopicSortOrder }
  | { kind: "structure"; value: SkeletonKey | null };

const floatingDuplicateOffset = 28;
const floatingDetachOffset = 24;

function descendants(root: Topic): Topic[] {
  const result: Topic[] = [], pending = [root], seen = new Set<string>();
  while (pending.length) {
    const topic = pending.pop();
    if (!topic) break;
    if (seen.has(topic.id)) throw new Error("The branch contains duplicate topic identities");
    seen.add(topic.id); result.push(topic);
    for (let index = topic.children.length - 1; index >= 0; index--) pending.push(topic.children[index]);
  }
  return result;
}

/** Match Topic.reidentified: preserve payloads, replace native IDs, and remap only internal links. */
function reidentified(root: Topic): Topic {
  const copy = structuredClone(root), nodes = descendants(copy);
  const ids = new Map<string, string>(), foreign = new Map<string, string>();
  for (const topic of nodes) {
    const id = crypto.randomUUID();
    ids.set(topic.id, id); ids.set(topic.id.toLowerCase(), id);
    if (topic.foreignID) foreign.set(topic.foreignID, id);
  }
  for (const topic of nodes) {
    const id = ids.get(topic.id);
    if (!id) throw new Error("The copied branch could not be reidentified");
    assignCopiedTopicID(topic,id);
    const link = topic.link?.trim();
    if (!link?.toLowerCase().startsWith("xmind:#")) continue;
    let reference = link.slice(7);
    try { reference = decodeURIComponent(reference); } catch { /* Keep an unrecognized archive link literal. */ }
    const target = ids.get(reference) ?? ids.get(reference.toLowerCase()) ?? foreign.get(reference);
    if (target) topic.link = "xmind:#" + target;
  }
  return copy;
}

function taskProgress(root: Topic): number {
  const total = topicTaskProgressState([root]).summaries.get(root.id);
  return total?.count ? Math.floor(total.total / total.count) : -1;
}

function priority(topic: Topic): number {
  for (const marker of topic.markers) {
    const lower = marker.toLowerCase();
    const raw = lower.startsWith("priority-") ? lower.slice(9) : lower.startsWith("priority") ? lower.slice(8) : "";
    if (/^[+-]?\d+$/.test(raw) && Number.isSafeInteger(Number(raw))) return Number(raw);
  }
  return Infinity;
}

function sortChildren(topic: Topic, order: GraphTopicSortOrder): boolean {
  if (topic.children.length < 2) return false;
  const original = topic.children.slice();
  const compareTitle = new Intl.Collator(undefined, {numeric: true, sensitivity: "base"}).compare;
  const progress = order === "progress" ? new Map(original.map(child => [child.id, taskProgress(child)])) : null;
  topic.children.sort((a, b) => {
    const title = compareTitle(a.title, b.title);
    if (order === "titleAsc") return title;
    if (order === "titleDesc") return -title;
    if (order === "priority") {
      const first = priority(a), second = priority(b);
      return first === second ? title : first < second ? -1 : 1;
    }
    if (order === "dueDate") {
      const first = a.task?.due?.trim(), second = b.task?.due?.trim();
      if (first && second) return first === second ? title : first < second ? -1 : 1;
      return first ? -1 : second ? 1 : title;
    }
    const first = progress?.get(a.id) ?? -1, second = progress?.get(b.id) ?? -1;
    return first === second ? title : second - first;
  });
  return topic.children.some((child, index) => child !== original[index]);
}

/** Produce one workbook transaction. The owner alone records history and publishes selection. */
export function planGraphNodeMutation(book: Workbook, active: GraphNodeSelection, action: GraphNodeMutation, layout: SheetLayout | null = null): GraphNodePlan {
  const source = book.sheets.find(sheet => sheet.id === active.sheetId);
  if (!source) throw new Error("The active sheet no longer exists");
  const original = entries(source), known = new Map(original.map(row => [row.topic.id, row]));
  for (const id of active.ids) if (!known.has(id)) throw new Error("A selected topic no longer exists");
  if (action.kind === "expandAll" || action.kind === "collapseAll") {
    const sheet = structuredClone(source);
    let changed = false;
    for (const root of [sheet.root, ...sheet.floating]) {
      for (const topic of descendants(root)) {
        const collapsed = action.kind === "expandAll" ? false : topic.children.length ? topic.id !== sheet.root.id : topic.collapsed;
        if (topic.collapsed !== collapsed) { topic.collapsed = collapsed; changed = true; }
      }
    }
    return {workbook: changed ? {...book, sheets: book.sheets.map(value => value === source ? sheet : value)} : book, sheetId: sheet.id};
  }
  const lead = active.ids[0];
  if (!lead) return {workbook: book, sheetId: source.id};
  if (action.kind === "structure") {
    if (lead === source.root.id && action.value === null) return {workbook: book, sheetId: source.id};
    const result = planMapAction(book, active, lead === source.root.id ? "map-skeleton" : "branch-skeleton", {value: action.value ?? "inherit"});
    return {workbook: result.workbook, sheetId: result.sheetId};
  }
  const sheet = structuredClone(source), rows = entries(sheet), index = new Map(rows.map(row => [row.topic.id, row]));
  const primary = index.get(lead);
  if (!primary) return {workbook: book, sheetId: source.id};
  const selected = new Set(active.ids);
  let changed = false, nextIDs: string[] | undefined;
  switch (action.kind) {
    case "duplicate": {
      const roots = rows.filter(row => {
        if (!selected.has(row.topic.id) || row.topic.id === sheet.root.id) return false;
        for (let parent = row.parent; parent; parent = index.get(parent.id)?.parent ?? null) {
          if (selected.has(parent.id)) return false;
        }
        return true;
      });
      nextIDs = [];
      for (const row of roots) {
        const clone = reidentified(row.topic), siblings = row.parent?.children ?? sheet.floating;
        const position = siblings.indexOf(row.topic);
        if (position < 0) continue;
        if (row.parent) { clone.position = null; row.parent.collapsed = false; }
        else if (clone.position) clone.position = {x: clone.position.x + floatingDuplicateOffset, y: clone.position.y + floatingDuplicateOffset};
        siblings.splice(position + 1, 0, clone); nextIDs.push(clone.id);
      }
      changed = nextIDs.length > 0;
      if (changed) reconcileTaskRollups(sheet);
      break;
    }
    case "pasteStyle":
    case "resetStyle": {
      const style = action.kind === "pasteStyle" ? action.style : newTopic("").style;
      for (const {topic} of rows) if (selected.has(topic.id)) {
        const keys = new Set([...Object.keys(topic.style), ...Object.keys(style)] as (keyof TopicStyle)[]);
        if ([...keys].every(key => (topic.style[key] ?? null) === (style[key] ?? null))) continue;
        topic.style = structuredClone(style); changed = true;
      }
      break;
    }
    case "expandSubtree":
    case "collapseSubtree":
      for (const topic of descendants(primary.topic)) {
        const collapsed = action.kind === "expandSubtree" ? false : topic.children.length ? topic.id !== sheet.root.id : topic.collapsed;
        if (topic.collapsed !== collapsed) { topic.collapsed = collapsed; changed = true; }
      }
      break;
    case "detachFloating": {
      if (primary.topic.id === sheet.root.id) break;
      const frame = layout?.sheetId === sheet.id ? layout.nodes.find(node => node.id === lead) : undefined;
      if (!frame) throw new Error("The selected topic layout is not ready");
      const siblings = primary.parent?.children ?? sheet.floating, position = siblings.indexOf(primary.topic);
      if (position < 0) break;
      siblings.splice(position, 1);
      primary.topic.position = {x: frame.x + frame.width / 2 + floatingDetachOffset, y: frame.y + frame.height / 2 + floatingDetachOffset};
      sheet.floating.push(primary.topic); nextIDs = [lead]; changed = true;
      reconcileTaskRollups(sheet);
      break;
    }
    case "newSheetFromBranch": {
      if (primary.topic.id === sheet.root.id) break;
      const root = reidentified(primary.topic);
      root.position = null; root.collapsed = false;
      const created = newSheet(root.title.trim() || "Branch");
      created.skeleton = root.skeleton ?? sheet.skeleton; root.skeleton = null; created.root = root;
      created.theme = sheet.theme; created.options = {...sheet.options};
      created.numberingStyle = sheet.numberingStyle; created.globalFont = sheet.globalFont;
      created.allowOverlap = sheet.allowOverlap; created.showLegend = sheet.showLegend; created.taperedDefault = sheet.taperedDefault;
      const sheets = book.sheets.slice(); sheets.splice(sheets.indexOf(source) + 1, 0, created);
      return {workbook: {...book, sheets, metadata: {...book.metadata, activeSheetId: created.id}}, sheetId: created.id, ids: [root.id]};
    }
    case "sortSubtopics":
      changed = sortChildren(primary.topic, action.order);
      break;
  }
  return {workbook: changed ? {...book, sheets: book.sheets.map(value => value === source ? sheet : value)} : book, sheetId: sheet.id, ids: changed ? nextIDs : undefined};
}

/** Export scopes retain original identities and intersect annotation membership, as native scopedWorkbook does. */
export function graphBranchExportSheet(source: Sheet, id: string): Sheet {
  const rows = entries(source), root = rows.find(row => row.topic.id === id)?.topic;
  if (!root) throw new Error("The selected branch no longer exists");
  const valid = new Set(descendants(root).map(topic => topic.id)), references = topicReferences(rows);
  const canonical = (value: string) => references.get(value) ?? value;
  const members = (values: string[]) => values.map(canonical).filter(value => valid.has(value));
  return {...source, root, floating: [],
    relationships: source.relationships.filter(value => valid.has(canonical(value.source)) && valid.has(canonical(value.target)))
      .map(value => ({...value, source: canonical(value.source), target: canonical(value.target)})),
    boundaries: source.boundaries.map(value => ({...value, topics: members(value.topics)})).filter(value => value.topics.length > 0),
    summaries: source.summaries.map(value => ({...value, topics: members(value.topics)})).filter(value => value.topics.length > 0)};
}
