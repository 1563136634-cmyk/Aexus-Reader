import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, Eye, Grid2x2, Layers, Maximize, PanelRight, Search, Star, X } from "lucide-react";
import { api } from "../../api/tauri";
import { useText } from "../../store/i18n";
import { useAexusStore } from "../../store/useAexusStore";
import { hasPrimaryModifier } from "../common/ShortcutCatalog";
import type { MindMapTemplateInfo, Workbook } from "../../types/aexus";
import { entries, newSheet } from "./workbookEditing";
import "./MapTemplateGallery.css";

interface Props {
  variant:"welcome"|"gallery";
  documentHome?:boolean;
  onClose():void;
  onChoose(book:Workbook):Promise<void>;
}
const categories:Record<string,string> = {Structures:"结构","Structure Starters":"结构入门",Starters:"入门模板",
  Ideation:"头脑风暴",Product:"产品设计",Strategy:"战略规划",Projects:"项目管理",Learning:"学习笔记",
  Personal:"个人成长",Operations:"运营管理",Teams:"团队协作"};
const message = (error:unknown) => error instanceof Error ? error.message : String(error);
const fold = (s:string) => s.normalize("NFKD").replace(/\p{M}+/gu,"").toLocaleLowerCase();
const keyFor = (group:string) => "aexus.mind.templates." + group;
function stored(group:string):string[] {
  try {
    const ids:unknown = JSON.parse(localStorage.getItem(keyFor(group)) || "[]");
    return Array.isArray(ids) ? ids.filter((id):id is string => typeof id === "string") : [];
  } catch { return []; }
}
function persist(group:string,ids:string[]) {
  try { localStorage.setItem(keyFor(group),JSON.stringify(ids)); } catch { /* Preferences can be read-only in an isolated host. */ }
}

type PreviewFactory = (id:string,index:number,dark:boolean) => Promise<string>;
function Thumbnail({id,index,render,dark,onFailure,eager=false}:{id:string;index:number;render:PreviewFactory;dark:boolean;onFailure(reason:string):void;eager?:boolean}) {
  const t = useText();
  const host = useRef<HTMLDivElement>(null);
  const [active,setActive] = useState(eager), [src,setSrc] = useState(""), [error,setError] = useState("");
  const [ready,setReady] = useState(false);
  useLayoutEffect(() => {
    const el = host.current;
    if (!el || active) return;
    const window = el.closest(".mtg-scroll");
    const picture = el.getBoundingClientRect(), viewport = window?.getBoundingClientRect();
    if (!viewport || (picture.top < viewport.bottom && picture.bottom > viewport.top)) { setActive(true); return; }
    const observer = new IntersectionObserver(records => {
      if (records.some(entry => entry.isIntersecting)) { setActive(true); observer.disconnect(); }
    },{root:window,rootMargin:"80px"});
    observer.observe(el);
    return () => observer.disconnect();
  },[active]);
  useEffect(() => {
    const el = host.current;
    if (!active || !el) return;
    let live = true;
    setReady(false); setSrc(""); setError("");
    render(id,index,dark).then(value => { if (live) setSrc(value); }).catch(e => {if (live) {const text=message(e);setError(text);onFailure(text);}});
    return () => {live = false;};
  },[active,id,index,dark,render,onFailure]);
  return <div ref={host} className="mtg-thumbnail" data-template-preview={error ? "error" : ready ? "ready" : "loading"}>
    {src && <img src={src} alt="" onLoad={()=>setReady(true)} onError={()=>{const text=t("无法显示模板图","Could not display template");setError(text);onFailure(text);}}/>}
    {error ? <small role="alert">{error}</small> : active && !ready && <small>{t("正在绘制…","Drawing…")}</small>}
  </div>;
}

export function MapTemplateGallery({variant,documentHome=false,onClose,onChoose}:Props) {
  const t = useText(), host = useRef<HTMLElement>(null), search = useRef<HTMLInputElement>(null);
  const skeletons = useAexusStore(s => s.skeletons);
  const [catalog,setCatalog] = useState<MindMapTemplateInfo[]>([]), [loadError,setLoadError] = useState("");
  const [loading,setLoading] = useState(true), [reload,setReload] = useState(0);
  const [dark,setDark] = useState(false);
  const [section,setSection] = useState("all"),[query,setQuery] = useState(""),[structure,setStructure] = useState("");
  const [selection,setSelection] = useState(""),[details,setDetails] = useState(false),[preview,setPreview] = useState(false);
  const [large,setLarge] = useState(false),[index,setIndex] = useState(0),[selectedBook,setSelectedBook] = useState<Workbook|null>(null);
  const [favorites,setFavorites] = useState(()=>stored("favorites")), [recent,setRecent] = useState(()=>stored("recent"));
  const [pending,setPending] = useState(false),[actionError,setActionError] = useState("");
  const busy = useRef(false), mounted = useRef(false), grid = useRef<HTMLDivElement>(null);
  const models = useRef(new Map<string,Promise<Workbook>>()), pictures = useRef(new Map<string,Promise<string>>());
  const getBook = useCallback((id:string) => {
    const cache = models.current;
    if (!cache.has(id)) cache.set(id,api.makeMindmapTemplate(id).then(book => {
      if (!book?.sheets.length) throw new Error("Template has no workbook sheets");
      return book;
    }).catch(error => {cache.delete(id);throw error;}));
    return cache.get(id)!;
  },[]);
  const render = useCallback<PreviewFactory>((id,sheetIndex,dark) => {
    const key = JSON.stringify([id,sheetIndex,dark]), cache = pictures.current;
    if (!cache.has(key)) cache.set(key,getBook(id).then(async book => {
      const sheet = book.sheets[sheetIndex];
      if (!sheet) throw new Error("Template sheet is unavailable");
      const svg = await api.encodeMindmapFile(book,sheet.id,"svg",dark);
      return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
    }).catch(error=>{cache.delete(key);throw error;}));
    return cache.get(key)!;
  },[getBook]);
  useLayoutEffect(() => {
    mounted.current = true;
    const previous = document.activeElement;
    const element = host.current;
    element?.focus();
    const measure = () => {if(element)setDark(getComputedStyle(element).getPropertyValue("--is-dark").trim()==="1");};
    const observer = new MutationObserver(measure);
    for(let ancestor=element; ancestor; ancestor=ancestor.parentElement) observer.observe(ancestor,{attributes:true,attributeFilter:["data-theme","class","style"]});
    measure();
    return () => { observer.disconnect(); mounted.current = false; if (previous instanceof HTMLElement && previous.isConnected) previous.focus(); };
  },[]);
  useEffect(() => {
    let live = true;
    setLoading(true); setLoadError("");
    api.listMindmapTemplates().then(rows => {
      if (!Array.isArray(rows) || !rows.length) throw new Error(t("模板目录为空","The template catalog is empty"));
      if (live) setCatalog(rows);
    }).catch(error=>{if (live) setLoadError(message(error));}).finally(()=>{if(live)setLoading(false);});
    return () => {live=false;};
  },[reload,t]);
  const categoryName = (name:string) => t(categories[name] ?? name,name);
  const structureName = (key:string) => skeletons.find(s=>s.key === key)?.title || key;
  const categoryKeys = useMemo(() => {
    const found = [...new Set(catalog.map(item=>item.category))];
    return [...Object.keys(categories).filter(cat=>found.includes(cat)),...found.filter(cat=>!(cat in categories)).sort()];
  },[catalog]);
  const structureKeys = useMemo(()=>[...new Set(catalog.map(item=>item.skeleton))].sort(),[catalog]);
  const items = useMemo(() => {
    const terms = fold(query).trim().split(/\s+/).filter(Boolean);
    const result = catalog.filter(item => {
      if (section === "favorites" && !favorites.includes(item.id)) return false;
      if (section === "recent" && !recent.includes(item.id)) return false;
      if (section.startsWith("category:") && section.slice(9) !== item.category) return false;
      if (structure && item.skeleton !== structure) return false;
      const haystack = fold([item.name,item.id,item.category,categories[item.category],item.subtitle,item.skeleton,
        skeletons.find(s=>s.key===item.skeleton)?.title,item.theme,item.searchIndex].filter(Boolean).join(" "));
      return terms.every(term=>haystack.includes(term));
    });
    return section === "recent" ? result.sort((a,b)=>recent.indexOf(a.id)-recent.indexOf(b.id))
      : result.sort((a,b)=>Number(b.category==="Structures")-Number(a.category==="Structures"));
  },[catalog,query,section,structure,favorites,recent,skeletons]);
  const selected = items.find(item=>item.id===selection) ?? items[0];
  useEffect(() => {
    let live = true;
    setSelectedBook(null);setIndex(0);setActionError("");
    if (selected) getBook(selected.id).then(book=>{if(live)setSelectedBook(book);})
      .catch(error=>{if(live)setActionError(message(error));});
    return ()=>{live=false;};
  },[selected?.id,getBook,reload]);

  function changeSection(next:string) {setSection(next);setStructure("");setQuery("");setSelection("");}
  function toggleFavorite() {
    if (!selected) return;
    const next = favorites.includes(selected.id) ? favorites.filter(id=>id!==selected.id) : [...favorites,selected.id];
    setFavorites(next); persist("favorites",next);
  }
  async function create(id?:string) {
    if (busy.current) return;
    busy.current=true;setPending(true);setActionError("");
    try {
      const sheetTitle = t("中心主题","Central topic");
      const fresh:Workbook = id ? await api.makeMindmapTemplate(id) : {sheets:[newSheet(sheetTitle)],metadata:{},manifest:{}};
      if (!mounted.current) return;
      if (!fresh?.sheets.length) throw new Error(t("模板工作簿为空","Template workbook is empty"));
      await onChoose(fresh);
      if (id) {
        const next = [id,...recent.filter(x=>x!==id)].slice(0,24);
        persist("recent",next); if(mounted.current)setRecent(next);
      }
    } catch (error) {if(mounted.current)setActionError(message(error));}
    finally {busy.current=false;if(mounted.current)setPending(false);}
  }
  function choose(item:MindMapTemplateInfo) {setSelection(item.id);setIndex(0);}
  function close() {
    if (busy.current) return;
    if (preview) setPreview(false); else onClose();
  }
  useEffect(() => {
    const onWindowKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing || e.defaultPrevented) return;
      e.preventDefault();
      e.stopPropagation();
      if (busy.current) return;
      if (preview) setPreview(false); else onClose();
    };
    window.addEventListener("keydown", onWindowKeyDown);
    return () => window.removeEventListener("keydown", onWindowKeyDown);
  }, [preview, onClose]);
  const heading = section === "favorites" ? t("收藏","Favorites") : section==="recent" ? t("最近使用","Recently used")
    : section === "category:Structures" ? categoryName("Structures") : t("模板","Templates");
  const sectionTitle = section.startsWith("category:") ? categoryName(section.slice(9)) : section==="all" ? t("全部模板","All templates") : heading;
  const sheet = selectedBook?.sheets[index], chosenID = selected?.id;
  const sidebar = (id:string,label:string,count:number) => <button key={id} type="button" aria-current={id===section?"page":undefined}
    onClick={()=>changeSection(id)}><span>{label}</span><small>{count}</small></button>;
  return <section ref={host} role="dialog" aria-modal="true" aria-label={t("模板库","Template library")} tabIndex={-1}
    className="mtg-gallery" data-map-detail={variant} data-gallery-state={loading?"loading":loadError?"error":"ready"}
    onKeyDown={e=>{
      if (e.nativeEvent.isComposing) return;
      e.stopPropagation();
      if (e.key === "Tab") {
        const scope = preview ? host.current?.querySelector(".mtg-preview") : host.current;
        const controls = [...(scope?.querySelectorAll<HTMLElement>("button:not(:disabled),input:not(:disabled),select:not(:disabled)") ?? [])]
          .filter(control=>control.getClientRects().length>0);
        const first = controls[0], last = controls[controls.length-1];
        if (first && last && ((e.shiftKey && (document.activeElement===first || document.activeElement===host.current)) ||
          (!e.shiftKey && document.activeElement===last))) {
          e.preventDefault(); (e.shiftKey ? last : first).focus();
        }
      }
      if(e.key==="Escape"){e.preventDefault();close();}
      if(hasPrimaryModifier(e, useAexusStore.getState().platform)&&e.key.toLowerCase()==="f"){e.preventDefault();search.current?.focus();search.current?.select();}
    }}>
    <div className="mtg-main">
      <nav aria-label={t("模板分类","Template categories")} data-scene-element="gallery.sidebar">
        {sidebar("all",t("模板","Templates"),catalog.length)}
        {categoryKeys.includes("Structures")&&sidebar("category:Structures",categoryName("Structures"),catalog.filter(x=>x.category==="Structures").length)}
        {sidebar("favorites",t("收藏","Favorites"),catalog.filter(x=>favorites.includes(x.id)).length)}
        {recent.length>0&&sidebar("recent",t("最近使用","Recently used"),catalog.filter(x=>recent.includes(x.id)).length)}
        <hr/>{categoryKeys.filter(key=>key!=="Structures").map(key=>sidebar("category:"+key,categoryName(key),catalog.filter(x=>x.category===key).length))}
      </nav>
      <main>
        <header data-scene-element="gallery.header"><h1>{heading}</h1><div className="mtg-search" data-scene-element="gallery.search"><Search size={15}/>
          <input ref={search} type="search" aria-label={t("搜索模板","Search templates")} placeholder={t("搜索模板","Search templates")} value={query} onChange={e=>setQuery(e.target.value)}/>
        </div><button type="button" disabled={pending} title={t("关闭模板库","Close template library")} aria-label={t("关闭模板库","Close template library")} onClick={close}><X size={17}/></button></header>
        <div className="mtg-filters" data-scene-element="gallery.filters"><div><h2>{sectionTitle}</h2>
          {!loading&&!loadError&&<small>{items.length} {t("个模板",items.length===1?"template":"templates")}</small>}</div>
          <select aria-label={t("筛选结构","Filter structure")} data-scene-element="gallery.structure-filter" value={structure} onChange={e=>setStructure(e.target.value)}>
            <option value="">{t("全部结构","All structures")}</option>{structureKeys.map(k=><option key={k} value={k}>{structureName(k)}</option>)}</select>
          <button data-scene-element="gallery.card-size" aria-label={t("卡片大小","Card size")} aria-pressed={large} onClick={()=>setLarge(!large)}><Grid2x2 size={16}/></button>
          <button data-scene-element="gallery.details-toggle" aria-label={t("模板详情","Template details")} disabled={!selected} aria-pressed={details} onClick={()=>setDetails(!details)}><PanelRight size={16}/></button></div>
        <div ref={grid} className="mtg-scroll" data-scene-element="gallery.grid">
          {loading?<p role="status">{t("正在读取模板库…","Loading templates…")}</p>:loadError?<div role="alert">{loadError} <button onClick={()=>setReload(n=>n+1)}>{t("重试","Retry")}</button></div>:
          !items.length?<p data-scene-element="gallery.empty">{t("没有匹配的模板","No matching templates")}</p>:
          <div className={"mtg-grid"+(large?" mtg-large":"")}>{items.map(item=>
            <div key={item.id+"-"+reload} className={documentHome?"mtg-tile mtg-home-tile":"mtg-tile"}>
            <button type="button" data-template-id={item.id} disabled={pending} aria-label={item.name} data-scene-element={"gallery.card."+item.id}
              className="mtg-card" aria-pressed={chosenID===item.id} onClick={e=>{choose(item);if(documentHome && e.detail<=1)void create(item.id);}} onDoubleClick={documentHome?undefined:()=>void create(item.id)}
              onKeyDown={e=>{
                if(e.key==="Enter"){e.preventDefault();void create(item.id);return;}
                if(e.key===" " && !documentHome){e.preventDefault();choose(item);setPreview(true);return;}
                const direction = ["ArrowLeft","ArrowRight","ArrowUp","ArrowDown"].indexOf(e.key);
                if(direction<0)return;
                const cards=Array.from(grid.current?.querySelectorAll<HTMLButtonElement>(".mtg-card") ?? []);
                const firstTop=cards[0]?.getBoundingClientRect().top, columns=Math.max(1,cards.filter(c=>c.getBoundingClientRect().top===firstTop).length);
                const target=cards[cards.indexOf(e.currentTarget)+[-1,1,-columns,columns][direction]];
                if(target){e.preventDefault();target.focus();setSelection(target.dataset.templateId ?? "");}
              }}>
              <Thumbnail id={item.id} index={0} render={render} dark={dark} onFailure={setActionError}/><strong>{item.name}</strong><small>{categoryName(item.category)} · {structureName(item.skeleton)}</small>
            </button>
            {documentHome&&<button type="button" className="mtg-card-eye" disabled={pending} data-scene-element={"gallery.card.preview."+item.id}
              title={t("预览","Preview")+" "+item.name} aria-label={t("预览","Preview")+" "+item.name}
              onClick={()=>{choose(item);setPreview(true);}}><Eye size={15}/></button>}
            </div>)}</div>}
        </div>
      </main>
      {details&&selected&&<aside data-scene-element="gallery.details"><h2>{selected.name}</h2><p>{selected.subtitle}</p><dl><dt>{t("分类","Category")}</dt><dd>{categoryName(selected.category)}</dd>
        <dt>{t("结构","Structure")}</dt><dd>{structureName(selected.skeleton)}</dd><dt>{t("主题样式","Theme")}</dt><dd>{selected.theme}</dd></dl>
        {selectedBook&&<><h3>{t("工作表","Sheets")}</h3>{selectedBook.sheets.map((s,i)=><button key={s.id} aria-pressed={i===index} onClick={()=>setIndex(i)}><Layers size={14}/>{s.title}</button>)}
          {sheet&&<><h3>{sheet.root.title}</h3><small>{entries(sheet).length} {t("个主题","topics")}</small><ul>{sheet.root.children.map(c=><li key={c.id}>{c.title}</li>)}</ul></>}</>}</aside>}
    </div>
    {actionError&&<div className="mtg-error" role="alert">{actionError} <button onClick={()=>{pictures.current.clear();models.current.clear();setReload(n=>n+1);}}>{t("重试","Retry")}</button></div>}
    <footer data-scene-element="gallery.footer"><div><strong>{selected?.name || t("选择一个模板","Select a template")}</strong>
      {selected&&<small>{selected.topicCount} {t("个主题","topics")} · {selected.sheetCount} {t("张画布",selected.sheetCount===1?"sheet":"sheets")}</small>}</div>
      <button disabled={!selectedBook} onClick={()=>setPreview(true)} data-scene-element="gallery.preview"><Maximize size={14}/>{t("预览","Preview")}</button>
      <button disabled={!selected} aria-label={t("收藏模板","Favorite template")} aria-pressed={!!chosenID&&favorites.includes(chosenID)} onClick={toggleFavorite} data-scene-element="gallery.favorite"><Star size={15}/></button>
      <i/><button disabled={pending} onClick={()=>void create()} data-scene-element="gallery.footer.blank">{t("空白脑图","Blank map")}</button>
      <button className="mtg-create" disabled={!selected||pending} onClick={()=>void create(chosenID)} data-scene-element="gallery.create">{pending?t("创建中…","Creating…"):t("创建思维导图","Create mind map")}<ChevronRight size={14}/></button></footer>
    {preview&&selected&&<div className="mtg-preview" role="dialog" aria-label={t("模板预览","Template preview")} data-scene-element="gallery.overlay">
      <header><strong>{selected.name}</strong>{selectedBook&&<select aria-label={t("预览工作表","Preview sheet")} value={index} onChange={e=>setIndex(+e.target.value)}>
        {selectedBook.sheets.map((s,i)=><option key={s.id} value={i}>{s.title}</option>)}</select>}<button aria-label={t("关闭预览","Close preview")} onClick={()=>setPreview(false)}><X size={16}/></button></header>
      <Thumbnail key={chosenID+":"+index} id={selected.id} index={index} render={render} dark={dark} onFailure={setActionError} eager/></div>}
  </section>;
}
