import { useEffect, useMemo, useRef, useState } from "react";
import { useAexusStore } from "../../store/useAexusStore";
import { ChevronLeft, ChevronRight, List, NotebookPen, X } from "lucide-react";
import { entries } from "./workbookEditing";
import type { Sheet, Topic } from "../../types/aexus";
import { useText } from "../../store/i18n";
import "./PresentationView.css";

interface Props { sheet: Sheet; initialId?: string | null; initialNotes?: boolean; onExit: () => void }
export function PresentationView({sheet,initialId,initialNotes = false,onExit}:Props) {
  const t = useText();
  const slides = useMemo(()=>entries(sheet).map((row,i)=>({...row,number:i+1})),[sheet]);
  const dialog = useRef<HTMLDialogElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const [current,setCurrent] = useState(initialId || sheet.root.id);
  const [overview,setOverview] = useState(false);
  const [notes,setNotes] = useState(initialNotes);
  useEffect(() => { setNotes(initialNotes); },[initialNotes]);
  const [query,setQuery] = useState("");
  const [palette,setPalette] = useState("dark");
  const [blackout,setBlackout] = useState(false);
  const index = Math.max(0,slides.findIndex(row=>row.topic.id === current));
  const { topic, parent } = slides[index];
  const name = (item:Topic) => item.title || t("未命名主题","Untitled topic");
  const focusSlides = () => dialog.current?.focus();
  const move = (delta:number) => {
    setCurrent(slides[Math.max(0,Math.min(slides.length-1,index+delta))].topic.id);
  };
  const choose = (id:string) => { setCurrent(id); setOverview(false); focusSlides(); };
  const dismiss = () => {
    if (blackout) setBlackout(false);
    else if (overview) {setOverview(false); focusSlides();}
    else onExit();
  };
  useEffect(()=>{
    const modal = dialog.current;
    const previous = document.activeElement;
    if (!modal) return;
    if (!modal.open) modal.showModal();
    modal.focus();
    return ()=>{
      if (modal.open) modal.close();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  },[]);
  useEffect(()=>{ if(overview) searchInput.current?.focus(); },[overview]);
  const tokens = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const filtered = slides.filter(({topic})=>{
    const source = [topic.title,topic.notes,...topic.labels].join(" ").toLocaleLowerCase();
    return tokens.every(word=>source.includes(word));
  });
  const platform = useAexusStore(s => s.platform);
  return <dialog ref={dialog} role="dialog" aria-modal="true" tabIndex={-1} className="mp-stage" data-platform={platform} data-palette={palette} aria-label={t("脑图演讲","Map presentation")}
    onCancel={e=>{e.preventDefault();dismiss();}}
    onKeyDown={e=>{
      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
      e.stopPropagation();
      if (e.key === "Escape") { e.preventDefault(); dismiss(); return; }
      if (e.metaKey || e.ctrlKey || e.altKey || (e.target instanceof HTMLElement && e.target.closest("input,select,textarea,[contenteditable=true]"))) return;
      if (e.key.toLowerCase() === "b") {e.preventDefault();setBlackout(v=>!v);return;}
      if (blackout || overview) return;
      if (e.key === "ArrowRight" || e.key === "PageDown" || (e.key === " " && !(e.target instanceof HTMLButtonElement))) {e.preventDefault();move(1);}
      else if (e.key === "ArrowLeft" || e.key === "PageUp") {e.preventDefault();move(-1);}
      else if (e.key === "Home" || e.key === "End") {e.preventDefault();setCurrent(slides[e.key === "Home" ? 0 : slides.length-1].topic.id);}
      else if (e.key.toLowerCase() === "n") {e.preventDefault();setNotes(v=>!v);}
      else if (e.key.toLowerCase() === "g") {e.preventDefault();setOverview(true);}
    }}>
    <header className="mp-head"><strong>{sheet.title || name(sheet.root)}</strong>
      <button aria-label={t("结束演讲","End presentation")} title={t("结束演讲 (Esc)","End presentation (Esc)")} onClick={onExit}><X size={18}/></button>
    </header>
    <div className="mp-body">
      {overview && <nav className="mp-overview" aria-label={t("演讲概览","Slide overview")}>
        <h2>{t("演讲概览","Slide overview")}</h2>
        <input ref={searchInput} type="search" value={query} aria-label={t("搜索主题","Search topics")} placeholder={t("搜索主题…","Search topics…")} onChange={e=>setQuery(e.currentTarget.value)}/>
        <ol>{filtered.map(row=><li key={row.topic.id}><button aria-current={row.topic.id === topic.id ? "step" : undefined} onClick={()=>choose(row.topic.id)}>
          <span>{String(row.number).padStart(2,"0")}</span>{name(row.topic)}
        </button></li>)}</ol>
        {!filtered.length && <p>{t("没有匹配的主题","No matching topics")}</p>}
      </nav>}
      <main className="mp-slide-area"><article className="mp-slide" key={topic.id}>
        <small>{parent?.title || sheet.title}</small><h1>{name(topic)}</h1>
        {topic.labels.length > 0 && <div className="mp-labels">{topic.labels.map((label,i)=><span key={i}>{label}</span>)}</div>}
        {topic.equation && <pre>{topic.equation}</pre>}
        {topic.callout && <blockquote>{topic.callout}</blockquote>}
        {topic.children.length > 0 && <ul>{topic.children.map(child=><li key={child.id}><button onClick={()=>choose(child.id)}>{name(child)}</button></li>)}</ul>}
        <span className="mp-page">{index+1} / {slides.length}</span>
      </article></main>
      {notes && <aside className="mp-notes"><h2>{t("演讲者笔记","Presenter notes")}</h2><p>{topic.notes || t("此主题没有笔记","No notes for this topic")}</p>
        {slides[index+1] && <div><small>{t("下一页","Up next")}</small><strong>{name(slides[index+1].topic)}</strong></div>}</aside>}
    </div>
    <footer className="mp-controls"><div>
      <button aria-label={t("上一页","Previous slide")} title={t("上一页","Previous slide")} disabled={index===0} onClick={()=>move(-1)}><ChevronLeft size={17}/></button>
      <output aria-live="polite">{index+1} / {slides.length}</output>
      <button aria-label={t("下一页","Next slide")} title={t("下一页","Next slide")} disabled={index===slides.length-1} onClick={()=>move(1)}><ChevronRight size={17}/></button>
    </div><div>
      <button aria-pressed={overview} onClick={()=>setOverview(v=>!v)}><List size={15}/>{t("概览","Overview")}</button>
      <button aria-pressed={notes} onClick={()=>setNotes(v=>!v)}><NotebookPen size={15}/>{t("笔记","Notes")}</button>
      <select aria-label={t("演讲主题","Presentation theme")} value={palette} onChange={e=>setPalette(e.currentTarget.value)}>
        <option value="dark">{t("深邃影院","Dark Studio")}</option><option value="light">{t("简洁浅色","Clean Light")}</option>
        <option value="editorial">{t("极简编辑","Minimal Editorial")}</option><option value="midnight">{t("午夜星蓝","Midnight Accent")}</option>
      </select></div></footer>
    {blackout && <button className="mp-blackout" aria-label={t("恢复演讲","Resume presentation")} onClick={()=>setBlackout(false)}/>}
  </dialog>;
}
