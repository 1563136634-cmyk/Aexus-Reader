import type { Sheet, Topic, Workbook } from "../../types/aexus";
import { entries, newSheet, reconcileTaskRollups, topicReferences } from "./workbookEditing";

const childMapID = "aexus.margin.childMapID";
const legacyID = "aexus.margin.legacyNodeID";
const detailsKey = "aexus.margin.nodeDetails";

export function childMapOwnerKey(topic: Topic): string {
  const legacy = topic.extras[legacyID];
  return typeof legacy === "string" && legacy ? legacy : topic.id;
}

function updateDetails(topic: Topic, property: string, value: unknown) {
  const details = topic.extras[detailsKey];
  // New standalone topics have no legacy DB row. Do not synthesize partial
  // MindMapNode records that native exporters would try to decode as complete rows.
  if (details && typeof details === "object" && !Array.isArray(details)) {
    topic.extras[detailsKey] = {...details, [property]:value};
  }
}

export function ownedSheets(book: Workbook, topic: Topic): Sheet[] {
  const keys = [topic.id, childMapOwnerKey(topic)];
  return book.sheets.filter(sheet => keys.some(key => key === sheet.extras[childMapID]));
}

export function childSheetPlan(book: Workbook, current: Sheet, ownerID: string) {
  const parent = structuredClone(current);
  const rows = entries(parent);
  const owner = rows.find(row => row.topic.id === ownerID)?.topic;
  if (!owner) throw new Error("Child-map owner no longer exists");
  const existing = ownedSheets(book, owner);
  if (existing.length > 1) throw new Error("More than one child map claims this owner");
  if (existing.length) return {workbook:book, sheetId:existing[0].id, ids:[existing[0].root.id]};

  const key = childMapOwnerKey(owner);
  const child = newSheet(owner.title);
  child.theme = parent.theme;
  child.skeleton = owner.skeleton ?? parent.skeleton;
  child.options = structuredClone(parent.options);
  child.globalFont = parent.globalFont;
  child.numberingStyle = parent.numberingStyle;
  child.allowOverlap = parent.allowOverlap;
  child.showLegend = parent.showLegend;
  child.taperedDefault = parent.taperedDefault;
  child.extras[childMapID] = key;
  // Migration uses a separate synthetic root for the child scope. The original
  // owner keeps its identity, source and styles in the parent sheet.
  child.root.style = structuredClone(owner.style);
  child.root.link = "xmind:#" + owner.id;
  child.root.children = owner.children;

  const childRows = entries(child);
  const moved = new Set(childRows.slice(1).map(row => row.topic.id));
  const refs = topicReferences(rows);
  function resolve(reference: string) {
    const id = refs.get(reference);
    if (typeof id !== "string") throw new Error("Cannot move an annotation with a missing or ambiguous endpoint");
    return id;
  }
  function projected(references: string[]): string[] | null {
    const ids = references.map(resolve);
    if (!ids.some(id => moved.has(id))) return null;
    if (ids.some(id => id !== ownerID && !moved.has(id))) {
      throw new Error("This branch has an annotation connecting it to another branch. Move or remove that annotation before converting the branch to a child map");
    }
    return ids.map(id => id === ownerID ? child.root.id : id);
  }
  parent.relationships = parent.relationships.filter(link => {
    const ids = projected([link.source, link.target]);
    if (!ids) return true;
    child.relationships.push({...link, source:ids[0], target:ids[1]});
    return false;
  });
  function transferGroups<T extends {topics:string[]}>(groups:T[], destination:T[]) {
    return groups.filter(group => {
      const topics = projected(group.topics);
      if (!topics) return true;
      destination.push({...group, topics});
      return false;
    });
  }
  parent.boundaries = transferGroups(parent.boundaries, child.boundaries);
  parent.summaries = transferGroups(parent.summaries, child.summaries);
  for (const {topic} of childRows) {
    if (topic !== child.root) updateDetails(topic, "childMindMapOwnerID", key);
  }
  updateDetails(owner, "hasChildMindMap", true);
  owner.children = [];
  reconcileTaskRollups(parent);
  reconcileTaskRollups(child);
  const sheets = book.sheets.map(sheet => sheet === current ? parent : sheet);
  sheets.push(child);
  return {workbook:{...book,sheets,metadata:{...book.metadata,activeSheetId:child.id}}, sheetId:child.id, ids:[child.root.id]};
}
