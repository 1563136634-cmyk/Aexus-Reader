import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { ChevronRight, FileText, LocateFixed, MoreHorizontal, Plus, Search } from "lucide-react";
import { confirmAction } from "../../api/confirmAction";
import { HIGHLIGHT_PALETTE, type Sheet, type Topic, type TaskInfo } from "../../types/aexus";
import { useNativeClipboardActions, type NativeClipboardCommand, type NativeClipboardOwner } from "./useNativeClipboardActions";
import { useAexusStore } from "../../store/useAexusStore";
import { hasPrimaryModifier } from "../common/ShortcutCatalog";
import { rawDetail, detailKey } from "../study/StudyCardModel";
import { OutlinePanelButton, OutlineStudyPanels, useOutlineStudy, type OutlineEntry } from "./OutlineStudyPanels";
import { StandaloneOwnerContext } from "../../store/standaloneOwner";
import { hasInputFocus, hasModalFocus } from "../../store/desktopCommands";
import { useText } from "../../store/i18n";
import { canUseNativeContextMenu, showNativeContextMenu, type NativeMenuSpec } from "../../api/nativeContextMenu";
import { canRemoveBranches, entries, moveTopic, newTopic, removeBranches, reorderTopic, type Entry } from "./workbookEditing";
import { sourcesFor } from "./SourceMerge";
import { taskProgressPercent } from "./TaskProgressValue";
import { topicTaskProgressState } from "./TopicTaskProgress";
import "./editor.css";
import "./OutlineDetail.css";

type MutateSheet = (fn:(sheet:Sheet)=>void)=>void;
interface OutlineProps {
  clipboardOwner:NativeClipboardOwner; selectedTopicIds?:readonly string[];
  deleteRef?:RefObject<(()=>void)|null>;
  sheet: Sheet; selectedTopicId: string|null; onSelect:(id:string,origin?:"recorded"|"projection")=>void; onRename:(id:string,title:string)=>void;
  onAddChild:(id:string)=>void; onToggleCollapse:(id:string)=>void; onEdit?:MutateSheet;
  onShowMap?:(id:string)=>void; onJumpSource?:(id:string,anchor?:DOMRect)=>void;
  studySetId?:string; allSheets?:Sheet[]; focusId?:string|null;
  displaySheet?:Sheet; onHiddenEdit?:()=>void;
  onEditAll?:(update:(sheets:Sheet[])=>void)=>void;
  onSelectMany?:(ids:string[])=>void;
  onNavigateSheet?:(sheetId:string,topicId:string)=>void;
}
type OutlineAction = "indent" | "outdent" | "up" | "down" | "before" | "after" | "parent" | "delete";
function family(sheet:Sheet,row:Entry) {
  const siblings = row.parent?.children ?? sheet.floating;
  return {siblings,i:siblings.indexOf(row.topic)};
}
function treeAction(sheet:Sheet,id:string,action:OutlineAction,title:string):string|null {
  const row = entries(sheet).find(item=>item.topic.id===id);
  if (!row) return null;
  const {topic,parent} = row;
  const {siblings,i} = family(sheet,row);
  if (id===sheet.root.id) {
    if (action!=="before" && action!=="after") return null;
    const node=newTopic(title);
    topic.children.splice(action==="before"?0:topic.children.length,0,node); topic.collapsed=false; return node.id;
  }
  if (i<0) return null;
  switch(action) {
    case "indent": if (i===0) return null; moveTopic(sheet,id,siblings[i-1].id); break;
    case "outdent": if (!parent || parent.id===sheet.root.id) return null; reorderTopic(sheet,id,parent.id,"after"); break;
    case "up": if (i===0) return null; reorderTopic(sheet,id,siblings[i-1].id,"before"); break;
    case "down": if (i===siblings.length-1) return null; reorderTopic(sheet,id,siblings[i+1].id,"after"); break;
    case "before": case "after": {
      const node=newTopic(title); siblings.splice(i+(action==="after"?1:0),0,node); return node.id;
    }
    case "parent": {
      const node=newTopic(title); node.children=[topic]; node.position=topic.position; topic.position=null;
      siblings.splice(i,1,node); return node.id;
    }
    case "delete": removeBranches(sheet,[id]); return parent?.id ?? sheet.root.id;
  }
  return id;
}

export function OutlineView({sheet,selectedTopicId,selectedTopicIds,clipboardOwner,deleteRef,onSelect,onRename,onAddChild,onToggleCollapse,onEdit,onShowMap,onJumpSource,studySetId,allSheets,focusId,onEditAll,onSelectMany,onNavigateSheet,displaySheet,onHiddenEdit}:OutlineProps) {
  const scope=useContext(StandaloneOwnerContext);
  const platform=useAexusStore(s=>s.platform);
  const t=useText(), rows=useMemo(()=>entries(sheet),[sheet]);
  const [query,setQuery]=useState(""), [editing,setEditing]=useState(""), [initialTitle,setInitialTitle]=useState("");
  const [details,setDetails]=useState<string|null>(null), [notes,setNotes]=useState(""), [labels,setLabels]=useState("");
  const [detailsPos,setDetailsPos]=useState<{left:number;top:number}|null>(null);
  const detailsBaseline=useRef({notes:"",labels:""});
  const [menu,setMenu]=useState<{id:string;x:number;y:number;anchorRight?:number}|null>(null);
  const menuRef=useRef<HTMLDivElement>(null);
  const [drop,setDrop]=useState<{id:string;place:"before"|"after"|"into"}|null>(null);
  const panel=useRef<HTMLDivElement>(null), search=useRef<HTMLInputElement>(null), cancelled=useRef(false), typedEntry=useRef(false);
  const focused=useRef(new Map<string,HTMLDivElement>()), term=query.trim().toLocaleLowerCase();
  const model=useOutlineStudy(sheet,allSheets,studySetId,focusId,query,()=>setQuery(""),
    displaySheet,studySetId?editing||details||undefined:undefined);
  useLayoutEffect(()=>{
    if(model.hiddenEdit)onHiddenEdit?.();
  },[model.hiddenEdit,onHiddenEdit]);
  const projected=model.filtered,filtered=projected.filter(row=>row.sheetId===sheet.id);
  const [marked,setMarked]=useState<string[]>([]),selectionAnchor=useRef<string|null>(null);
  // Move focus after React commits the new selection, before another key or double-click.
  const pendingFocus=useRef<string|null>(null);
  useLayoutEffect(()=>{
    const id=pendingFocus.current;
    pendingFocus.current=null;
    if(id&&!editing)focused.current.get(id)?.focus();
  });
  const [localRecall,setLocalRecall]=useState(false),[actionError,setActionError]=useState("");
  const storedRecall=useAexusStore(s=>s.settings["excerpt.recall-mask"]==="true");
  const recall=studySetId?storedRecall:localRecall;
  const markedSet=new Set(marked);
  if(selectedTopicIds){
    const active=new Set(selectedTopicIds);
    for(const row of filtered){
      if(active.has(row.topic.id))markedSet.add(row.key);else markedSet.delete(row.key);
    }
  }else if(!marked.length&&selectedTopicId)markedSet.add(JSON.stringify([sheet.id,selectedTopicId]));
  const selectedRows=projected.filter(row=>markedSet.has(row.key));
  const localSelection=selectedRows.filter(row=>row.sheetId===sheet.id);
  const modelFiltered=!!term||model.active;
  const lead=filtered.find(row=>row.topic.id===selectedTopicId)??filtered[0];
  // Sibling indices and commands must resolve against the complete, unprojected tree.
  const current=displaySheet&&lead?rows.find(row=>row.topic.id===lead.topic.id):lead;
  const changeMarked=(list:OutlineEntry[],lead?:OutlineEntry)=>{
    const next=[...new Set(list.map(row=>row.key))];
    setMarked(next);
    const active=list.filter(row=>row.sheetId===sheet.id).map(row=>row.topic.id);
    const position=lead?.sheetId===sheet.id?active.indexOf(lead.topic.id):-1;
    if(position>0)active.unshift(...active.splice(position,1));
    pendingFocus.current=active[0]??null;
    if(onSelectMany)onSelectMany(active);else if(lead&&lead.sheetId===sheet.id)onSelect(lead.topic.id);
  };
  const extendTo=(row:OutlineEntry,additive=false)=>{
    const first=selectionAnchor.current??projected.find(r=>r.sheetId===sheet.id&&r.topic.id===selectedTopicId)?.key;
    const a=projected.findIndex(r=>r.key===first),b=projected.indexOf(row);
    selectionAnchor.current=projected[a]?.key??row.key;
    const range=a<0?[row]:projected.slice(Math.min(a,b),Math.max(a,b)+1);
    changeMarked(additive?[...selectedRows,...range.filter(r=>!markedSet.has(r.key))]:range,row);
  };
  const pickRow=(e:React.MouseEvent,row:OutlineEntry)=>{
    if(e.metaKey||e.ctrlKey||e.shiftKey){
      e.preventDefault();e.stopPropagation();
      if(e.shiftKey)extendTo(row,e.metaKey||e.ctrlKey);
      else{
        const removing=markedSet.has(row.key);
        const next=removing?selectedRows.filter(r=>r.key!==row.key):[...selectedRows,row];
        const lead=removing?next.find(r=>r.sheetId===sheet.id):row;
        selectionAnchor.current=lead?.key??null;
        changeMarked(next,lead);
      }
    }else{
      if(row.sheetId===sheet.id)showRow(row.topic.id);else onNavigateSheet?.(row.sheetId,row.topic.id);
    }
  };
  function selectAll(){
    // Search also displays ancestors for context. They are not matches.
    const matches=projected.filter(row=>!row.ancestorOnly);
    selectionAnchor.current=matches[0]?.key??null;
    changeMarked(matches,lead);
  }
  const selectAllRef=useRef<()=>void>(()=>{});
  selectAllRef.current=()=>{
    if(scope?.active()===false||editing||details||hasModalFocus()||hasInputFocus())return;
    if(!panel.current?.offsetWidth||panel.current.closest(".mm-workspace")?.querySelector("dialog[open]"))return;
    selectAll();
  };
  useEffect(()=>{
    const onMenu=(event:Event)=>{
      if((event as CustomEvent<string>).detail!=="edit.select_all")return;
      selectAllRef.current();
    };
    window.addEventListener("aexus-menu-action",onMenu);
    return()=>window.removeEventListener("aexus-menu-action",onMenu);
  },[]);
  const updateSheets=(fn:(target:Sheet)=>void)=>{
    if(onEditAll)onEditAll(sheets=>{for(const s of sheets)fn(s);});
    else onEdit?.(fn);
  };
  const [activeLevel,setLevel]=useState(0);
  const rapidEntry=useRef<string|null>(null);
  const [expandedNote,setExpandedNote]=useState<string|null>(null);
  const fold=(id:string)=>{if(!modelFiltered){setLevel(0);onToggleCollapse(id);showRow(id);}};
  const changeDepth=(level:number)=>{
    setLevel(level);
    setQuery("");
    const target=new Map<string,boolean>();
    for(const row of model.scope){
      const collapsed=level!==0&&row.depth>=Math.max(1,level);
      if(row.topic.children.length&&row.topic.collapsed!==collapsed)target.set(row.key,collapsed);
    }
    let next:OutlineEntry|undefined=lead;
    while(next?.parent&&level!==0&&next.depth>Math.max(1,level)){
      const parentId:string=next.parent.id;
      next=filtered.find(r=>r.topic.id===parentId);
    }
    if(next)showRow(next.topic.id);
    if(!target.size)return;
    updateSheets(s=>{for(const {topic} of entries(s)){
      const next=target.get(JSON.stringify([s.id,topic.id]));if(next!==undefined)topic.collapsed=next;
    }});
  };
  const batch=(index:number)=>{
    const keys=new Set(selectedRows.map(r=>r.key)),color=HIGHLIGHT_PALETTE[index];
    if(keys.size<2||!color||selectedRows.every(({topic})=>topic.extras.aexusColorIndex===index&&topic.style.fill===color.cardHeader))return;
    updateSheets(s=>{for(const {topic} of entries(s))if(keys.has(JSON.stringify([s.id,topic.id]))){
      topic.extras.aexusColorIndex=index;
      topic.style.fill=color.cardHeader;
      if(topic.extras[detailKey] && typeof topic.extras[detailKey]==="object")
        topic.extras[detailKey]={...rawDetail(topic),colorIndex:index,updatedAt:Date.now()};
    }});
  };
  const showText=(value:string)=>recall?value.replace(/\{\{c\d+::([^}]+)\}\}/gi,(_whole,inside:string)=>"["+((inside.split("::")[1])||"…")+"]"):value;
  const selectionVisible=filtered.some(item=>item.topic.id===selectedTopicId);
  const menuRow = rows.find(row=>row.topic.id===menu?.id);
  function showRow(id:string,origin?:"recorded"|"projection") {
    const key=JSON.stringify([sheet.id,id]);
    selectionAnchor.current=key;
    pendingFocus.current=id;
    setMarked([key]);
    onSelect(id,origin);
  }
  function finishTitle(input: HTMLInputElement, topic: Topic) {
    rapidEntry.current=null;
    const next = input.value.trim();
    if (!cancelled.current && next && next !== topic.title) onRename(topic.id,next);
    setEditing(id => id === topic.id ? "" : id);
  }
  const begin = (topic:Topic,initialText?:string) => { cancelled.current=false;typedEntry.current=initialText!==undefined;setEditing(topic.id);setInitialTitle(initialText??topic.title);setMenu(null); };
  const run = (id:string,action:OutlineAction) => {
    if (!onEdit) return;
    setMenu(null); let target:string|null=null;
    if(modelFiltered&&["indent","outdent","up","down"].includes(action)){showRow(id);return;}
    onEdit(s=>{ target=treeAction(s,id,action,t("主题","Topic")); return target!==null; });
    if (target) {
      setQuery("");
      if (["after","before","parent"].includes(action)) {
        rapidEntry.current=target;
        showRow(target);
        cancelled.current=false;typedEntry.current=false;
        setInitialTitle(t("主题","Topic"));setEditing(target);
      }
      else showRow(target, action==="delete" ? "projection" : undefined);
    }else showRow(id);
  };
  function canRemove(selection:OutlineEntry[]){
    if(selection.some(row=>row.ancestorOnly))return false;
    return canRemoveBranches(rows,sheet.root.id,selection.map(row=>row.topic.id),
      modelFiltered||displaySheet ? new Set(filtered.map(row=>row.topic.id)) : null);
  }
  function removeSelection(selection:OutlineEntry[]){
    if(!onEdit||!canRemove(selection))return;
    const ids=selection.map(row=>row.topic.id);
    const fallback=selection.length===1?selection[0].parent?.id:null;
    onEdit(s=>removeBranches(s,ids));
    setMenu(null);setQuery("");
    showRow(fallback??sheet.root.id, "projection");
  }
  // Toolbar deletion must use this view's projected selection and hidden-child guard.
  useLayoutEffect(()=>{
    if(!deleteRef)return;
    deleteRef.current=onEdit&&canRemove(localSelection)?()=>removeSelection(localSelection):null;
    return ()=>{deleteRef.current=null;};
  });
  function treeFocused(){
    const el=document.activeElement;
    return !!el?.matches(".mm-tree-row")&&!!panel.current?.contains(el);
  }
  const clipboard=useNativeClipboardActions({...clipboardOwner,
    active:()=>treeFocused()&&clipboardOwner.active(),
    canCut:()=>canRemove(localSelection),
    read(){
      const state=clipboardOwner.read(),visible=new Set(localSelection.map(row=>row.topic.id));
      return {...state,ids:state.ids.filter(id=>visible.has(id))};
    },
    select(ids,target,origin){
      setQuery("");
      setMarked(ids.map(id=>JSON.stringify([target.id,id])));
      pendingFocus.current=ids[0]??null;
      selectionAnchor.current=ids.length?JSON.stringify([target.id,ids[0]]):null;
      clipboardOwner.select(ids,target,origin);
    }
  });
  function transfer(command:NativeClipboardCommand,selection=localSelection,fromMenu=false){
    setMenu(null);
    if(!clipboardOwner||command==="cut"&&!canRemove(selection))return;
    if(!treeFocused()){
      if(!fromMenu)return;
      const focusTarget=selection[0]?.topic.id??selectedTopicId;
      if(focusTarget)focused.current.get(focusTarget)?.focus({preventScroll:true});
    }
    void clipboard.run(command);
  }
  function systemClipboard(e:React.ClipboardEvent,command:NativeClipboardCommand){
    if(e.defaultPrevented||e.target!==document.activeElement||!treeFocused())return;
    e.preventDefault();e.stopPropagation();transfer(command);
  }
  function menuSelection(topic:Topic){
    const target=filtered.find(row=>row.topic.id===topic.id);
    return !target?[]:markedSet.has(target.key)?localSelection:[target];
  }
  const openMenu = (topic:Topic,x:number,y:number,alignRight=false) => {
    const box=panel.current?.getBoundingClientRect();
    if (!box) return;
    const selection=menuSelection(topic);
    if(selection.length===1)showRow(topic.id,"projection");
    else changeMarked(selection,selection.find(row=>row.topic.id===topic.id));
    const row = rows.find(item => item.topic.id === topic.id);
    const placeFallback = () => {
      const estW = 168, estH = 380;
      const anchorRight = alignRight ? x - box.left : undefined;
      const rawX = (alignRight ? x - estW : x) - box.left;
      const rawY = y - box.top;
      setMenu({
        id: topic.id,
        x: Math.max(6, Math.min(rawX, Math.max(6, box.width - estW - 6))),
        y: Math.max(6, Math.min(rawY, Math.max(6, box.height - estH - 6))),
        anchorRight,
      });
    };
    if (canUseNativeContextMenu() && row) {
      const specs: NativeMenuSpec[] = [];
      const handlers = new Map<string, () => void>();
      const push = (id: string, label: string, fn: () => void, enabled = true, accelerator?: string) => {
        if (enabled) handlers.set(id, fn);
        specs.push({ kind: "item", id, label, enabled, accelerator });
      };
      const isMac = useAexusStore.getState().platform === "macos";
      const cmd = (k: string) => isMac ? "⌘" + k : "Ctrl+" + k;
      push("copy",t("复制","Copy"),()=>transfer("copy",selection,true),true,cmd("C"));
      push("cut",t("剪切","Cut"),()=>transfer("cut",selection,true),!!onEdit&&canRemove(selection),cmd("X"));
      push("paste",t("粘贴","Paste"),()=>transfer("paste",selection,true),!!onEdit,cmd("V"));
      specs.push({kind:"separator"});
      push("rename", t("重命名", "Rename"), () => begin(topic));
      if (onShowMap) push("show-map", t("在导图中显示", "Focus in Mind Map"), () => onShowMap(topic.id));
      if (onJumpSource) push("show-source", t("查看原文", "Show Source"), () => onJumpSource(topic.id, new DOMRect(x, y, 1, 1)), sourcesFor(topic).length > 0);
      if (onEdit) {
        specs.push({ kind: "separator" });
        push("child", t("添加子主题", "Add Subtopic"), () => onAddChild(topic.id), true, isMac ? "⇥" : "Tab");
        const { siblings, i } = family(sheet, row);
        const root = topic.id === sheet.root.id;
        push("after", t("添加同级", "Add Sibling"), () => run(topic.id, "after"), true, isMac ? "↩" : "Enter");
        push("parent", t("插入父主题", "Insert Parent"), () => run(topic.id, "parent"), !root, isMac ? "⌘↩" : "Ctrl+Enter");
        specs.push({ kind: "separator" });
        push("details", t("编辑备注和标签…", "Edit Notes & Labels…"), () => openDetails(topic));
        specs.push({ kind: "separator" });
        push("up", t("上移", "Move Up"), () => run(topic.id, "up"), !root && i >= 1);
        push("down", t("下移", "Move Down"), () => run(topic.id, "down"), !root && i < siblings.length - 1);
        push("indent", t("缩进", "Indent"), () => run(topic.id, "indent"), !root && i >= 1);
        push("outdent", t("取消缩进", "Outdent"), () => run(topic.id, "outdent"), !root && Boolean(row.parent && row.parent.id !== sheet.root.id));
        specs.push({ kind: "separator" });
        push("delete", t("删除主题", "Delete Topic"), () => removeSelection(selection),canRemove(selection));
      }
      void showNativeContextMenu(specs, null).then(result => {
        if (!result.handled) {
          placeFallback();
          return;
        }
        if (result.selectedId) handlers.get(result.selectedId)?.();
      });
      return;
    }
    placeFallback();
  };
  useLayoutEffect(()=>{
    if(!menu||!menuRef.current||!panel.current)return;
    const box=panel.current.getBoundingClientRect(), el=menuRef.current.getBoundingClientRect();
    const maxX=Math.max(6,box.width-el.width-6), maxY=Math.max(6,box.height-el.height-6);
    const desiredX=menu.anchorRight!==undefined ? menu.anchorRight-el.width : menu.x;
    const nx=Math.max(6,Math.min(desiredX,maxX)), ny=Math.max(6,Math.min(menu.y,maxY));
    if(Math.abs(nx-menu.x)>1 || Math.abs(ny-menu.y)>1) setMenu(prev=>prev?{...prev,x:nx,y:ny}:null);
  },[menu]);
  const openDetails=(topic:Topic)=>{
    setMenu(null);
    if(details===topic.id)return;
    const dirty=Boolean(details && (notes!==detailsBaseline.current.notes || labels!==detailsBaseline.current.labels));
    const apply=()=>{
      const nextNotes=topic.notes, nextLabels=topic.labels.join(", ");
      detailsBaseline.current={notes:nextNotes,labels:nextLabels};
      const box=panel.current?.getBoundingClientRect();
      const rowRect=focused.current.get(topic.id)?.getBoundingClientRect();
      if(box && rowRect){
        const popW=Math.min(290,box.width*0.9), popH=Math.min(310,box.height-16);
        const left=Math.max(8,Math.min(rowRect.right-box.left-popW,box.width-popW-8));
        const below=rowRect.bottom-box.top+4;
        const top=below+popH<=box.height-8 ? below : Math.max(8,Math.min(rowRect.top-box.top-popH-4,box.height-popH-8));
        setDetailsPos({left,top});
      } else setDetailsPos(null);
      setDetails(topic.id);setNotes(nextNotes);setLabels(nextLabels);
    };
    if(dirty){
      const msg=t("当前主题备注有未保存的编辑，切换将会放弃修改。确定继续？","The current topic notes have unsaved edits. Switching will discard them. Continue?");
      void confirmAction({title:t("放弃未保存的备注","Discard unsaved notes"),message:msg,kind:"warning",okLabel:t("放弃","Discard"),cancelLabel:t("取消","Cancel")}).then(ok=>{if(ok)apply();});
      return;
    }
    apply();
  };
  useEffect(()=>{
    if (!menu) return;
    const dismiss=(e:PointerEvent)=>{
      if (scope && !scope.active()) return;
      if (!(e.target instanceof Element) || !panel.current?.querySelector(".mm-outline-menu")?.contains(e.target))setMenu(null);
    };
    document.addEventListener("pointerdown",dismiss,true);return ()=>document.removeEventListener("pointerdown",dismiss,true);
  },[menu,scope]);
  const keyRow=(e:React.KeyboardEvent<HTMLDivElement>,row:Entry,index:number)=>{
    if (scope?.active()===false || e.defaultPrevented || e.nativeEvent.isComposing || e.keyCode===229 || e.target!==e.currentTarget) return;
    const {topic,parent}=row, modifier=hasPrimaryModifier(e, useAexusStore.getState().platform);
    const navigate=(i:number)=>{
      const next=filtered[Math.max(0,Math.min(filtered.length-1,i))];
      if(e.shiftKey)extendTo(next);else showRow(next.topic.id);
    };
    const command=modifier&&!e.altKey&&!e.shiftKey?({c:"copy",x:"cut",v:"paste"} as const)[e.key.toLowerCase() as "c"|"x"|"v"]:undefined;
    if(command&&treeFocused())transfer(command);
    else if (e.key==="ContextMenu" || (e.shiftKey&&e.key==="F10")) {
      const rect=e.currentTarget.getBoundingClientRect();openMenu(topic,rect.right-160,rect.top);
    } else if (modifier && e.key.toLowerCase()==="a")selectAll();
    else if (modifier && e.key==="/" && topic.children.length) fold(topic.id);
    else if(e.key==="Enter"&&onEdit)run(topic.id,modifier?"parent":e.altKey||e.shiftKey?"before":"after");
    else if(modifier)return;
    else if(e.key==="Escape"&&(menu||details)){const restore=details;setMenu(null);setDetails(null);if(restore)focused.current.get(restore)?.focus({preventScroll:true});}
    else if(e.key==="Escape"&&term){setQuery("");showRow(topic.id);}
    else if(e.key==="Escape"&&onShowMap&&!panel.current?.closest(".mm-zen"))onShowMap(topic.id);
    else if(e.altKey && (e.key==="ArrowDown"||e.key==="ArrowUp")){if(selectedRows.length<2)run(topic.id,e.key==="ArrowUp"?"up":"down");}
    else if(e.key==="ArrowUp"||e.key==="ArrowDown")navigate(index+(e.key==="ArrowUp"?-1:1));
    else if(e.key==="Home"||e.key==="End")navigate(e.key==="Home"?0:filtered.length-1);
    else if(e.key==="PageUp"||e.key==="PageDown")navigate(index+(e.key==="PageUp"?-12:12));
    else if(e.key==="ArrowLeft") {if(topic.children.length&&!topic.collapsed&&!modelFiltered)fold(topic.id);else if(parent)showRow(parent.id);}
    else if(e.key==="ArrowRight"){if(topic.children.length && topic.collapsed&&!modelFiltered)fold(topic.id);else if(filtered[index+1]?.parent?.id===topic.id)showRow(filtered[index+1].topic.id);}
    else if(e.key===" "||e.key==="F2"||e.key==="Enter")begin(topic);
    else if(e.key==="Tab"&&onEdit)run(topic.id,e.shiftKey?"outdent":topic.id===sheet.root.id?"after":"indent");
    else if((e.key==="Delete"||e.key==="Backspace")&&onEdit)removeSelection(localSelection);
    else if(!e.altKey&&Array.from(e.key).length===1&&!/[\u0000-\u001f\u007f-\u009f\uf700-\uf8ff]/.test(e.key))begin(topic,e.key);
    else return;
    e.preventDefault();e.stopPropagation();
  };
  const placement=(e:React.DragEvent<HTMLDivElement>)=>{
    const box=e.currentTarget.getBoundingClientRect(), p=(e.clientY-box.top)/Math.max(box.height,1);
    return p<.25?"before":p>.75?"after":"into";
  };
  return <div ref={panel} className="mm-detail mm-outline-detail" onKeyDown={e=>{
    if(e.nativeEvent.isComposing || e.keyCode===229) return;
    if(e.key==="Escape"&&(menu||details)){e.preventDefault();e.stopPropagation();const restore=details;setMenu(null);setDetails(null);if(restore)focused.current.get(restore)?.focus({preventScroll:true});}
    if(hasPrimaryModifier(e, useAexusStore.getState().platform)&&e.key.toLowerCase()==="f"){e.preventDefault();e.stopPropagation();search.current?.focus();}
  }}>
    <header className="mm-tools"><strong title={sheet.title}>{sheet.title||t("大纲","Outline")}</strong>
      {onEdit&&<div className="mm-levels">{t("层级","Level")}
        {[1,2,3,0].map(level=><button key={level} type="button" aria-pressed={activeLevel===level}
          title={level?t("展开至第 "+level+" 级","Expand to level "+level):t("展开全部","Expand all")}
          onClick={()=>changeDepth(level)}>{level||t("全部","All")}</button>)}
      </div>}
      <label className="mm-find"><Search size={14}/><input ref={search} type="search" aria-label={t("搜索大纲","Search outline")} value={query} onChange={e=>setQuery(e.target.value)} placeholder={t("搜索大纲…","Search outline")}
        onKeyDown={e=>{
          if(e.nativeEvent.isComposing||e.keyCode===229)return;
          if(e.key==="Enter"){
            const match=filtered.find(row=>!row.ancestorOnly);
            if(match)showRow(match.topic.id);
          }else if(e.key==="Escape"){e.preventDefault();e.stopPropagation();setQuery("");if(lead)showRow(lead.topic.id);}
        }}/></label>
      <OutlinePanelButton name="outline-filter-panel" model={model}/><OutlinePanelButton name="outline-sort-panel" model={model}/>
      <OutlinePanelButton name="outline-expand-level-panel" model={model} disabled={!onEdit||!projected.length}/>
      <OutlinePanelButton name="outline-more-panel" model={model}/>
      {selectedRows.length>1&&<><small>{t("已选 ","Selected ")}{selectedRows.length}</small><OutlinePanelButton name="outline-batch-color-panel" model={model} disabled={!onEdit}/></>}
    </header>
    <OutlineStudyPanels model={model} actions={{changeDepth,batch,canEdit:!!onEdit,hasRows:projected.length>0,recall,
      canIndent:!!onEdit&&!!current&&current.topic.id!==sheet.root.id&&family(sheet,current).i>0,
      canOutdent:!!onEdit&&!!current?.parent&&current.parent.id!==sheet.root.id,
      hasDetails:!!details||!!panel.current?.closest(".study-shell")?.querySelector(".study-rich-card"),
      more:action=>{
        if(action==="all"){selectAll();return;}
        if(action==="recall"){
          if(studySetId)void useAexusStore.getState().setSetting("excerpt.recall-mask",String(!recall)).catch(e=>setActionError(String(e)));
          else setLocalRecall(!recall);
          return;
        }
        if(!current)return;
        const id=current.topic.id;
        if(action==="child")onAddChild(id);
        else if(action==="sibling")run(id,"after");
        else if(action==="details"){
          if(studySetId){
            const existing=panel.current?.closest(".study-shell")?.querySelector<HTMLElement>(".study-rich-card");
            if(existing)existing.querySelector<HTMLButtonElement>(".study-card-bar > button:last-child")?.click();
            else window.dispatchEvent(new CustomEvent("aexus-presentation",{detail:{studySetID:studySetId,nodeID:id,surface:"card-editor",isPresented:true}}));
          }else if(details)setDetails(null);else openDetails(current.topic);
        }else run(id,action);
      }}}/>
    {actionError&&<p role="alert">{actionError}<button onClick={()=>setActionError("")}>{t("关闭","Close")}</button></p>}
    <div className="mm-outline" role="tree" onCopy={e=>systemClipboard(e,"copy")} onCut={e=>systemClipboard(e,"cut")} onPaste={e=>systemClipboard(e,"paste")} aria-multiselectable="true" aria-label={t("主题大纲","Topic outline")}>{filtered.map((row,index)=>{
      const {topic,depth}=row;
      return <div key={topic.id} role="treeitem" data-topic-id={topic.id} data-sheet-id={sheet.id} data-marked={markedSet.has(row.key)} data-context={row.ancestorOnly} ref={el=>{if(el)focused.current.set(topic.id,el);else focused.current.delete(topic.id);}}
        aria-level={depth+1} aria-expanded={topic.children.length?Boolean(modelFiltered||!topic.collapsed):undefined} aria-selected={markedSet.has(row.key)}
        className="mm-tree-row" data-root={topic.id===sheet.root.id} data-drop={drop?.id===topic.id?drop.place:undefined}
        tabIndex={(selectedTopicId===topic.id||(!selectionVisible&&index===0))?0:-1}
        onMouseDown={e=>{if(e.button!==0||e.ctrlKey||e.metaKey||e.shiftKey)e.preventDefault();}}
        onFocus={e=>{if(e.target===e.currentTarget&&selectedRows.length<2&&selectedTopicId!==topic.id)showRow(topic.id);}}
        onClick={e=>{if(!(e.target as Element).closest("button,input,textarea"))pickRow(e,row);}}
        onDoubleClick={e=>{if(!(e.target as Element).closest("button,input,textarea"))begin(topic);}}
        onContextMenu={e=>{
          if((e.target as Element).closest("input,textarea,[contenteditable]"))return;
          e.preventDefault();openMenu(topic,e.clientX,e.clientY);
        }} onKeyDown={e=>keyRow(e,row,index)}
        draggable={Boolean(onEdit&&!editing&&topic.id!==sheet.root.id)}
        onDragStart={e=>{e.dataTransfer.setData("application/x-aexus-topic",topic.id);e.dataTransfer.effectAllowed="move";}}
        onDragOver={e=>{if(onEdit&&e.dataTransfer.types.includes("application/x-aexus-topic")){e.preventDefault();setDrop({id:topic.id,place:placement(e)});}}}
        onDragEnd={()=>setDrop(null)} onDrop={e=>{const id=e.dataTransfer.getData("application/x-aexus-topic");setDrop(null);if(id&&onEdit){e.preventDefault();const place=placement(e);model.setSort("manualOrder");onEdit(s=>place==="into"?moveTopic(s,id,topic.id):reorderTopic(s,id,topic.id,place));}}}>
        {!!depth&&<i className="mm-tree-guides" style={{width:Math.min(depth,16)*20}}/>}
        {(topic.id!==sheet.root.id||topic.collapsed)&&(topic.children.length?<button className="mm-tree-fold" disabled={modelFiltered} aria-label={t("展开或折叠","Expand or collapse")} onClick={()=>fold(topic.id)}><ChevronRight size={13}/></button>:<span className="mm-leaf">•</span>)}
        {topic.task&&<input type="checkbox" aria-label={t("完成任务","Complete task")} checked={topic.task.progress===100} disabled={!onEdit}
          onChange={e=>{const progress=e.currentTarget.checked?100:0;onEdit?.(s=>editTask(s,topic.id,{progress}));}}/>}
        {/* Keep the draft and IME range in the input until commit. Typing should not reconcile the tree. */}
        <div className="mm-tree-text">{editing===topic.id?<input defaultValue={initialTitle} autoFocus data-workbook-editing="true" onFocus={e=>{delete e.currentTarget.dataset.pendingBlur;if(typedEntry.current)e.target.setSelectionRange(e.target.value.length,e.target.value.length);else e.target.select();}}
          onCompositionStart={e=>{e.currentTarget.dataset.composing="true";}}
          onCompositionEnd={e=>{
            const input=e.currentTarget;
            delete input.dataset.composing;
            if(input.dataset.pendingBlur){delete input.dataset.pendingBlur;finishTitle(input,topic);}
          }}
          onBlur={e=>{
            const input=e.currentTarget;
            if(input.dataset.composing)input.dataset.pendingBlur="true";
            else finishTitle(input,topic);
          }}
          onKeyDown={e=>{
            if(e.currentTarget.dataset.composing||e.nativeEvent.isComposing||e.keyCode===229){e.stopPropagation();return;}
            if(!["Escape","Enter","Tab"].includes(e.key))return;
            e.preventDefault();e.stopPropagation();
            const rapid=rapidEntry.current===topic.id,value=e.currentTarget.value;
            cancelled.current=e.key==="Escape";
            e.currentTarget.blur();
            if(cancelled.current||!onEdit)showRow(topic.id);
            else if(e.key==="Enter"&&rapid&&(!value.trim()||value===topic.title)){
              if(!value.trim())run(topic.id,"delete");else showRow(topic.id);
            }else if(e.key==="Tab"&&(e.shiftKey||topic.id!==sheet.root.id)){
              run(topic.id,e.shiftKey?"outdent":"indent");
            }else run(topic.id,"after");
          }}/>:<div className="mm-tree-line">
            <strong>{showText(topic.title)||t("未命名","Untitled")}</strong>
            {term&&!row.ancestorOnly&&<Search size={13}/>}
            {topic.notes&&<button aria-label={t("展开或收起内联笔记","Toggle inline notes")} aria-expanded={expandedNote===topic.id} onClick={()=>setExpandedNote(id=>id===topic.id?null:topic.id)}><FileText size={13}/></button>}
            {topic.labels.map((label,i)=><span key={i}>{label}</span>)}
          </div>}
          {topic.notes&&<small data-expanded={expandedNote===topic.id}>{showText(topic.notes)}</small>}</div>
        {onShowMap&&<button className="mm-tree-locate" aria-label={t("在导图中显示","Show on map")} onClick={()=>onShowMap(topic.id)}><LocateFixed size={14}/></button>}
        <button className="mm-tree-action" aria-label={t("添加子主题","Add subtopic")} onClick={()=>onAddChild(topic.id)}><Plus size={14}/></button>
        <button className="mm-tree-action" aria-label={t("主题操作","Topic actions")} onClick={e=>{const rect=e.currentTarget.getBoundingClientRect();openMenu(topic,rect.right,rect.bottom+2,true);}}><MoreHorizontal size={15}/></button>
      </div>;})}
      {projected.filter(row=>row.sheetId!==sheet.id).map(row=><button key={row.key} type="button" className="os-external" role="treeitem" aria-level={row.depth+1}
        aria-selected={markedSet.has(row.key)} data-sheet-id={row.sheetId} data-topic-id={row.topic.id} style={{paddingInlineStart:8+Math.min(row.depth,20)*19}}
        onClick={e=>pickRow(e,row)}>{showText(row.topic.title)}<small>{allSheets?.find(s=>s.id===row.sheetId)?.title}</small></button>)}
      {!projected.length&&<p className="mm-empty">{t("未找到匹配的主题","No matching topics")}</p>}
    </div><footer className="mm-foot">{term&&<span>{projected.filter(r=>!r.ancestorOnly).length} {t("项匹配","matches")}</span>}
      <span>{platform==="macos"
        ? t("↩ 同级  ⇥ 缩进  ⇧⇥ 取消缩进  ⌥↑↓ 排序  ⌘/ 折叠  拖拽移动","↩ Sibling  ⇥ Indent  ⇧⇥ Outdent  ⌥↑↓ Reorder  ⌘/ Fold  Drag to Move")
        : t("Enter 同级  Tab 缩进  Shift+Tab 取消缩进  Alt+↑↓ 排序  Ctrl+/ 折叠  拖拽移动","Enter Sibling  Tab Indent  Shift+Tab Outdent  Alt+↑↓ Reorder  Ctrl+/ Fold  Drag to Move")}</span></footer>
    {menu&&menuRow&&<div ref={menuRef} role="menu" className="mm-outline-menu" style={{left:menu.x,top:menu.y}} onMouseDown={e=>e.preventDefault()}>
      <button role="menuitem" onClick={()=>transfer("copy",localSelection,true)}>{t("复制","Copy")}</button>
      <button role="menuitem" disabled={!onEdit||!canRemove(localSelection)} onClick={()=>transfer("cut",localSelection,true)}>{t("剪切","Cut")}</button>
      <button role="menuitem" disabled={!onEdit} onClick={()=>transfer("paste",localSelection,true)}>{t("粘贴","Paste")}</button>
      <button role="menuitem" onClick={()=>begin(menuRow.topic)}>{t("重命名","Rename")}</button>
      {onEdit&&<><button role="menuitem" onClick={()=>openDetails(menuRow.topic)}>{t("编辑备注和标签","Edit notes and labels")}</button>
        {([["after","添加同级","Add sibling"],["parent","插入父主题","Insert parent"],["up","上移","Move up"],["down","下移","Move down"],["indent","缩进","Indent"],["outdent","取消缩进","Outdent"]] as const).map(([action,zh,en])=>{
          const {siblings,i}=family(sheet,menuRow);const root=menuRow.topic.id===sheet.root.id;
          const blocked=(root&&action!=="after")||((action==="indent"||action==="up")&&i<1)||(action==="down"&&i===siblings.length-1)||(action==="outdent"&&(!menuRow.parent||menuRow.parent.id===sheet.root.id));
          return <button key={action} role="menuitem" disabled={blocked} onClick={()=>run(menuRow.topic.id,action)}>{t(zh,en)}</button>;
        })}
        <button role="menuitem" disabled={!canRemove(localSelection)} onClick={()=>removeSelection(localSelection)}>{t("删除主题","Delete topic")}</button></>}
      {onShowMap&&<button role="menuitem" onClick={()=>{setMenu(null);onShowMap(menuRow.topic.id);}}>{t("在导图中显示","Show on map")}</button>}
      {onJumpSource&&<button role="menuitem" disabled={!sourcesFor(menuRow.topic).length} onClick={e=>{const r=e.currentTarget.getBoundingClientRect();setMenu(null);onJumpSource(menuRow.topic.id,r);}}>{t("查看原文","Show source")}</button>}
    </div>}
    {details&&onEdit&&<form className="mm-pop mm-outline-notes" role="dialog" aria-label={t("主题备注","Topic notes")} style={detailsPos ? {left:detailsPos.left,top:detailsPos.top,right:"auto"} : undefined} onSubmit={e=>{
      e.preventDefault();const restore=details;onEdit(s=>{const item=entries(s).find(row=>row.topic.id===details);if(item){item.topic.notes=notes;item.topic.labels=[...new Set(labels.split(/[,，、\n]/).map(x=>x.trim()).filter(Boolean))];}});setDetails(null);focused.current.get(restore)?.focus({preventScroll:true});
    }}><label>{t("备注","Notes")}<textarea autoFocus rows={6} value={notes} onChange={e=>setNotes(e.target.value)}/></label>
      <label>{t("标签","Labels")}<input value={labels} onChange={e=>setLabels(e.target.value)}/></label>
      <div><button type="button" onClick={()=>{const restore=details;setDetails(null);if(restore)focused.current.get(restore)?.focus({preventScroll:true});}}>{t("取消","Cancel")}</button><button type="submit">{t("保存","Save")}</button></div></form>}
  </div>;
}

interface TaskProps {
  sheet:Sheet; onToggleTask:(id:string,p:number)=>void; onEdit?:MutateSheet; onShowMap?:(id:string)=>void; selectedTopicId?:string|null;
}
const dayMs = 86400000;
const iso = (n:number) => new Date(n*dayMs).toISOString().slice(0,10);
function day(s?:string|null) {
  const prefix=s?.slice(0,10);
  if(!prefix||!/^\d{4}-\d{2}-\d{2}$/.test(prefix))return null;
  const n=Date.parse(prefix+"T00:00:00Z")/dayMs;
  return Number.isFinite(n)&&iso(n)===prefix?n:null;
}
type TaskEditorDraft = Omit<TaskInfo,"progress"> & {progress:number};
type TaskEditorPatch = Partial<TaskEditorDraft>;
const blankTask = ():TaskEditorDraft=>({progress:0,assignee:""});

function taskProgress(sheet:Sheet) {
  const {summaries}=topicTaskProgressState([sheet.root,...sheet.floating]);
  return new Map<string,number>([...summaries].map(([id,total])=>[id,total.count?Math.floor(total.total/total.count):0]));
}
export function editTask(sheet:Sheet,id:string,patch:TaskEditorPatch|null) {
  const rows=entries(sheet), owner=rows.find(row=>row.topic.id===id)?.topic;
  if(!owner)return;
  const request=patch?.progress===undefined?undefined:{id,progress:taskProgressPercent(Math.trunc(patch.progress))};
  owner.task=patch ? {...blankTask(),...owner.task,...patch,...(request?{progress:request.progress}:{})} : null;
  // Unedited leaf progress remains raw. Only explicit progress cascades; normal updates aggregate parents.
  const {updates}=topicTaskProgressState([sheet.root,...sheet.floating],request);
  for(const {topic} of rows){
    const updated=updates.get(topic.id);
    if(updated)topic.task=updated;
  }
}
interface DragRange {id:string;mode:"move"|"start"|"due";x:number;from:number;to:number;delta:number}

export function TaskBoardView({sheet,onToggleTask,onEdit,onShowMap,selectedTopicId}:TaskProps) {
  const t=useText(), rows=useMemo(()=>entries(sheet),[sheet]);
  const progress=useMemo(()=>taskProgress(sheet),[sheet]);
  const paths=useMemo(()=>{
    const result=new Map<string,string>();
    rows.forEach(({topic,parent})=>result.set(topic.id,[parent?result.get(parent.id):"",topic.title].filter(Boolean).join(" / ")));
    return result;
  },[rows]);
  const [query,setQuery]=useState(""),[filter,setFilter]=useState("all"),[scale,setScale]=useState(14);
  const [sort,setSort]=useState(false),[editId,setEditId]=useState(""),[taskPos,setTaskPos]=useState<{left:number;top:number}|null>(null),[includeToday,setToday]=useState(false),[dateError,setDateError]=useState("");
  const [draft,setDraft]=useState<TaskEditorDraft>(blankTask), baseline=useRef<TaskEditorDraft>(blankTask());
  const progressEdited=useRef(false);
  const [drag,setDrag]=useState<DragRange|null>(null);
  const taskPanel=useRef<HTMLDivElement>(null);
  const scroll=useRef<HTMLDivElement>(null);
  const taskFormRef=useRef<HTMLFormElement>(null);
  const tasks=rows.map(r=>r.topic).filter(n=>n.task);
  const filtered=tasks.filter(n=>{
    const p=progress.get(n.id)??0;
    return (filter==="all"||filter==="open"&&p<100||filter==="done"&&p>=100||filter==="unscheduled"&&!n.task?.start&&!n.task?.due)
      && [paths.get(n.id),n.task?.assignee,...n.labels].some(s=>s?.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  });
  if(sort)filtered.sort((a,b)=>(day(a.task?.due)??Infinity)-(day(b.task?.due)??Infinity));
  const d=new Date(),today=Date.UTC(d.getFullYear(),d.getMonth(),d.getDate())/dayMs;
  const dates=tasks.flatMap(n=>[day(n.task?.start),day(n.task?.due)]).filter((n):n is number=>n!==null);
  if(!dates.length||includeToday)dates.push(today);
  const start=dates.reduce((a,b)=>Math.min(a,b))-7,end=dates.reduce((a,b)=>Math.max(a,b))+14,days=Math.max(28,end-start+1);
  const width=Math.min(180000,Math.max(560,days*scale)),unit=width/Math.max(days,Math.ceil(560/scale));
  const stride=Math.max(1,Math.ceil(72/unit));
  const isTaskDirty=()=>Boolean(editId) && (draft.assignee!==baseline.current.assignee||draft.start!==baseline.current.start||draft.due!==baseline.current.due||(progressEdited.current&&draft.progress!==baseline.current.progress));
  const open=(node:Topic,anchor?:DOMRect)=>{
    if(editId===node.id)return;
    const applyOpen=()=>{
      const current={...blankTask(),...node.task,progress:progress.get(node.id)??0};
      baseline.current=current;progressEdited.current=false;setDateError("");setDraft({...current});
      const box=taskPanel.current?.getBoundingClientRect();
      if(box && anchor){
        const popW=Math.min(290,box.width*0.9), popH=260;
        const rawLeft=anchor.left-box.left;
        const left=Math.max(8,Math.min(rawLeft,box.width-popW-8));
        const below=anchor.bottom-box.top+4;
        const top=below+popH<=box.height-8 ? below : Math.max(40,Math.min(anchor.top-box.top-popH-4,box.height-popH-8));
        setTaskPos({left,top});
      } else setTaskPos(null);
      setEditId(node.id);
    };
    if(isTaskDirty()){
      const msg=t("当前任务有未保存的编辑，切换将会放弃修改。确定继续？","The current task has unsaved edits. Switching will discard them. Continue?");
      void confirmAction({title:t("放弃未保存的任务编辑","Discard unsaved task edit"),message:msg,kind:"warning",okLabel:t("放弃","Discard"),cancelLabel:t("取消","Cancel")}).then(ok=>{if(ok)applyOpen();});
      return;
    }
    applyOpen();
  };
  const apply=(id:string,patch:TaskEditorPatch|null)=>{
    if(onEdit)onEdit(s=>editTask(s,id,patch));
    else if(patch?.progress!=null)onToggleTask(id,taskProgressPercent(Math.trunc(patch.progress)));
  };
  const save=():boolean=>{
    const startDay=day(draft.start), dueDay=day(draft.due);
    if(startDay!==null && dueDay!==null && startDay>dueDay){
      setDateError(t("开始日期不能晚于截止日期","Start date cannot be after due date"));
      return false;
    }
    setDateError("");
    if(taskFormRef.current && !taskFormRef.current.reportValidity())return false;
    const original=rows.find(row=>row.topic.id===editId)?.topic, patch:TaskEditorPatch={};
    if(draft.assignee!==baseline.current.assignee)patch.assignee=draft.assignee;
    if(progressEdited.current&&draft.progress!==baseline.current.progress&&original){
      const {updates}=topicTaskProgressState([original],{id:original.id,progress:draft.progress});
      if(!original.task||updates.size)patch.progress=draft.progress;
    }
    if(draft.start!==baseline.current.start)patch.start=draft.start;
    if(draft.due!==baseline.current.due)patch.due=draft.due;
    if(original&&(!original.task || Object.keys(patch).length))apply(editId,patch);
    setEditId("");
    return true;
  };
  const tracked=rows.find(r=>r.topic.id===selectedTopicId)?.topic??sheet.root;
  const range=(state:DragRange,delta:number)=>{
    if(state.mode==="start")return [Math.min(state.to,state.from+delta),state.to];
    if(state.mode==="due")return [state.from,Math.max(state.from,state.to+delta)];
    return [state.from+delta,state.to+delta];
  };
  return <div ref={taskPanel} className="mm-detail mm-task-detail">
    <header className="mm-tools"><strong>{tasks.length} {t("项任务","tasks")}</strong>
      <select aria-label={t("任务筛选","Task filter")} value={filter} onChange={e=>setFilter(e.target.value)}>{[["all","全部","All"],["open","未完成","Open"],["done","已完成","Done"],["unscheduled","未排期","Unscheduled"]].map(([id,zh,en])=><option key={id} value={id}>{t(zh,en)}</option>)}</select>
      <input type="search" value={query} aria-label={t("搜索任务","Search tasks")} onChange={e=>setQuery(e.target.value)} placeholder={t("搜索任务或负责人","Find tasks or assignees")}/>
      <button onClick={()=>setSort(!sort)} aria-pressed={sort}>{t("截止日期","Due")}</button>
      <select aria-label={t("时间轴刻度","Timeline scale")} value={scale} onChange={e=>setScale(+e.target.value)}><option value={32}>{t("日","Day")}</option><option value={14}>{t("周","Week")}</option><option value={5}>{t("月","Month")}</option></select>
      <button onClick={()=>{setToday(true);requestAnimationFrame(()=>scroll.current?.querySelector(".mm-today")?.scrollIntoView({block:"nearest",inline:"center"}));}}>{t("今天","Today")}</button>
      {onEdit&&<button onClick={e=>open(tracked,e.currentTarget.getBoundingClientRect())}><Plus size={14}/>{t("追踪主题","Track topic")}</button>}
    </header>
    {tasks.length?<div className="mm-timeline" ref={scroll}><div style={{minWidth:width+232}}>
      <div className="mm-taskrow"><strong>{t("主题 / 负责人","Topic / Assignee")}</strong><div className="mm-track" style={{width}}>
        {Array.from({length:Math.ceil(days/stride)},(_,i)=><small key={i} style={{left:i*stride*unit}}>{iso(start+i*stride).slice(5)}</small>)}
        {today>=start&&today<=end&&<i className="mm-today" style={{left:(today-start)*unit}}/>}</div></div>
      {filtered.map(n=>{
        const from=day(n.task?.start)??day(n.task?.due), to=day(n.task?.due)??from, p=progress.get(n.id)??0;
        const span=drag?.id===n.id?range(drag,drag.delta):[from,to];
        const a=span[0],b=span[1];
        return <div key={n.id} className="mm-taskrow"><div className="mm-tasklabel">
          <input type="checkbox" checked={p>=100} aria-label={t("完成任务","Complete task")} onChange={()=>apply(n.id,{progress:p>=100?0:100})}/>
          <button onClick={e=>open(n,e.currentTarget.getBoundingClientRect())} title={paths.get(n.id)}>{n.title}<small>{n.task?.assignee} · {p}%</small></button></div>
          <div className="mm-track" style={{width}}>{a!==null&&b!==null?<button className="mm-interval" style={{left:(a-start)*unit,width:Math.max(8,(b-a+1)*unit)}} title={iso(a)+" — "+iso(b)}
            aria-label={n.title+" "+iso(a)+" — "+iso(b)} onDoubleClick={e=>open(n,e.currentTarget.getBoundingClientRect())} onKeyDown={e=>{if(e.key==="Enter"||e.key===" "){e.preventDefault();open(n,e.currentTarget.getBoundingClientRect());}}}
            onPointerDown={e=>{if(!onEdit||e.button!==0||from===null||to===null)return;
              const edge=(e.target as HTMLElement).closest<HTMLElement>("[data-edge]")?.dataset.edge;
              const mode=edge==="start"||edge==="due"?edge:"move";e.currentTarget.setPointerCapture(e.pointerId);
              setDrag({id:n.id,mode,from,to,x:e.clientX,delta:0});
            }} onPointerMove={e=>{if(drag?.id===n.id)setDrag({...drag,delta:Math.round((e.clientX-drag.x)/unit)});}}
            onLostPointerCapture={()=>setDrag(null)} onPointerCancel={()=>setDrag(null)} onPointerUp={e=>{
              if(!drag||drag.id!==n.id)return;
              const delta=Math.round((e.clientX-drag.x)/unit);
              if(delta) {
                const [nextStart,nextDue]=range(drag,delta), patch:TaskEditorPatch={};
                if(n.task?.start||drag.mode!=="move")patch.start=iso(nextStart);
                if(n.task?.due||drag.mode!=="move")patch.due=iso(nextDue);
                apply(n.id,patch);
              }
              setDrag(null);
            }}><i style={{width:p+"%"}}/>{onEdit&&<><span data-edge="start"/><span data-edge="due"/></>}</button>
            :<button onClick={e=>open(n,e.currentTarget.getBoundingClientRect())}>{t("未排期","Unscheduled")}</button>}</div></div>;
      })}
      {!filtered.length&&<p className="mm-empty">{t("没有符合条件的任务","No matching tasks")}</p>}</div></div>
      :<div className="mm-empty">{t("当前画布暂无任务","No tasks in this sheet")}</div>}
    {editId&&(()=>{
      const taskDirty=draft.assignee!==baseline.current.assignee||draft.start!==baseline.current.start||draft.due!==baseline.current.due||(progressEdited.current&&draft.progress!==baseline.current.progress);
      const closeTaskPop=()=>{const host=taskFormRef.current?.closest<HTMLElement>(".mm-workspace");setDateError("");setEditId("");host?.focus({preventScroll:true});};
      return <form ref={taskFormRef} noValidate role="dialog" aria-label={t("编辑任务","Edit task")} className="mm-pop mm-task-pop" data-task-dirty={taskDirty?"true":undefined} style={taskPos ? {left:taskPos.left,top:taskPos.top,right:"auto"} : undefined} onSubmit={e=>{e.preventDefault();const host=e.currentTarget.closest<HTMLElement>(".mm-workspace");if(save())host?.focus({preventScroll:true});}}
      onKeyDown={e=>{if(!e.nativeEvent.isComposing&&e.keyCode!==229&&e.key==="Escape"){e.stopPropagation();e.preventDefault();closeTaskPop();}}}>
      <strong>{rows.find(r=>r.topic.id===editId)?.topic.title}</strong>
      {onEdit&&<><label>{t("负责人","Assignee")}<input autoFocus value={draft.assignee} onChange={e=>setDraft({...draft,assignee:e.target.value})}/></label>
        {(["start","due"] as const).map(key=><label key={key}>{key==="start"?t("开始日期","Start date"):t("截止日期","Due date")}
          <input type="date" value={draft[key]?.slice(0,10)??""} min={key==="due"?draft.start?.slice(0,10):undefined} max={key==="start"?draft.due?.slice(0,10):undefined}
            onChange={e=>{setDateError("");setDraft({...draft,[key]:e.target.value||null});}}/></label>)}</>}
      {dateError&&<p role="alert" style={{margin:0,fontSize:11,color:"var(--danger-text)"}}>{dateError}</p>}
      <label>{t("进度","Progress")} {draft.progress}%<input type="range" min="0" max="100" step="5" value={draft.progress} onChange={e=>{progressEdited.current=true;setDraft({...draft,progress:taskProgressPercent(Math.trunc(Number(e.currentTarget.value)))});}}/></label>
      <div>{onShowMap&&<button type="button" onClick={()=>{
        const targetId=editId;
        if(taskDirty){ if(!save())return; } else setEditId("");
        requestAnimationFrame(()=>onShowMap(targetId));
      }}>{t("在图中显示","Show on map")}</button>}
        {onEdit&&rows.some(r=>r.topic.id===editId&&r.topic.task)&&<button type="button" onClick={()=>{apply(editId,null);closeTaskPop();}}>{t("移除任务","Remove task")}</button>}
        <button type="button" onClick={closeTaskPop}>{t("取消","Cancel")}</button><button type="submit">{t("保存","Save")}</button></div>
    </form>;})()}
  </div>;
}
