import type { Boundary, CodableRect, Sheet, Topic } from "../../types/aexus";
import { topicTaskProgressState } from "./TopicTaskProgress";

export function reconcileTaskRollups(sheet: Sheet) {
  const { updates } = topicTaskProgressState([sheet.root, ...sheet.floating]);
  if (!updates.size) return;
  for (const { topic } of entries(sheet)) {
    const updated = updates.get(topic.id);
    if (updated) topic.task = updated;
  }
}

export function newTopic(title: string): Topic {
  return { id: crypto.randomUUID(), title, children: [], style: {shape:"rounded", lineWidth:2, lineStyle:"curve", tapered:false, handDrawn:false}, notes:"", labels:[], markers:[], collapsed:false, extras:{} };
}

/** A copied card keeps its text, comments and citations. The study writer derives
 * its new parent, sheet owner and neighbors from the submitted workbook. */
export function assignCopiedTopicID(topic:Topic,id:string) {
  const extras=topic.extras;
  if(extras.id===topic.id || topic.foreignID&&extras.id===topic.foreignID)extras.id=id;
  topic.id=id;
  delete topic.foreignID;
  delete extras["aexus.margin.legacyNodeID"];
  delete extras.aexusLegacyNodeID;
  delete extras["aexus.margin.richCardReadBase"];
  delete extras["aexus.margin.syntheticChildRoot"];
  const detail=extras["aexus.margin.nodeDetails"];
  if(detail&&typeof detail==="object"&&!Array.isArray(detail)){
    Object.assign(detail,{id,parentID:null,childMindMapOwnerID:null,hasChildMindMap:false,linkedNodeIDs:[]});
  }
}

export function newSheet(title: string): Sheet {
  return {id:crypto.randomUUID(), title, root:newTopic(title), floating:[], skeleton:"tree", theme:"classic",
    options:{rainbow:true,autoBalance:true,freePosition:false,compact:false,numbering:false},
    relationships:[], boundaries:[], summaries:[], allowOverlap:false,showLegend:false,taperedDefault:false,extras:{}};
}

export type Entry = { topic:Topic; parent:Topic|null; depth:number };
export function entries(sheet: Sheet): Entry[] {
  const result: Entry[] = [], seen = new Set<string>();
  const pending: Entry[] = [sheet.root, ...sheet.floating].reverse().map(topic => ({topic,parent:null,depth:0}));
  while (pending.length) {
    const item = pending.pop()!;
    if (seen.has(item.topic.id)) continue;
    seen.add(item.topic.id);
    result.push(item);
    for (let i=item.topic.children.length-1;i>=0;i--) pending.push({topic:item.topic.children[i],parent:item.topic,depth:item.depth+1});
  }
  return result;
}

export function fixedBoundaryRect(boundary:Boundary):CodableRect|undefined {
  const rect=(boundary as Boundary & {["aexus.margin.frameRect"]?:Partial<CodableRect>})["aexus.margin.frameRect"];
  if(!rect||typeof rect!=="object")return;
  const {x,y,width,height}=rect;
  if(typeof x==="number"&&typeof y==="number"&&typeof width==="number"&&typeof height==="number"&&[x,y,width,height].every(Number.isFinite)&&width>0&&height>0)return {x,y,width,height};
}

/** Canonical IDs take precedence over unique foreign and legacy annotation references. */
export function topicReferences(rows: Entry[]) {
  const refs = new Map<string, string | null>();
  for (const {topic} of rows) {
    for (const alias of [topic.foreignID, topic.extras["aexus.margin.legacyNodeID"]]) {
      if (typeof alias !== "string" || !alias) continue;
      const found = refs.get(alias);
      refs.set(alias, found === undefined || found === topic.id ? topic.id : null);
    }
  }
  for (const {topic} of rows) refs.set(topic.id, topic.id);
  return refs;
}

/** Delete and cut operate on the complete tree. A filter must expose the entire branch. */
export function canRemoveBranches(rows:Entry[],root:string,ids:readonly string[],visible:ReadonlySet<string>|null) {
  if(!visible)return ids.some(id=>id!==root);
  const removing=new Set(ids.filter(id=>id!==root));
  if(!removing.size)return false;
  for(const {topic,parent} of rows){
    if(parent&&removing.has(parent.id))removing.add(topic.id);
    if(removing.has(topic.id)&&!visible.has(topic.id))return false;
  }
  return true;
}

export function removeBranches(sheet:Sheet, ids:string[], rows=entries(sheet), check?:(node:Topic)=>void) {
  const selected = new Set(ids.filter(id => id !== sheet.root.id)), removed = new Set<string>();
  const families = new Map<Topic[],Set<string>>();
  for (const {topic,parent} of rows) {
    if (!selected.has(topic.id) && !(parent && removed.has(parent.id))) continue;
    check?.(topic);
    removed.add(topic.id);
    const siblings = parent?.children ?? sheet.floating;
    const drop = families.get(siblings) ?? new Set<string>();
    drop.add(topic.id);
    families.set(siblings,drop);
  }
  for (const [siblings,drop] of families) {
    let count = 0;
    for (const topic of siblings) if (!drop.delete(topic.id)) siblings[count++] = topic;
    siblings.length = count;
  }
  reconcileTaskRollups(sheet);
  if (!sheet.boundaries.length && !sheet.summaries.length && !sheet.relationships.length) return;
  const refs = topicReferences(rows), keep = (id:string) => !removed.has(refs.get(id) ?? id);
  sheet.boundaries = sheet.boundaries.map(b=>({...b,topics:b.topics.filter(keep)})).filter(b=>b.topics.length||!!fixedBoundaryRect(b));
  sheet.summaries = sheet.summaries.map(s=>({...s,topics:s.topics.filter(keep)})).filter(s=>s.topics.length);
  sheet.relationships = sheet.relationships.filter(r=>keep(r.source)&&keep(r.target));
}

export function moveTopic(sheet:Sheet, id:string, target:string) {
  const rows = entries(sheet), byId = new Map(rows.map(row=>[row.topic.id,row]));
  const moving = byId.get(id), next = byId.get(target);
  if (!moving || !next || id===sheet.root.id || moving.parent?.id===target) return false;
  for(let check: Entry|undefined=next;check;check=check.parent?byId.get(check.parent.id):undefined) if(check.topic.id===id)return false;
  const from=moving.parent?.children??sheet.floating;
  from.splice(from.indexOf(moving.topic),1);
  next.topic.children.push(moving.topic);
  next.topic.collapsed=false;
  moving.topic.position=null;
  reconcileTaskRollups(sheet);
  return true;
}

export function reorderTopic(sheet:Sheet,id:string,anchor:string,placement:"before"|"after") {
  const all=entries(sheet),lookup=new Map(all.map(r=>[r.topic.id,r]));
  const moving=lookup.get(id), target=lookup.get(anchor);
  if(!moving||!target||id===sheet.root.id||id===anchor||anchor===sheet.root.id)return false;
  for(let p=target.parent;p;p=lookup.get(p.id)?.parent??null)if(p.id===id)return false;
  const from=moving.parent?.children??sheet.floating;
  const dest=target.parent?.children??sheet.floating;
  const at=from.indexOf(moving.topic), anchorAt=dest.indexOf(target.topic);
  if(at<0||anchorAt<0||from===dest&&at===anchorAt+(placement==="before"?-1:1))return false;
  from.splice(at,1);
  dest.splice(dest.indexOf(target.topic)+(placement==="after"?1:0),0,moving.topic);
  if(target.parent)moving.topic.position=null;
  reconcileTaskRollups(sheet);
  return true;
}
