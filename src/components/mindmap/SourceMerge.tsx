import type { Sheet, Topic } from "../../types/aexus";
import { entries, reconcileTaskRollups } from "./workbookEditing";

const nativeCaptures = "aexus.margin.excerptIDs";
const legacyNode = "aexus.margin.legacyNodeID";
type Source = Record<string, unknown> & {
  excerptID?: string; documentID?: string; pageIndex?: number; colorIndex?: number; topicID?: string;
};

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function text(value: unknown) {
  return typeof value === "string" && value.trim() ? value : undefined;
}
function number(value: unknown) {
  if (value == null || (typeof value === "string" && !value.trim())) return undefined;
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isInteger(n) && n >= 0 ? n : undefined;
}
function strings(value: unknown) {
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string" && id.length > 0) : [];
}
function address(input: Record<string,unknown>, retain: boolean): Source | undefined {
  const excerptID = text(input.excerptID) ?? text(input.aexusExcerptID);
  const documentID = text(input.documentID) ?? text(input.aexusDocumentID);
  const pageIndex = number(input.pageIndex) ?? number(input.aexusPageIndex);
  const colorIndex = number(input.colorIndex) ?? number(input.aexusColorIndex);
  if (!excerptID && !(documentID && pageIndex !== undefined)) return;
  const source:Source = retain ? {...input} : {};
  if (excerptID) source.excerptID = excerptID;
  if (documentID) source.documentID = documentID;
  if (pageIndex !== undefined) source.pageIndex = pageIndex;
  if (colorIndex !== undefined) source.colorIndex = colorIndex;
  if (!retain) {
    for (const key of ["mediaRange","rects","highlightRect","aexusMediaRange","aexusRect","timeRange","startMs","endMs"]) {
      if (input[key] !== undefined) source[key] = input[key];
    }
  }
  return source;
}
function indexSources(sources: Source[]) {
  const byKey = new Map<string,Source>();
  for (const next of sources) {
    const key = next.excerptID ? "ex:"+next.excerptID : JSON.stringify([next.documentID,next.pageIndex,next.mediaRange ?? next.aexusMediaRange ?? null]);
    const current = byKey.get(key);
    // Fill missing legacy coordinates, retaining the first known address and source order.
    byKey.set(key,current ? {...next,...current} : next);
  }
  return [...byKey.values()];
}
function readSources(topic: Topic): Source[] {
  const extras = topic.extras ?? {};
  const ids = [...strings(extras[nativeCaptures]), ...strings(extras.aexusMergedExcerptIDs), ...strings(extras.mergedExcerptIDs)];
  const explicit = Array.isArray(extras.aexusSources)
    ? extras.aexusSources.filter(record).map(row=>address(row,true)).filter((src):src is Source=>!!src) : [];
  const primary = address(extras,false);
  if (primary) {
    primary.topicID = topic.id;
    if (!primary.excerptID && ids.length) primary.excerptID = ids[0];
  }
  const ordered:Source[] = [];
  if (primary) ordered.push(primary);
  for (const id of ids) ordered.push({excerptID:id});
  ordered.push(...explicit);
  return indexSources(ordered);
}

function archived(topic: Topic): Topic[] {
  const raw = topic.extras?.aexusMergedTopics;
  if (!Array.isArray(raw)) return [];
  return raw.filter((item):item is Topic =>
    record(item) && typeof item.id === "string" && typeof item.title === "string" && Array.isArray(item.children)
    && Array.isArray(item.labels) && Array.isArray(item.markers) && record(item.style) && record(item.extras));
}

function assignPrimary(extras: Record<string,unknown>, source: Source) {
  for (const [field,key] of [["aexusExcerptID","excerptID"],["aexusDocumentID","documentID"],["aexusPageIndex","pageIndex"],["aexusColorIndex","colorIndex"]] as const) {
    if (source[key] !== undefined) extras[field] = source[key];
    else delete extras[field];
    // Keep any existing legacy aliases symmetrical with the canonical fields.
    if (key in extras) {
      if (source[key] !== undefined) extras[key] = source[key];
      else delete extras[key];
    }
  }
  for (const key of ["mediaRange","aexusMediaRange","highlightRect","aexusRect","rects","timeRange","startMs","endMs"]) {
    if (source[key] !== undefined) extras[key] = source[key]; else delete extras[key];
  }
}

/** Source affordances share the same native and legacy references as navigation. */
export function topicHasSource(topic:Topic|undefined):boolean {
  return !!topic&&readSources(topic).length>0;
}

/** Individual projections for source navigation. Native ID-only references are resolved by the reader's excerpt database. */
export function sourcesFor(topic: Topic): Topic[] {
  const snapshots = new Map(archived(topic).map(item=>[item.id,item]));
  return readSources(topic).map(source=>{
    const owner = source.topicID ? snapshots.get(source.topicID) ?? topic : topic;
    const extras = {...owner.extras};
    delete extras.aexusSources;
    delete extras.aexusMergedTopics;
    delete extras.aexusMergedExcerptIDs;
    delete extras.mergedExcerptIDs;
    extras[nativeCaptures] = source.excerptID ? [source.excerptID] : [];
    assignPrimary(extras, source);
    return {...owner,extras};
  });
}

function mergePlan(sheet: Sheet, ids: string[]) {
  const all = entries(sheet);
  const byId = new Map(all.map(row=>[row.topic.id,row]));
  // Some imported .xmind relationships use a foreign ID; older Margin workbooks use legacy node IDs.
  const aliases = new Map<string, (typeof all)[number] | null>();
  for (const row of all) {
    for (const raw of [row.topic.foreignID, row.topic.extras?.[legacyNode]]) {
      const alias = text(raw);
      if (!alias || byId.has(alias)) continue;
      const previous = aliases.get(alias);
      aliases.set(alias, previous === undefined || previous === row ? row : null);
    }
  }
  const resolve = (id: string) => byId.get(id) ?? aliases.get(id) ?? null;
  const primary = resolve(ids[0]);
  if (!primary) return null;
  const target = primary.topic;
  const excluded = new Set([target.id, sheet.root.id]);
  for (let ancestor = primary.parent; ancestor; ancestor=byId.get(ancestor.id)?.parent ?? null) excluded.add(ancestor.id);
  const sources = ids.slice(1).flatMap(id=>{
    const row = resolve(id);
    if (!row || excluded.has(row.topic.id)) return [];
    excluded.add(row.topic.id);
    return [row];
  });
  if (!sources.length) return null;
  const captures = [readSources(target), ...sources.map(row=>readSources(row.topic))];
  if (captures.filter(group=>group.length).length < 2 || indexSources(captures.flat()).length < 2) return null;
  return {target, sources, resolve};
}

export function canMergeSources(sheet: Sheet, ids: string[]): boolean {
  return ids.length >= 2 && mergePlan(sheet, ids) !== null;
}

/** Mutate one editor-owned draft. The caller records exactly one workbook undo entry. */
export function mergeSources(sheet: Sheet, ids: string[]): string | null {
  const plan = mergePlan(sheet, ids);
  if (!plan) return null;
  const {target,sources,resolve} = plan;
  const removed = new Set(sources.map(row=>row.topic.id));
  const addresses = readSources(target);
  const originalExtras = target.extras ?? {};
  const archive = new Map(archived(target).map(item=>[item.id,item]));
  const notes = target.notes ? [target.notes] : [];
  const labels = new Set(target.labels), markers = new Set(target.markers);
  // Capture fields before moving surviving children. Detached snapshots never become extra tree nodes.
  for (const {topic:src} of sources) {
    for (const capture of readSources(src)) addresses.push({...capture, topicID:capture.topicID ?? src.id});
    for (const item of archived(src)) if (!archive.has(item.id)) archive.set(item.id,item);
    const extra = {...src.extras};
    delete extra.aexusMergedTopics;
    archive.set(src.id,{...src,extras:extra,children:[]});
    for (const label of src.labels) labels.add(label);
    for (const marker of src.markers) markers.add(marker);
    if (src.notes.trim()) notes.push(src.notes);
    else if (src.title && src.title !== target.title) notes.push(src.title);
  }
  // Detach every selected node first. Nested selections then preserve each surviving child only once.
  for (const row of sources) {
    const siblings = row.parent?.children ?? sheet.floating;
    const index = siblings.indexOf(row.topic);
    if (index >= 0) siblings.splice(index,1);
  }
  for (const {topic:src} of sources) for (const child of src.children) target.children.push(child);
  target.collapsed = false;
  reconcileTaskRollups(sheet);
  target.labels = [...labels];
  target.markers = [...markers];
  target.notes = notes.join("\n\n");
  const ordered = indexSources(addresses);
  const idsInOrder = ordered.flatMap(source=>source.excerptID ? [source.excerptID] : []);
  const extras: Record<string,unknown> = {...originalExtras, aexusSources:ordered, [nativeCaptures]:idsInOrder,
    aexusMergedExcerptIDs:idsInOrder.slice(1), mergedExcerptIDs:idsInOrder.slice(1), aexusMergedTopics:[...archive.values()]};
  if (ordered.length) assignPrimary(extras, ordered[0]);
  target.extras = extras;
  const mapped = (id: string) => {
    const original = resolve(id);
    return original && removed.has(original.topic.id) ? target.id : id;
  };
  for (const group of [...sheet.boundaries, ...sheet.summaries]) group.topics = [...new Set(group.topics.map(mapped))];
  // Cross-topic links stay drawable. A link internal to a merged card is retained with its original endpoints.
  const internal = Array.isArray(extras.aexusMergedRelationships) ? [...extras.aexusMergedRelationships] : [];
  sheet.relationships = sheet.relationships.filter(link=>{
    const source = mapped(link.source), destination = mapped(link.target);
    if (source === link.source && destination === link.target) return true;
    if (source === destination) { internal.push({...link}); return false; }
    link.source = source; link.target = destination;
    return true;
  });
  if (internal.length) extras.aexusMergedRelationships = internal;
  return target.id;
}
