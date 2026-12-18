import { useEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent } from "react";
import { BarChart3, Brackets, ChevronRight, Trash2 } from "lucide-react";
import { confirmAction } from "../../api/confirmAction";
import { api } from "../../api/tauri";
import { HIGHLIGHT_PALETTE, type Flashcard, type ReviewLog, type ReviewStats } from "../../types/aexus";
import { splitClozes, useResource, type Translate } from "./ReviewContent";
import { lightBands } from "../../types/cardBands";
import { questionModes as modeNames } from "./ReviewQueueState";
import "./reviewPanelForms.css";
import { ReviewAnalytics, reviewHeatColor } from "./ReviewAnalytics";

export { Panel } from "./ReviewPanelHost";

export function ClozeKeyword({source,apply,t}: {source:string;apply:(value:string)=>void;t:Translate}) {
  const [word,setWord]=useState(""),[error,setError]=useState("");
  function wrap() {
    const needle=word.trim(),parts=splitClozes(source);
    if(!needle||/[{}\r\n]/.test(needle)){setError(t("请输入不含花括号或换行的关键词","Enter a term without braces or line breaks"));return;}
    const group=parts.reduce((max,part)=>Math.max(max,part.group??0),0)+1;
    if(group>999){setError(t("挖空组已满","All cloze groups are in use"));return;}
    const marker="{{c"+group+"::"+needle+"}}";
    const chunks=source.split(/(\{\{[^{}]*\}\}|==[^=\r\n]+==|<span\b[^>]*>[\s\S]*?<\/span\s*>)/gi);
    const i=chunks.findIndex((part,index)=>index%2===0&&part.includes(needle));
    if(i>=0) { chunks[i]=chunks[i].replace(needle,()=>marker); apply(chunks.join("")); }
    else if(!source.includes(needle)) apply(source ? source+" "+marker : marker);
    setWord("");setError("");
  }
  return <><div className="rv-form-row"><input aria-label={t("挖空关键词","Cloze keyword")} placeholder={t("输入要设为挖空的词语","Enter a term to turn into a cloze")}
    value={word} onChange={event=>{setWord(event.target.value);setError("");}}
    onKeyDown={event=>{
      if(event.key==="Enter"&&!event.nativeEvent.isComposing&&event.keyCode!==229){
        event.preventDefault();
        event.stopPropagation();
        wrap();
      }
    }}/>
    <button className="rv-cloze-action" type="button" disabled={!word.trim()} onClick={wrap}><Brackets size={12}/>{t("挖空","Make cloze")}</button></div>
    {error && <p role="alert">{error}</p>}</>;
}

export function CardColors({value,change,t}: {value:number;change:(value:number)=>void;t:Translate}) {
  const current=HIGHLIGHT_PALETTE.find(color=>color.index===value);
  const dot=(color:typeof HIGHLIGHT_PALETTE[number]) =>
    <i aria-hidden="true" style={{"--swatch-light":lightBands[color.index],"--swatch-dark":color.base,"--swatch-border":color.cardHeader} as CSSProperties}/>;
  return <section><div className="rv-swatch-title"><strong>{t("卡片颜色","Card color")}</strong>{current &&
    <span>{dot(current)}{t(current.name,"Color "+(current.index+1))}</span>}</div>
    <div className="rv-color-choices" role="group" aria-label={t("卡片颜色","Card color")}>{HIGHLIGHT_PALETTE.map(color =>
      <button key={color.index} type="button" aria-label={t(color.name,"Color "+(color.index+1))} aria-pressed={value===color.index}
        onClick={()=>change(color.index)}>{dot(color)}</button>)}</div></section>;
}

export function Editor({ card, onSave, onCancel, onDelete, onDirtyChange, t }: {
  card: Flashcard; onSave: (original: Flashcard, draft: Flashcard) => Promise<void>; onCancel?: () => void;
  onDelete?: (original: Flashcard) => Promise<void>; onDirtyChange?: (dirty: boolean) => void; t: Translate;
}) {
  const [original, setOriginal] = useState(card);
  useEffect(() => {
    setOriginal(prev => prev.isStarred === card.isStarred ? prev : { ...prev, isStarred: card.isStarred });
  }, [card.isStarred]);
  const [title, setTitle] = useState(card.frontTitle), [prompt, setPrompt] = useState(card.frontPrompt);
  const [markup, setMarkup] = useState(card.clozeMarkup), [back, setBack] = useState(card.backContent);
  const [tags, setTags] = useState(card.tags.join(" ")), [pending, setPending] = useState(false);
  const [deck, setDeck] = useState(card.deckName), [mode, setMode] = useState(card.questionMode), [color, setColor] = useState(card.colorIndex);
  const cloze = mode === "cloze", form = useRef<HTMLFormElement>(null);
  const [failure,setFailure] = useState("");
  const fields = ["frontTitle","frontPrompt","clozeMarkup","backContent","tags","deckName","questionMode","colorIndex"] as const;
  const hasExternalChange = fields.some(key => JSON.stringify(card[key]) !== JSON.stringify(original[key]));
  const isDirty = title !== original.frontTitle || prompt !== original.frontPrompt || markup !== original.clozeMarkup
    || back !== original.backContent || tags !== original.tags.join(" ") || deck !== original.deckName
    || mode !== original.questionMode || color !== original.colorIndex;
  useEffect(() => {
    onDirtyChange?.(isDirty);
    return () => { onDirtyChange?.(false); };
  }, [isDirty, onDirtyChange]);
  const hidesDraft = (card.questionMode==="cloze") !== cloze && mode===original.questionMode &&
    (cloze ? markup!==original.clozeMarkup : prompt!==original.frontPrompt);
  function mergeLatest() {
    if (title === original.frontTitle) setTitle(card.frontTitle);
    if (prompt === original.frontPrompt) setPrompt(card.frontPrompt);
    if (markup === original.clozeMarkup) setMarkup(card.clozeMarkup);
    if (back === original.backContent) setBack(card.backContent);
    if (tags === original.tags.join(" ")) setTags(card.tags.join(" "));
    if (deck === original.deckName) setDeck(card.deckName);
    if (mode === original.questionMode) setMode(card.questionMode);
    if (color === original.colorIndex) setColor(card.colorIndex);
    setOriginal(card);
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (pending || hasExternalChange) return;
    const updated = { ...original, frontTitle:title, backContent:back, deckName:deck.trim()||original.deckName, questionMode:mode, colorIndex:color };
    if (tags !== original.tags.join(" ")) updated.tags=tags.split(/[\s,#，]+/u).filter(Boolean);
    if (prompt !== original.frontPrompt || title !== original.frontTitle || mode !== original.questionMode) updated.frontPrompt=prompt || title;
    if (markup !== original.clozeMarkup || mode !== original.questionMode) {
      const parts=cloze?splitClozes(markup):[];
      updated.clozeMarkup=cloze?markup:"";
      if (parts.some(part=>part.group!==undefined)) updated.frontPrompt=parts.map(part=>part.group===undefined?part.text:"["+(part.hint||"…")+"]").join("");
    }
    setFailure(""); setPending(true);
    try { await onSave(original, updated); }
    catch (error) { setFailure(String(error)); }
    finally { setPending(false); }
  }
  async function remove() {
    if (!onDelete || pending || hasExternalChange) return;
    const target = form.current;
    const message = t("删除这张复习卡片？", "Delete this review card?") + "\n\n" + (original.frontTitle || original.frontPrompt);
    setFailure(""); setPending(true);
    try {
      const confirmed = await confirmAction({title:t("删除卡片","Delete card"), message, kind:"warning", okLabel:t("删除","Delete"), cancelLabel:t("取消","Cancel")});
      if (confirmed && target?.isConnected) await onDelete(original);
    } catch (error) { setFailure(String(error)); }
    finally { setPending(false); }
  }
  const modeName = (m:Flashcard["questionMode"]) => t(modeNames[m][0],modeNames[m][1]);
  return <form ref={form} className="rv-form-fields" data-card-id={card.id} onSubmit={submit}><fieldset disabled={pending}>
    <div className="rv-form-row rv-deck-mode">
      <label className="rv-field-grow"><span>{t("卡片组","Deck")}</span><input aria-label={t("复习卡片组","Review deck")} placeholder={t("未命名卡片组","Untitled deck")} value={deck} onChange={e=>setDeck(e.target.value)}/></label>
      <label className="rv-field-mode"><span>{t("题型","Type")}</span><select aria-label={t("制卡模板","Question type")} value={mode} onChange={e=>setMode(e.target.value as Flashcard["questionMode"])}>
        {(Object.keys(modeNames) as Flashcard["questionMode"][]).map(m=><option key={m} value={m}>{modeName(m)}</option>)}</select></label>
    </div>
    <label><span>{t("正面标题","Front title")}</span><input aria-label={t("标题","Title")} placeholder={t("正面标题（问题）","Front title (question)")} value={title} onChange={e=>setTitle(e.target.value)}/></label>
    {cloze ? <><ClozeKeyword source={markup || back} apply={setMarkup} t={t}/>
      <label><span>{t("问题 / 挖空","Question / cloze")}</span><textarea className="rv-cloze-text" aria-label={t("问题 / 挖空","Question / cloze")} value={markup} onChange={e=>setMarkup(e.target.value)}/></label></> :
      <label><span>{t("正面提问","Front question")}</span><input aria-label={t("正面提问正文","Front question")} value={prompt} onChange={e=>setPrompt(e.target.value)}/></label>}
    <label><span>{t("背面答案","Answer")}</span><textarea className="rv-back-text" aria-label={t("答案","Answer")} placeholder={t("背面完整答案与解析…","Full answer and explanation…")} value={back} onChange={e=>setBack(e.target.value)}/></label>
    <label><span>{t("标签","Tags")}</span><input aria-label={t("标签（以空格分隔）","Tags (space-separated)")} placeholder={t("#标签（以空格分隔）","#Tags (space-separated)")} value={tags} onChange={e=>setTags(e.target.value)}/></label>
    <CardColors value={color} change={setColor} t={t}/>
    {failure && <p role="alert">{failure}</p>}
    {hasExternalChange && <details open><summary>{t("卡片在其他位置已被修改","Card changed elsewhere")}</summary>
      <p>{[card.frontTitle,card.clozeMarkup||card.frontPrompt,card.backContent].join("\n\n")}</p>
      {hidesDraft ? <p role="alert">{t("新题型不显示当前题面。请先复制草稿，再取消并重新编辑。","The new question type hides your draft. Copy it before cancelling and reopening the editor.")}</p>
        : <button type="button" onClick={mergeLatest}>{t("合并最新版本并保留草稿","Merge latest version and keep draft")}</button>}</details>}
    <footer className="rv-form-footer">{onDelete && <button className="rv-danger" type="button" disabled={hasExternalChange} onClick={()=>void remove()}><Trash2 size={12}/>{t("删除","Delete")}</button>}
      {onCancel && <button type="button" onClick={onCancel}>{t("取消","Cancel")}</button>}
      <button className="rv-primary" disabled={hasExternalChange}>{t("保存","Save")}</button></footer>
  </fieldset></form>;
}

function Heatmap({ days, compact, t }: { days: ReviewStats["heatmap"]; compact?: boolean; t: Translate }) {
  const visible = compact ? days.slice(-16 * 7) : days;
  const first = visible[0];
  const offset = first ? new Date(first.date + "T00:00:00Z").getUTCDay() : 0;
  return <div className={compact ? "rv-mini-heat" : "rv-heat"} aria-label={compact ? t("最近 16 周复习活动","Review activity over 16 weeks") : t("全年复习活动","Yearly review activity")}>
    {visible.map((day, i) => <i key={day.date} title={day.date + " · " + day.count}
      style={{ gridRow: i === 0 ? offset + 1 : undefined, background: reviewHeatColor(day) } as CSSProperties}/>)}
  </div>;
}

export function averageRecall(cards: Flashcard[], now:number) {
  let total=0, count=0;
  for (const c of cards) {
    if (c.state === 0) continue;
    const elapsedDays = Math.max(0, (now - (c.lastReviewedAt ?? c.createdAt)) / 86400000);
    const stability = c.stability > 0 ? c.stability : c.sm2Interval;
    if (stability > 0) total += Math.pow(1 + (19 / 81) * (elapsedDays / stability), -0.5);
    count++;
  }
  return count ? total/count : 1;
}

function scopeReviewStats(cards: Flashcard[], logs: ReviewLog[]): ReviewStats {
  const now = Date.now();
  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);
  const todayMs = startOfToday.getTime();
  const todayY = startOfToday.getFullYear(), todayM = startOfToday.getMonth(), todayD = startOfToday.getDate();
  const localCalendarKey = (dayOffset: number) => {
    const d = new Date(todayY, todayM, todayD + dayOffset);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };
  const cardIds = new Set(cards.map(c => c.id));
  const scopedLogs = logs.filter(l => cardIds.has(l.cardID));
  const dueCards = cards.filter(c => c.dueAt <= now).length;
  const newCards = cards.filter(c => c.state === 0).length;
  const learningCards = cards.filter(c => c.state === 1).length;
  const reviewCards = cards.filter(c => c.state === 2).length;
  const relearningCards = cards.filter(c => c.state === 3).length;
  const stabilities: number[] = [];
  const difficulties: number[] = [];
  const stabilityDistribution = [0, 0, 0, 0, 0];
  const localDayKey = (ms: number) => {
    const d = new Date(ms);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };
  const forecast = Array.from({ length: 14 }, (_, offset) => ({
    date: localCalendarKey(offset),
    dueCount: 0,
    learningCount: 0,
    reviewCount: 0,
  }));
  for (const c of cards) {
    const stability = c.stability > 0 ? c.stability : Math.max(c.sm2Interval, 0.2);
    if (c.state !== 0) {
      stabilities.push(stability);
      difficulties.push(Number.isFinite(c.difficulty) ? Math.max(1, Math.min(10, c.difficulty)) : 5);
    }
    const bucket = c.state === 0 || (c.stability <= 0 && c.sm2Interval <= 0) ? 0
      : stability < 3 ? 1 : stability < 15 ? 2 : stability < 60 ? 3 : 4;
    stabilityDistribution[bucket]++;
    const dueDay = new Date(c.dueAt);
    dueDay.setHours(0, 0, 0, 0);
    const offset = Math.max(0, Math.round((dueDay.getTime() - todayMs) / 86400000));
    if (offset < forecast.length) {
      forecast[offset].dueCount++;
      if (c.state === 2) forecast[offset].reviewCount++;
      else forecast[offset].learningCount++;
    }
  }
  const averageStability = stabilities.length ? stabilities.reduce((a, b) => a + b, 0) / stabilities.length : 0;
  const averageDifficulty = difficulties.length ? difficulties.reduce((a, b) => a + b, 0) / difficulties.length : 5;
  const averageRetrievability = averageRecall(cards, now);
  const tomorrowMs = new Date(todayY, todayM, todayD + 1).getTime();
  const reviewedToday = scopedLogs.filter(l => l.reviewedAt >= todayMs && l.reviewedAt < tomorrowMs).length;
  const totalReviews = scopedLogs.length;
  const retentionRate = totalReviews ? scopedLogs.filter(l => l.rating >= 2).length / totalReviews : 1;
  const byDate = new Map<string, { count: number; ratings: number[] }>();
  for (const log of scopedLogs) {
    const key = localDayKey(log.reviewedAt);
    const entry = byDate.get(key) ?? { count: 0, ratings: [0, 0, 0, 0] };
    entry.count++;
    const idx = Math.max(0, Math.min(3, log.rating - 1));
    entry.ratings[idx]++;
    byDate.set(key, entry);
  }
  // Match Swift ReviewAnalyticsAndHeatmapView.swift:283-299 & Rust stats.rs:162-177:
  // non-zero daily count quartiles over the last 365 days.
  const recentCounts: number[] = [];
  for (let offset = 0; offset < 365; offset++) {
    const c = byDate.get(localCalendarKey(-offset))?.count ?? 0;
    if (c > 0) recentCounts.push(c);
  }
  recentCounts.sort((a, b) => a - b);
  const q1 = recentCounts.length ? Math.max(1, recentCounts[Math.floor(recentCounts.length / 4)]) : 2;
  const q2 = recentCounts.length ? Math.max(q1 + 1, recentCounts[Math.floor(recentCounts.length / 2)]) : 6;
  const q3 = recentCounts.length ? Math.max(q2 + 1, recentCounts[Math.floor((recentCounts.length * 3) / 4)]) : 15;
  // The visible calendar is 53 complete weeks. Only the trailing 365 local days count as active.
  const gridStart = -364 - startOfToday.getDay();
  const heatmap = Array.from({length: 371}, (_, index) => {
    const offset = gridStart + index, date = localCalendarKey(offset);
    const entry = byDate.get(date), count = entry?.count ?? 0;
    const level = !count ? 0 : count <= q1 ? 1 : count <= q2 ? 2 : count <= q3 ? 3 : 4;
    return {date, isFuture: offset > 0, count, level, ratings: entry?.ratings ?? [0, 0, 0, 0]};
  });
  const activeDays = recentCounts.length;
  // A streak through yesterday survives an empty today and may predate the grid.
  const startOffset = reviewedToday ? 0 : 1;
  let streakDays = 0;
  while (byDate.has(localCalendarKey(-startOffset - streakDays))) streakDays++;
  let longestStreakDays = streakDays, run = 0;
  for (let offset = -365; offset <= 0; offset++) {
    run = byDate.has(localCalendarKey(offset)) ? run + 1 : 0;
    longestStreakDays = Math.max(longestStreakDays, run);
  }
  const deckMap = new Map<string, { name: string; totalCards: number; newDue: number; learningDue: number; reviewDue: number }>();
  for (const c of cards) {
    const row = deckMap.get(c.deckName) ?? { name: c.deckName, totalCards: 0, newDue: 0, learningDue: 0, reviewDue: 0 };
    row.totalCards++;
    if (c.dueAt <= now) {
      if (c.state === 0) row.newDue++;
      else if (c.state === 2) row.reviewDue++;
      else row.learningDue++;
    }
    deckMap.set(c.deckName, row);
  }
  return {
    totalCards: cards.length,
    dueCards,
    newCards,
    learningCards,
    reviewCards,
    relearningCards,
    reviewedToday,
    totalReviews,
    retentionRate,
    averageStability,
    averageDifficulty,
    averageRetrievability,
    streakDays,
    longestStreakDays,
    activeDays,
    heatmap,
    forecast,
    stabilityDistribution,
    decks: [...deckMap.values()].sort((a, b) => a.name.localeCompare(b.name)),
  };
}

export function Stats({ studyId, scopedCards, scopedLogs, logsLoading, logsError, onRetryLogs, scopeLabel, t, onExpand, onSelectDeck }: {
  studyId: string | null; scopedCards?: Flashcard[]; scopedLogs?: ReviewLog[]; logsLoading?: boolean; logsError?: string; onRetryLogs?: () => void; scopeLabel?: string;
  t: Translate; onExpand?: () => void; onSelectDeck?: (name: string) => void;
}) {
  // Filtered views use the same card and log scope, including an explicitly empty selection.
  // The unfiltered report is computed by the native database snapshot.
  const filtered = scopedCards !== undefined;
  const [statsRetry, setStatsRetry] = useState(0);
  const data = useResource(useMemo(() => filtered ? null : () => api.getReviewStats(studyId), [studyId, filtered, statsRetry]));
  const scoped = useMemo(() => scopedCards ? (logsLoading || logsError ? undefined : scopeReviewStats(scopedCards, scopedLogs ?? [])) : data?.data,
    [data?.data, scopedCards, scopedLogs, logsLoading, logsError]);
  if (filtered && logsError) {
    return <div className="rv-empty" role="alert"><p>{logsError}</p>{onRetryLogs && <button type="button" onClick={onRetryLogs}>{t("重试","Retry")}</button>}</div>;
  }
  if (!filtered && data?.error) {
    return <div className="rv-empty" role="alert"><p>{data.error}</p><button type="button" onClick={() => setStatsRetry(v => v + 1)}>{t("重试","Retry")}</button></div>;
  }
  if (!scoped) return <p role="status">{t("正在读取复习日志…","Loading review history…")}</p>;
  const s = scoped;
  if (onExpand) return <div className="rv-quick-stats">
    <header><BarChart3 size={16}/><strong>{scopeLabel ? `${t("复习统计","Review stats")} · ${scopeLabel}` : t("复习统计与记忆热力图","Review statistics and activity")}</strong>
      <span>{t("保留率 ","Retention ")}{s.totalReviews ? Math.round(100*s.retentionRate) + "%" : "—"}</span></header>
    <dl className="rv-stats">{([
      ["due", t("待复习","Due"), s.dueCards],
      ["today", t("今日已刷","Today"), s.reviewedToday],
      ["streak", t("连续天数","Streak"), s.streakDays+"d"],
      ["stability", t("平均稳定","Avg. stability"), s.averageStability.toFixed(1)+"d"],
    ] as const).map(([tone, label, value]) =>
      <div key={tone} data-tone={tone}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    <button type="button" className="rv-streak-strip" onClick={onExpand}><span><strong>{t("连续学习 "+s.streakDays+" 天",s.streakDays+"-day streak")}</strong>
      {t("今日 "+s.reviewedToday+" 次",s.reviewedToday+" today")}<ChevronRight size={12}/></span><Heatmap days={s.heatmap} compact t={t}/></button>
    <button type="button" className="rv-expand-stats" onClick={onExpand}>{t("打开完整 365 天统计与遗忘曲线","Open 365-day statistics and forgetting curve")}<ChevronRight size={12}/></button>
  </div>;
  return <ReviewAnalytics stats={s} t={t} onSelectDeck={onSelectDeck}/>;
}

export { Scratch } from "./ReviewScratch";
