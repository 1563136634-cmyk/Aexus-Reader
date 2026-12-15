import { useEffect, useMemo, useState, type ReactNode, type MouseEvent } from "react";
import { ChevronDown, ChevronRight, HardDrive, Hash, History, MoreHorizontal, Plus, Settings, Trash2 } from "lucide-react";
import { LibraryGlyph } from "./LibraryGlyph";
import { useText } from "../../store/i18n";
import { useAexusFields, useAexusStore, type AppRoute } from "../../store/useAexusStore";
import type { CategoryFolder, LibraryCategory } from "../../types/aexus";
export type LibSection = Extract<AppRoute,{kind:"library"}>["section"];

export function libraryCategories(categories:LibraryCategory[],counts:Record<string,number>) {
  const names = new Set([...Object.keys(counts),...categories.map(category=>category.name)]);
  const parents = new Map(categories.map(category=>[category.name,category.parentName]));
  const children = new Map<string|null,string[]>();
  for(const name of [...names].sort((a,b)=>a < b ? -1 : a > b ? 1 : 0)){
    const candidate = parents.get(name);
    const parent = candidate && names.has(candidate) && candidate !== name ? candidate : null;
    const siblings = children.get(parent) ?? [];
    siblings.push(name); children.set(parent,siblings);
  }
  const tags:{name:string;depth:number}[]=[];
  const seen = new Set<string>();
  function addTag(name:string,depth:number) {
    if(seen.has(name))return;
    seen.add(name);tags.push({name,depth});
    for(const child of children.get(name) ?? []) addTag(child,depth+1);
  }
  for(const name of children.get(null) ?? []) addTag(name,0);
  for(const name of names) if(!seen.has(name)) addTag(name,0);
  return { counts, tags, children };
}
export function categoryDescendants(name:string,children:Map<string|null,string[]>) {
  const selected=new Set([name]);
  for(const parent of selected) for(const child of children.get(parent) ?? []) selected.add(child);
  return selected;
}

interface Props {
  categories:ReturnType<typeof libraryCategories>;
  section: LibSection; showTags:boolean; menuOpen:boolean; toggle: () => void; showMenu: (anchor: DOMRect, trigger?: HTMLElement | null) => void;
  nav: (section: LibSection, folder?: string | null, tag?: string) => void;
  recentScope:boolean; onSelectRecent: () => void; onOpenStudy?: (id: string) => void;
  folderActions: (anchor: DOMRect, expand: () => void, trigger?: HTMLElement | null) => void;
  newCategory:(parentName:string|null)=>void; categoryMenu:(parentName:string,anchor:DOMRect)=>void; newFolder: () => void; folderMenu: (id: string, rect: DOMRect) => void; onMove: (docId:string, folderId:string | null) => void; onTrash?: (entryId: string) => void;
  settingsOpen?: boolean; onOpenSettings?: () => void;
}
export function LibrarySidebar({ section, categories, showTags, menuOpen, toggle, showMenu, nav, recentScope, onSelectRecent, onOpenStudy, folderActions, newFolder, newCategory, categoryMenu, folderMenu, onMove, onTrash, settingsOpen, onOpenSettings }: Props) {
  const t = useText();
  const { platform, folders, activeFolderId, activeTag, studySets, documents, setRoute } = useAexusFields("platform", "folders", "activeFolderId", "activeTag", "studySets", "documents", "setRoute");
  const [fold, setFold] = useState({ recent:false, folders:false, tags:false });
  const [closed, setClosed] = useState<string[]>([]);
  useEffect(() => {
    if (!activeFolderId) return;
    const index = new Map<string, CategoryFolder>(useAexusStore.getState().folders.map(folder => [folder.id, folder]));
    let cursor = index.get(activeFolderId);
    if (!cursor) return;
    const ancestors = new Set<string>();
    const visited = new Set([activeFolderId]);
    while (cursor.parentID) {
      const parentID = cursor.parentID;
      if (visited.has(parentID)) break;
      visited.add(parentID);
      const parent = index.get(parentID);
      if (!parent) break;
      ancestors.add(parentID);
      cursor = parent;
    }
    setFold(current => current.folders ? { ...current, folders: false } : current);
    if (ancestors.size) setClosed(current => {
      const remaining = current.filter(id => !ancestors.has(id));
      return remaining.length === current.length ? current : remaining;
    });
  }, [activeFolderId]);
  const recent = useMemo(() => studySets.filter(s => !s.isTrashed).sort((a,b) => b.updatedAt - a.updatedAt).slice(0,2), [studySets]);
  const trash = useMemo(() => documents.filter(d => d.isTrashed).length + studySets.filter(s => s.isTrashed).length, [documents, studySets]);
  const folderSection = section === "studySets" ? "studySets" : "documents";
  const scoped = section === "documents" || section === "studySets" || section === "review";
  const rootActive = !activeFolderId && !activeTag && !recentScope;
  const recentSelected = recentScope && section === "studySets" && !activeFolderId && !activeTag;
  const expandFolders = () => setFold(current => current.folders ? {...current, folders:false} : current);
  const byParent = useMemo(() => {
    const groups = new Map<string|null,CategoryFolder[]>();
    for (const folder of folders) {
      const key = folder.parentID ?? null, group = groups.get(key);
      if (group) group.push(folder); else groups.set(key, [folder]);
    }
    return groups;
  }, [folders]);
  const { counts, tags, children } = categories;
  const row = (title:string, icon:ReactNode, action:()=>void, active=false, depth=0, count?:number, controlId?:string, context?:(event:MouseEvent<HTMLElement>)=>void, indent=depth ? 32+(depth-1)*14 : 20, recentID?:string) =>
    <button type="button" key={recentID ? "recent:" + recentID : controlId ?? "tag:" + title} data-recent-study={recentID} data-control-id={controlId} className={"al-nav-row" + (active ? " al-active" : "")} aria-current={active ? "page" : undefined} style={{paddingLeft:indent}} onClick={action} onContextMenu={context}><span>{icon}</span><b>{title}</b>{count !== undefined && <small>{count}</small>}</button>;
  function folderRows(parent: string | null, ancestors: Set<string>): ReactNode {
    return (byParent.get(parent) ?? []).filter(f => !ancestors.has(f.id)).map(f => {
      const hasChildren = byParent.has(f.id);
      const expanded = !closed.includes(f.id);
      return <div key={f.id} data-library-folder={f.id} onDragOver={e => { if (e.dataTransfer.types.includes("application/x-aexus-document")) e.preventDefault(); }}
        onDrop={e => { const id=e.dataTransfer.getData("application/x-aexus-document"); if(id){e.preventDefault(); e.stopPropagation(); onMove(id,f.id);} }}
        onContextMenu={e => { e.preventDefault(); e.stopPropagation(); folderMenu(f.id,new DOMRect(e.clientX,e.clientY,0,0)); }}>
        <div className="al-folder-row" style={{paddingLeft:14 + ancestors.size*14}}>{hasChildren && <button className="al-icon" aria-label={f.name} aria-expanded={expanded} onClick={() => setClosed(expanded ? [...closed,f.id] : closed.filter(id => id !== f.id))}>{expanded ? <ChevronDown/> : <ChevronRight/>}</button>}
        <button className={"al-nav-row" + (section === folderSection && !activeTag && activeFolderId === f.id ? " al-active" : "")} onClick={() => nav(folderSection,f.id)}><span><LibraryGlyph name="folder" size={15}/></span><b>{f.name}</b></button></div>
        {hasChildren && expanded && folderRows(f.id,new Set([...ancestors,f.id]))}
      </div>;
    });
  }
  function selectCategory(name:string) {
    const base:LibSection = section === "studySets" || section === "review" ? section : "documents";
    if(activeTag === name){nav(base);return;}
    if(base !== "review"){nav(base,null,name);return;}
    const descendants=categoryDescendants(name,children);
    const hasDocument=documents.some(record=>!record.isTrashed && record.tags.some(tag=>descendants.has(tag)));
    nav(hasDocument ? "documents" : "studySets",null,name);
  }
  function disclosure(key: keyof typeof fold, label:string) {
    return <button className="al-disclosure" data-control-id={{recent:"reader.sidebar.row.recent", folders:"reader.sidebar.section.folders", tags:"reader.sidebar.section.tags"}[key]} aria-expanded={!fold[key]} onClick={() => setFold({...fold,[key]:!fold[key]})}>{fold[key] ? <ChevronRight size={13}/> : <ChevronDown size={13}/>} {label}</button>;
  }
  return <aside className="al-sidebar" data-control-id="reader.library.sidebar">
    {platform === "macos" && <div className="al-safe" data-tauri-drag-region/>}
    <div className="al-nav-head" data-tauri-drag-region><button className="al-icon" data-control-id="reader.sidebar.toggle" aria-controls="library-sidebar" aria-expanded={true} aria-label={t("收起边栏","Hide sidebar")} onClick={toggle}><LibraryGlyph name="sidebar" size={19}/></button><button className="al-icon" data-control-id="reader.sidebar.libraryMenu" aria-haspopup="menu" aria-expanded={menuOpen} aria-label={t("书库菜单","Library menu")} onClick={e => showMenu(e.currentTarget.getBoundingClientRect(), e.currentTarget)}><LibraryGlyph name="menu" size={18}/></button></div>
    <nav aria-label={t("资料库","Library")}><h2>{t("学习集","Study sets")}</h2>
      <div onDragOver={e=>{if(e.dataTransfer.types.includes("application/x-aexus-document"))e.preventDefault();}} onDrop={e=>{const id=e.dataTransfer.getData("application/x-aexus-document");if(id){e.preventDefault();onMove(id,null);}}}>
        {row(t("学习集库","Study set library"),<LibraryGlyph name="study"/>,() => nav("studySets"),section === "studySets" && rootActive,0,undefined,"reader.sidebar.row.studysets")}
      </div>
      {recent.length > 0 && <><div className={"al-nav-section al-recent-head" + (recentSelected ? " al-active" : "")}>
        <button className="al-icon" aria-label={t("展开或收起最近","Toggle recent")} aria-expanded={!fold.recent} onClick={() => setFold({...fold, recent: !fold.recent})}>{fold.recent ? <ChevronRight size={13}/> : <ChevronDown size={13}/>}</button>
        <button className="al-disclosure al-recent-link" aria-current={recentSelected ? "page" : undefined} data-control-id="reader.sidebar.row.recent" onClick={onSelectRecent}>{t("最近","Recent")}</button>
      </div>{!fold.recent && recent.map(s => row(s.title,<LibraryGlyph name="study" size={15}/>,() => onOpenStudy ? onOpenStudy(s.id) : setRoute({kind:"study",studySetId:s.id}),false,1,undefined,undefined,undefined,32,s.id))}</>}
      <h2>{t("文档","Documents")}</h2>
      <div onDragOver={e=>{if(e.dataTransfer.types.includes("application/x-aexus-document"))e.preventDefault();}} onDrop={e=>{const id=e.dataTransfer.getData("application/x-aexus-document");if(id){e.preventDefault();onMove(id,null);}}}>
        {row(t("分类","Categories"),<LibraryGlyph name="document"/>,() => nav("documents"),section === "documents" && rootActive,0,undefined,"reader.sidebar.row.documents")}
      </div>
      <div className="al-nav-section al-folder-head">{disclosure("folders",t("文件夹","Folders"))}
        <button className="al-icon" data-control-id="reader.sidebar.folder.createButton" aria-label={t("新建文件夹","New folder")} onClick={()=>{expandFolders();newFolder();}}><Plus size={14}/></button>
        <button className="al-icon" aria-label={t("文件夹操作","Folder actions")} aria-haspopup="menu" onClick={e=>folderActions(e.currentTarget.getBoundingClientRect(), expandFolders, e.currentTarget)}><MoreHorizontal size={14}/></button>
      </div>
      {!fold.folders && (byParent.has(null) ? folderRows(null,new Set()) :
        <button type="button" className="al-nav-row al-empty-folder" style={{paddingLeft:32}} onClick={newFolder}>
          <span><LibraryGlyph name="folderPlus" size={15}/></span><b>{t("新建文件夹","New folder")}</b>
        </button>)}
      <h2 className="al-review-label">{t("复习","Review")}</h2>{row(t("复习卡片组","Review decks"),<LibraryGlyph name="review"/>,() => nav("review"),section === "review" && rootActive,0,undefined,"reader.sidebar.row.review")}
      <hr/>{row(t("版本库","Version history"),<History/>,() => nav("versions"),section === "versions",0,undefined,"library.sidebar.versions")}{row(t("备份与恢复","Backup and restore"),<HardDrive/>,() => nav("backup"),section === "backup",0,undefined,"library.sidebar.backups")}
      {showTags && <><div className="al-nav-section al-tag-head">{disclosure("tags",t("标签","Tags"))}<button className="al-icon" data-control-id="library.category.createButton" aria-label={t("新建分类","New category")} onClick={()=>{setFold({...fold,tags:false});newCategory(null);}}><Plus size={12}/></button>{activeTag && <button className="al-clear-category" onClick={()=>selectCategory(activeTag)}>{t("清除","Clear")}</button>}</div>
      {!fold.tags && !tags.length && <div className="al-no-categories"><Hash size={15}/>{t("暂无标签","No tags")}</div>}
      {!fold.tags && tags.map(({name,depth}) => row(name,<Hash size={14.5}/>,() => selectCategory(name),scoped && activeTag === name,depth,counts[name] ?? 0,undefined,event=>{
        event.preventDefault();categoryMenu(name,new DOMRect(event.clientX,event.clientY,0,0));
      },20+Math.min(depth,12)*12))}</>}
    </nav>
    <div className="al-sidebar-footer"
      onDragOver={e=>{if(e.dataTransfer.types.includes("application/x-aexus-document"))e.preventDefault();}}
      onDrop={e=>{const id=e.dataTransfer.getData("application/x-aexus-document");if(id && onTrash){e.preventDefault();onTrash(id);}}}>
      {(trash > 0 || section === "trash") && row(t("回收站","Trash"),<Trash2/>,() => nav("trash"),section === "trash",0,trash,"reader.sidebar.row.trash")}
      {onOpenSettings && <button type="button" data-control-id="reader.sidebar.settings" className={"al-nav-row al-sidebar-settings-btn" + (settingsOpen ? " al-active" : "")} aria-haspopup="dialog" aria-expanded={!!settingsOpen} style={{paddingLeft:20}} onClick={onOpenSettings}><span><Settings size={16}/></span><b>{t("设置","Settings")}</b></button>}
    </div>
  </aside>;
}
