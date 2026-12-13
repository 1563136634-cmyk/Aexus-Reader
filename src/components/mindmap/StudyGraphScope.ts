import type { Sheet, Topic, Workbook } from "../../types/aexus";
import { childMapOwnerKey, childSheetPlan } from "./MapChildSheet";
import { entries, newTopic, reconcileTaskRollups } from "./workbookEditing";

const ownerField="aexus.margin.childMapID", detailsField="aexus.margin.nodeDetails";
export interface StudyGraphPlan {workbook:Workbook;sheetId:string;ids:string[]}
export interface GraphOwner {topic:Topic;parent:Sheet;child:Sheet}
function details(topic:Topic):Record<string,unknown>|null {
  const value=topic.extras[detailsField];
  return value&&typeof value==="object"&&!Array.isArray(value)?value as Record<string,unknown>:null;
}

export function graphOwners(book:Workbook):GraphOwner[] {
  const topics=new Map<string,{topic:Topic;parent:Sheet}|null>();
  for(const parent of book.sheets)for(const {topic} of entries(parent)){
    for(const key of new Set([topic.id,childMapOwnerKey(topic)]))
      topics.set(key,topics.has(key)?null:{topic,parent});
  }
  const resolved=new Map<string,GraphOwner|null>();
  for(const child of book.sheets){
    const key=child.extras[ownerField],match=typeof key==="string"?topics.get(key):null;
    if(match&&match.parent!==child){
      resolved.set(match.topic.id,resolved.has(match.topic.id)?null:{...match,child});
    }
  }
  return [...resolved.values()].filter((row):row is GraphOwner=>row!==null).sort((a,b)=>{
    const ad=details(a.topic),bd=details(b.topic);
    const order=(Number(ad?.sortOrder)||0)-(Number(bd?.sortOrder)||0);
    return order||String(ad?.createdAt??"").localeCompare(String(bd?.createdAt??""));
  });
}

export function mainGraphSheet(book:Workbook,sheet:Sheet,owners:GraphOwner[]):Sheet {
  const visited=new Set<string>();
  let current=sheet;
  while(!visited.has(current.id)){
    visited.add(current.id);
    const relation=owners.find(row=>row.child===current);
    if(!relation&&!current.extras[ownerField])return current;
    if(!relation)break;
    current=relation.parent;
  }
  return book.sheets.find(s=>!s.extras[ownerField])??sheet;
}

function changeSheet(book:Workbook,source:Sheet,changed:Sheet) {
  return {...book,sheets:book.sheets.map(s=>s===source?changed:s)};
}

export function createStudyCard(book:Workbook,sheet:Sheet,parentID:string|null,title:string,asChildMap:boolean):StudyGraphPlan {
  const changed=structuredClone(sheet),card=newTopic(title);
  const parent=parentID?entries(changed).find(row=>row.topic.id===parentID)?.topic:null;
  if(parentID&&!parent)throw new Error("The parent card is no longer in this sheet");
  if(parent){parent.collapsed=false;parent.children.push(card);}
  else if(changed.options.freePosition)changed.floating.push(card);
  else {changed.root.collapsed=false;changed.root.children.push(card);}
  const next=changeSheet(book,sheet,changed);
  return asChildMap?childSheetPlan(next,changed,card.id):{workbook:next,sheetId:changed.id,ids:[card.id]};
}

export function collapseStudyBranches(book:Workbook,sheet:Sheet,collapsed:boolean,selection:string[]):StudyGraphPlan {
  const next=structuredClone(sheet);
  for(const row of entries(next))if(row.topic.children.length)row.topic.collapsed=collapsed;
  return {workbook:changeSheet(book,sheet,next),sheetId:sheet.id,ids:selection};
}

function linkID(value:string|null|undefined) {
  if(!value||!value.toLowerCase().startsWith("xmind:#"))return "";
  try{return decodeURIComponent(value.slice(7));}catch{return value.slice(7);}
}

/** A converted sheet starts with a display-only root. Retain real cards and edited roots when joining maps. */
function retainRoot(book:Workbook,child:Sheet,owner:Topic) {
  const root=child.root;
  // A migration can select a real, single legacy card as the sheet root.
  if(root.foreignID||Object.keys(root.extras).length||root.notes||root.image||root.task||root.equation||
     root.callout||root.sticker||root.labels.length||root.markers.length||root.position||root.skeleton||
     (root.link&&linkID(root.link)!==owner.id)||root.title!==owner.title)return true;
  if(JSON.stringify(root.style)!==JSON.stringify(owner.style))return true;
  return book.sheets.some(s=>entries(s).some(({topic})=>topic!==root&&linkID(topic.link)===root.id));
}

export function restoreStudyBranch(book:Workbook,relation:GraphOwner):StudyGraphPlan {
  const {child,parent,topic}=relation, restored=structuredClone(parent);
  const target=entries(restored).find(row=>row.topic.id===topic.id)?.topic;
  if(!target||!book.sheets.includes(child)||!book.sheets.includes(parent)||child===parent)
    throw new Error("The child-map owner changed");
  if(book.sheets.filter(s=>s.extras[ownerField]===child.extras[ownerField]).length!==1)
    throw new Error("Ambiguous child-map ownership");
  const copy=structuredClone(child),keep=retainRoot(book,child,topic);
  const moving=entries(copy).filter(row=>keep||row.topic!==copy.root);
  const ids=new Set(entries(restored).map(r=>r.topic.id));
  if(moving.some(({topic:t})=>ids.has(t.id)))throw new Error("The maps contain duplicate topic identities");
  const scope=typeof parent.extras[ownerField]==="string"?parent.extras[ownerField]:null;
  for(const {topic:t} of moving){
    const d=details(t);if(d)t.extras[detailsField]={...d,childMindMapOwnerID:scope};
  }
  const d=details(target);
  if(d)target.extras[detailsField]={...d,hasChildMindMap:false};
  target.collapsed=false;
  target.children.push(...(keep?[copy.root]:copy.root.children),...copy.floating);
  reconcileTaskRollups(restored);

  const movedID=(value:string)=>!keep&&value===copy.root.id?target.id:value;
  for(const key of ["relationships","boundaries","summaries"] as const){
    const used=new Set(restored[key].map(annotation=>annotation.id));
    if(copy[key].some(a=>used.has(a.id)))throw new Error("The maps contain duplicate annotation identities");
  }
  restored.relationships.push(...copy.relationships.map(r=>({...r,source:movedID(r.source),target:movedID(r.target)})));
  restored.boundaries.push(...copy.boundaries.map(b=>({...b,topics:[...new Set(b.topics.map(movedID))]})));
  restored.summaries.push(...copy.summaries.map(s=>({...s,topics:[...new Set(s.topics.map(movedID))]})));
  const sheets=book.sheets.filter(s=>s!==child).map(s=>s===parent?restored:s);
  return {workbook:{...book,sheets,metadata:{...book.metadata,activeSheetId:parent.foreignID??parent.id}},
    sheetId:parent.id,ids:[target.id]};
}
