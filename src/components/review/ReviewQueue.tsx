import { memo, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Check, Search, X } from "lucide-react";
import { HIGHLIGHT_PALETTE, type Flashcard } from "../../types/aexus";
import type { Translate } from "./ReviewContent";
import type { ReviewOptions } from "./ReviewQueueState";
import { reviewSourcePage } from "./reviewSourceNavigation";
import { ReviewToolbarGlyph } from "./ReviewToolbarGlyph";

type QueueProps = {
  cards: Flashcard[];
  current?: Flashcard;
  busy: boolean;
  select: (id: string) => void;
  t: Translate;
};

export function reviewStateNames(t: Translate) {
  return [t("新卡片","New"),t("学习中","Learning"),t("复习中","Review"),t("重学中","Relearning")];
}

export function ReviewRows({cards, current, rowHeight, className, center=false, empty, children}: {
  cards: Flashcard[]; current?:Flashcard; rowHeight:number; className:string;
  center?:boolean; empty: ReactNode; children:(card:Flashcard)=>ReactNode;
}) {
  const list = useRef<HTMLDivElement>(null);
  const [range, setRange] = useState({ start: 0, end: 0 });
  const index = useMemo(() => current ? cards.indexOf(current) : -1, [cards, current]);
  useLayoutEffect(() => {
    const port = list.current!;
    const measure = () => {
      const start = Math.max(0, Math.floor(port.scrollTop / rowHeight) - 5);
      const end = Math.ceil((port.scrollTop + port.clientHeight) / rowHeight) + 5;
      setRange(old => old.start === start && old.end === end ? old : { start, end });
    };
    const observer = new ResizeObserver(measure);
    observer.observe(port);
    port.addEventListener("scroll", measure);
    measure();
    return () => { observer.disconnect(); port.removeEventListener("scroll", measure); };
  }, [rowHeight]);
  useLayoutEffect(() => {
    const port = list.current!;
    if (index < 0) return;
    const y = index * rowHeight;
    if (!center && y >= port.scrollTop && y + rowHeight <= port.scrollTop + port.clientHeight) return;
    port.scrollTo({top:y+(rowHeight-port.clientHeight)/2,
      behavior:!center || matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth"});
  }, [index, current?.id, rowHeight, center]);
  const first = Math.min(range.start, Math.max(0,cards.length-(range.end-range.start)));
  const indices = new Set<number>();
  for (let i=first; i<Math.min(range.end,cards.length); i++) indices.add(i);
  // The active card retains keyboard focus when it scrolls off screen.
  if (index >= 0) indices.add(index);
  return <div className={className} ref={list}>{!cards.length ? empty :
    <div style={{position:"relative",height:cards.length*rowHeight}}>
      {[...indices].sort((a,b)=>a-b).map(i=><div key={cards[i].id} style={{position:"absolute",insetInline:0,top:i*rowHeight,height:rowHeight}}>
        {children(cards[i])}
      </div>)}
    </div>}
  </div>;
}

const QueueRows = memo(function QueueRows({ cards, current, select, busy, t }: QueueProps) {
  const states = reviewStateNames(t);
  return <ReviewRows cards={cards} current={current} rowHeight={44} center className="rv-queue-list"
    empty={<div className="rv-empty"><Check size={18}/>{t("当前队列为空","Empty queue")}</div>}>
    {c =>
        <button key={c.id} type="button" className="rv-queue-item" disabled={busy} aria-pressed={c===current}
          onClick={() => select(c.id)}>
          <i style={{background:(HIGHLIGHT_PALETTE[c.colorIndex] ?? HIGHLIGHT_PALETTE[0]).cardHeader}}/>
          <span className="rv-queue-body">
            <span className="rv-queue-title">{c.frontTitle || c.frontPrompt}</span>
            <span className="rv-queue-meta">
              {c.pageIndex != null && "p." + (reviewSourcePage(c.pageIndex,0)+1)}
              <span data-state={c.state}>{states[c.state]}</span>
            </span>
          </span>
        </button>}
  </ReviewRows>;
});

export function ReviewQueue({scope, opt, patch, mode, setMode, ...rows}: QueueProps & {
  scope: Flashcard[]; opt: ReviewOptions; patch: (values: Partial<ReviewOptions>) => void;
  mode: string; setMode: (value:string) => void;
}) {
  const { t, cards } = rows;
  const tags = useMemo(() => [...new Set(scope.flatMap(c => c.tags))].sort(), [scope]);
  const starred = useMemo(() => scope.reduce((n,c) => n + Number(c.isStarred), 0), [scope]);
  const clear = !mode && !opt.starredOnly && !opt.tag && !opt.search && opt.colorIndex < 0;
  return <aside className="rv-queue">
    <header><ReviewToolbarGlyph kind="queue"/><strong>{t("复习队列","Review queue")}</strong>
      <span>{cards.length} {t("待复习","due")}</span></header>
    <div className="rv-queue-search"><Search size={12}/>
      <input aria-label={t("搜索卡片","Find cards")} placeholder={t("筛选复习队列","Filter review queue")}
        value={opt.search} onChange={e=>patch({search:e.target.value})}/>
      {opt.search && <button title={t("清除搜索","Clear search")} onClick={()=>patch({search:""})}><X size={10}/></button>}
    </div>
    <div className="rv-queue-chips" role="group" aria-label={t("快捷筛选","Quick filter")}>
      <button aria-pressed={clear} onClick={()=>{setMode("");patch({search:"",tag:"",colorIndex:-1,starredOnly:false});}}>{t("全部","All")}</button>
      <button aria-pressed={mode==="cloze"} onClick={()=>setMode(mode==="cloze"?"":"cloze")}>{t("挖空","Cloze")}</button>
      <button aria-pressed={mode==="qa"} onClick={()=>setMode(mode==="qa"?"":"qa")}>{t("问答","Q&A")}</button>
      {(starred > 0 || opt.starredOnly) && <button aria-pressed={opt.starredOnly} onClick={()=>patch({starredOnly:!opt.starredOnly})}>{t("重点 ","Starred ")+starred}</button>}
      {tags.length > 0 && <select aria-label={t("标签","Tags")} value={opt.tag} onChange={e=>patch({tag:e.target.value})}>
        <option value="">{t("#标签","#Tag")}</option>
        {tags.map(tag => <option key={tag} value={tag}>{tag.startsWith("#")?tag:"#"+tag}</option>)}
      </select>}
    </div>
    <QueueRows {...rows}/>
  </aside>;
}
