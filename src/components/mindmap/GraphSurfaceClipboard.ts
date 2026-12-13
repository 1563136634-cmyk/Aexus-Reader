import type { Sheet, Topic } from "../../types/aexus";
import { assignCopiedTopicID, entries, reconcileTaskRollups, removeBranches } from "./workbookEditing";

export type BranchOperation="copy"|"cut"|"paste";
export interface BranchPayload {
  topics:Topic[];
  boundaries:Sheet["boundaries"];
  summaries:Sheet["summaries"];
  relationships:Sheet["relationships"];
}
export interface BranchClipboard {value?:BranchPayload}

function descendants(roots:Topic[]) {
  const all:Topic[]=[],stack=[...roots].reverse();
  while(stack.length){const t=stack.pop()!;all.push(t);for(let i=t.children.length-1;i>=0;i--)stack.push(t.children[i]);}
  return all;
}
function capture(sheet:Sheet,selected:ReadonlySet<string>):BranchPayload {
  const roots:Topic[]=[],stack=[sheet.root,...sheet.floating].reverse();
  while(stack.length){
    const t=stack.pop()!;
    if(selected.has(t.id))roots.push(t);
    else for(let i=t.children.length-1;i>=0;i--)stack.push(t.children[i]);
  }
  if(!roots.length)throw new Error("Select a removable topic before cutting, or a topic to copy");
  const ids=new Set(descendants(roots).map(t=>t.id)),all=(g:{topics:string[]})=>g.topics.length>0&&g.topics.every(id=>ids.has(id));
  return structuredClone({topics:roots,boundaries:sheet.boundaries.filter(all),summaries:sheet.summaries.filter(all),
    relationships:sheet.relationships.filter(r=>ids.has(r.source)&&ids.has(r.target))});
}
function paste(sheet:Sheet,parent:Topic,payload:BranchPayload):string[] {
  const data=structuredClone(payload),topics=descendants(data.topics);
  const ids=new Map<string,string>();
  for(const t of topics){const id=crypto.randomUUID();ids.set(t.id,id);ids.set(t.id.toLowerCase(),id);if(t.foreignID)ids.set(t.foreignID,id);}
  for(const t of topics){
    assignCopiedTopicID(t,ids.get(t.id)!);t.position=null;
    if(t.link?.trim().toLowerCase().startsWith("xmind:#")){
      let key=t.link.trim().slice(7);
      try{key=decodeURIComponent(key);}catch{/* Keep unrecognized archive links literal. */}
      const fresh=ids.get(key)??ids.get(key.toLowerCase());if(fresh)t.link="xmind:#"+fresh;
    }
  }
  for(const g of [...data.boundaries,...data.summaries]){g.id=crypto.randomUUID();g.topics=g.topics.map(id=>ids.get(id)!);}
  for(const b of data.boundaries)if("aexus.margin.legacyFrameID" in b)b["aexus.margin.legacyFrameID"]=b.id;
  for(const r of data.relationships){
    r.id=crypto.randomUUID();r.source=ids.get(r.source)!;r.target=ids.get(r.target)!;
    if("aexus.margin.legacyLinkID" in r)r["aexus.margin.legacyLinkID"]=r.id;
    Reflect.deleteProperty(r,"aexus.margin.linkRecord");
  }
  sheet.boundaries.push(...data.boundaries);sheet.summaries.push(...data.summaries);sheet.relationships.push(...data.relationships);
  parent.children.push(...data.topics);parent.collapsed=false;
  reconcileTaskRollups(sheet);
  return data.topics.map(t=>t.id);
}

// Both normal canvas edits and isolated replays use one workbook transaction.
// The clipboard belongs to the mounted workbook or to one replay, so embedded
// image/attachment references retain the same workbook resource table.
export function applyBranchClipboard(clipboard:BranchClipboard,operation:BranchOperation,sheet:Sheet,ids:readonly string[]):string[] {
  const rows=entries(sheet),lookup=new Map(rows.map(r=>[r.topic.id,r]));
  if(operation==="paste"){
    if(!clipboard.value?.topics.length)throw new Error("The branch clipboard is empty");
    const owner=lookup.get(ids[0])?.topic??sheet.root;
    const selected=paste(sheet,owner,clipboard.value);
    for(let row=lookup.get(owner.id);row;row=row.parent?lookup.get(row.parent.id):undefined)row.topic.collapsed=false;
    return selected;
  }
  const selected=new Set(ids);if(operation==="cut")selected.delete(sheet.root.id);
  const payload=capture(sheet,selected);
  if(operation==="copy"){clipboard.value=payload;return [...ids];}
  const parent=lookup.get(payload.topics[0].id)?.parent;
  removeBranches(sheet,payload.topics.map(t=>t.id));clipboard.value=payload;
  return [parent?.id??sheet.root.id];
}
