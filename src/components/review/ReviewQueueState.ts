import type { Flashcard, ReviewLog, ReviewTab } from "../../types/aexus";
import { cardClozes } from "./ReviewContent";
import type { Perspective } from "./ReviewSource";

export type Order = "due" | "title" | "new" | "page" | "difficulty" | "random";
export type { ReviewTab } from "../../types/aexus";
export const sortNames: Record<Order,string> = {
  due:"dueDateAscending", title:"titleAlphabetical", new:"addedDateDescending", page:"sourcePageOrder",
  difficulty:"difficultyDescending", random:"randomShuffle",
};
export const drawerNames: Record<Perspective,string> = {
  card:"sourceCard", document:"originalBookPDF", map:"mindMapPosition", dual:"dualSplit",
};
const tabs: Record<string,ReviewTab> = {
  decks:"deckHome",deckHome:"deckHome",dueQueue:"dueStage",dueStage:"dueStage",practiceAll:"cramAllStage",
  cramAllStage:"cramAllStage",incorrect:"incorrect",browser:"cardBrowser",cardBrowser:"cardBrowser",
  analytics:"statsHeatmap",statsHeatmap:"statsHeatmap",
};
const drawers: Record<string,Perspective|"closed"> = {
  sourceCard:"card",card:"card",originalBookPDF:"document",document:"document",mindMapPosition:"map",mindmap:"map",
  dualSplit:"dual",context:"dual",closed:"closed",none:"closed",
};

export interface ReviewOptions {
  tab: ReviewTab; deckName: string; dueOnly: boolean; rating: number; documentID: string; tag: string;
  colorIndex: number; starredOnly: boolean; sort: Order; search: string; compact: boolean;
  multiSelect: boolean; selectedCardIDs: string[];
}
export const initialOptions: ReviewOptions = {tab:"dueStage",deckName:"",dueOnly:false,rating:0,documentID:"",
  tag:"",colorIndex:-1,starredOnly:false,sort:"due",search:"",compact:false,multiSelect:false,selectedCardIDs:[]};

export interface QueuedReview {
  requestID: string; studySetID: string|null; patch: Partial<ReviewOptions>; cardID?:string;
  drawer?:Perspective|"closed"; leftSidebar?:boolean; back?:boolean; expiresAt?:number;
}

function nonempty(value: unknown): value is string {return typeof value === "string" && !!value.trim();}

export function parseQueuedReview(raw: string): QueuedReview | null {
  let obj: Record<string,unknown>;
  try { obj=JSON.parse(raw); } catch { return null; }
  if (!obj || Array.isArray(obj) || typeof obj !== "object" || !nonempty(obj.requestID)) return null;
  if (obj.studySetID != null && !nonempty(obj.studySetID)) return null;
  const patch: Partial<ReviewOptions> = {};
  const result: QueuedReview = {requestID:obj.requestID,studySetID:typeof obj.studySetID==="string"?obj.studySetID:null,patch};
  let changed=false;
  for (const [key,value] of Object.entries(obj)) {
    if (key==="studySetID" || key==="requestID") continue;
    if (key==="expiresAt") {
      if (typeof value !== "number" || !Number.isFinite(value) || value <= Date.now()) return null;
      result.expiresAt=value; continue;
    }
    changed=true;
    switch(key){
      case "tab": if(typeof value!=="string" || !Object.hasOwn(tabs,value))return null; patch.tab=tabs[value]; break;
      case "rightDrawer": if(typeof value!=="string" || !Object.hasOwn(drawers,value))return null; result.drawer=drawers[value]; break;
      case "sort": {
        const sort=(Object.keys(sortNames) as Order[]).find(k=>sortNames[k]===value);
        if(!sort)return null;patch.sort=sort;break;
      }
      case "cardID": if(!nonempty(value))return null;result.cardID=value;break;
      case "search": case "tag": case "documentID": case "deckName":
        if(typeof value!=="string")return null;patch[key]=value;break;
      case "rating": case "colorIndex":
        if(typeof value!=="number" || !Number.isInteger(value) || value<(key==="rating"?0:-1) || value>(key==="rating"?4:15))return null;
        patch[key]=value;break;
      case "leftSidebar": case "isBackRevealed":
        if(typeof value!=="boolean")return null;
        if(key==="leftSidebar")result.leftSidebar=value;else result.back=value;break;
      case "dueOnly": case "compact": case "multiSelect": case "starredOnly":
        if(typeof value!=="boolean")return null;patch[key]=value;break;
      case "selectedCardIDs":
        if(!Array.isArray(value)||!value.every(nonempty)||new Set(value).size!==value.length)return null;
        patch.selectedCardIDs=value;break;
      default:return null;
    }
  }
  if(!changed || (patch.multiSelect===false && patch.selectedCardIDs?.length))return null;
  if(patch.multiSelect===false)patch.selectedCardIDs=[];
  else if(patch.selectedCardIDs)patch.multiSelect=true;
  return result;
}

export function latestRatings(logs:ReviewLog[]) {
  const latest=new Map<string,ReviewLog>();
  for(const row of logs) {
    const previous=latest.get(row.cardID);
    if(!previous || row.reviewedAt>previous.reviewedAt || (row.reviewedAt===previous.reviewedAt && row.id>previous.id))latest.set(row.cardID,row);
  }
  return latest;
}

export function reviewDeckTotals(cards:readonly Flashcard[], now:number) {
  const totals = new Map<string,{count:number;due:number}>();
  for (const card of cards) {
    const value = totals.get(card.deckName) ?? {count:0,due:0};
    value.count++; if (card.dueAt <= now) value.due++;
    totals.set(card.deckName,value);
  }
  return [...totals].sort(([a],[b])=>a.localeCompare(b));
}

export const questionModes = {
  cloze:["挖空","Cloze"], titleToContent:["标题到内容","Title to content"],
  frontBack:["正反面","Front and back"], excerptToComment:["摘录到批注","Excerpt to comment"],
} as const;

const titleOrder = new Intl.Collator(undefined,{numeric:true});

export const UNTITLED_DECK_SENTINEL = "\u0000__aexus_untitled_deck__";

export function deckNameFromFilter(deckFilter: string): string {
  return deckFilter === UNTITLED_DECK_SENTINEL ? "" : deckFilter;
}

export function deckFilterFromName(deckName: string): string {
  return deckName === "" ? UNTITLED_DECK_SENTINEL : deckName;
}

export function deckDisplayLabel(deckFilterOrName: string, t: (zh: string, en: string) => string): string {
  return !deckFilterOrName || deckFilterOrName === UNTITLED_DECK_SENTINEL
    ? t("未命名卡片组", "Untitled deck")
    : deckFilterOrName;
}

export function deckFilterMatches(deckFilter: string, cardDeckName: string) {
  if (!deckFilter) return true;
  if (deckFilter === UNTITLED_DECK_SENTINEL) return cardDeckName === "";
  return cardDeckName === deckFilter;
}

export function filterReviewCards(cards:Flashcard[], opt:ReviewOptions, mode:string, now:number, seed:number,
  ratings:ReadonlyMap<string,ReviewLog>, documentTitles:ReadonlyMap<string,string>) {
  const q=opt.search.trim().toLocaleLowerCase();
  const tagNeedle=q.startsWith("#")?q.slice(1):q;
  function hash(id:string){let h=seed*0xffffffff|0;for(const char of id)h=Math.imul(h^char.charCodeAt(0),16777619);return h>>>0;}
  const result=cards.filter(c=>{
    if(!deckFilterMatches(opt.deckName,c.deckName) || (opt.documentID && c.documentID!==opt.documentID) ||
       (opt.dueOnly && c.dueAt>now) || (opt.colorIndex>=0 && c.colorIndex!==opt.colorIndex) ||
       (opt.starredOnly && !c.isStarred) || (opt.tag && !c.tags.includes(opt.tag)) ||
       (opt.rating && ratings.get(c.id)?.rating!==opt.rating))return false;
    if (mode === "qa") {
      if(c.questionMode==="cloze" || cardClozes(c).some(part=>part.group!==undefined)) return false;
    } else if (mode && c.questionMode!==mode) return false;
    if (!q) return true;
    if ([c.frontTitle,c.frontPrompt,c.backContent,c.deckName,...c.tags].join(" ").toLocaleLowerCase().includes(q)) return true;
    return !!tagNeedle && c.tags.some(tag => tag.replace(/^#/, "").toLocaleLowerCase().includes(tagNeedle));
  });
  return result.sort((a,b)=>{
    let cmp=0;
    switch(opt.sort){
      case "title": cmp=titleOrder.compare(a.frontTitle||a.frontPrompt,b.frontTitle||b.frontPrompt);break;
      case "new": cmp=b.createdAt-a.createdAt;break;
      case "page": {
        const aDocument=a.documentID??null,bDocument=b.documentID??null;
        if(aDocument!==bDocument){
          if(aDocument===null)cmp=1;
          else if(bDocument===null)cmp=-1;
          else cmp=titleOrder.compare(documentTitles.get(aDocument)??aDocument,documentTitles.get(bDocument)??bDocument)
            || (aDocument<bDocument?-1:1);
        }else{
          const aPage=a.pageIndex==null?Infinity:Math.max(0,a.pageIndex);
          const bPage=b.pageIndex==null?Infinity:Math.max(0,b.pageIndex);
          cmp=aPage===bPage?a.createdAt-b.createdAt:aPage<bPage?-1:1;
        }
        break;
      }
      case "difficulty": {
        const aDifficulty=Number.isFinite(a.difficulty)?a.difficulty:0;
        const bDifficulty=Number.isFinite(b.difficulty)?b.difficulty:0;
        cmp=bDifficulty-aDifficulty || a.dueAt-b.dueAt;break;
      }
      case "random": cmp=hash(a.id)-hash(b.id);break;
      case "due": cmp=a.dueAt-b.dueAt;break;
    }
    return cmp || (a.id<b.id?-1:a.id>b.id?1:0);
  });
}

export function studyQueue(filtered:Flashcard[], tab:ReviewTab, done:ReadonlySet<string>, incorrect:Set<string>, now:number){
  if(tab==="cardBrowser")return filtered;
  if(tab==="incorrect")return filtered.filter(c=>incorrect.has(c.id)&&!done.has(c.id));
  if(tab==="cramAllStage")return filtered.filter(c=>!done.has(c.id));
  // A practice result never suppresses a scheduled review, including a due learning step.
  return filtered.filter(c=>c.dueAt<=now);
}
