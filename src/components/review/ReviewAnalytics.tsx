import { useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { ChevronRight } from "lucide-react";
import { LibraryGlyph } from "../library/LibraryGlyph";
import type { ReviewStats } from "../../types/aexus";
import type { Translate } from "./ReviewContent";
import "./reviewAnalytics.css";

type Day = ReviewStats["heatmap"][number];
const gradeColors = ["#e54d4d", "#F0922B", "#3BB273", "#3B82F6"];
const gradeNames = [["重来", "Again"], ["困难", "Hard"], ["良好", "Good"], ["简单", "Easy"]] as const;
const numeric = (n: number) => Number.isFinite(n) ? n : 0;

export function reviewHeatColor(day: Pick<Day, "level" | "isFuture">) {
  if (day.isFuture) return "color-mix(in srgb,var(--segmented-track) var(--heat-future),transparent)";
  if (!day.level) return "var(--subtle-surface)";
  return day.level >= 4 ? "var(--accent)" : "color-mix(in srgb,var(--accent) var(--heat-" + day.level + "),transparent)";
}

function ActivityCalendar({ stats: s, t }: { stats: ReviewStats; t: Translate }) {
  const container = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(960);
  const [hover, setHover] = useState<number | null>(null);
  const [pinned, setPinned] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = container.current;
    if (!el) return;
    const update = () => setWidth(el.getBoundingClientRect().width);
    const observer = new ResizeObserver(update);
    observer.observe(el); update();
    return () => observer.disconnect();
  }, []);
  const available = Math.max(320, width - 26);
  const gap = available >= 720 ? 3.5 : available >= 520 ? 3 : 2.5;
  const size = Math.max(7.5, (available - 52 * gap) / 53), step = size + gap;
  const gridWidth = 53 * size + 52 * gap, gridHeight = 7 * size + 6 * gap;
  const radius = Math.min(3, Math.max(2, size * .22));
  const inspected = hover ?? pinned;
  const day = inspected == null ? undefined : s.heatmap[inspected];
  const firstFuture = s.heatmap.findIndex(d => d.isFuture);
  const lastPast = firstFuture < 0 ? s.heatmap.length - 1 : firstFuture - 1;
  const months: { column: number; month: number }[] = [];
  const seen = new Set<string>();
  s.heatmap.forEach((d, index) => {
    const [year, month, date] = d.date.split("-").map(Number), column = Math.floor(index / 7);
    const key = year + "-" + month;
    if (seen.has(key) || (date !== 1 && column !== 0)) return;
    seen.add(key);
    const prior = months.at(-1), next = { column, month };
    if (prior && column - prior.column < 3) { if (months.length === 1) months[0] = next; }
    else months.push(next);
  });
  const inspectAt = (event: React.PointerEvent<SVGSVGElement>) => {
    const bounds = event.currentTarget.getBoundingClientRect();
    const x = (event.clientX - bounds.left) * (gridWidth + 26) / bounds.width - 26;
    const y = (event.clientY - bounds.top) * (gridHeight + 20) / bounds.height - 20;
    const col = Math.floor(x / step), row = Math.floor(y / step), index = col * 7 + row;
    return x >= 0 && y >= 0 && col < 53 && row < 7 && x % step < size && y % step < size && !s.heatmap[index]?.isFuture ? index : null;
  };
  const readout = day
    ? day.count > 0
      ? t(day.date + " · 复习 " + day.count + " 次 · 通过率 " + Math.round(100 * (day.count - day.ratings[0]) / day.count) + "%",
          day.date + " · " + day.count + " reviews · " + Math.round(100 * (day.count - day.ratings[0]) / day.count) + "% passed")
      : t(day.date + " · 当日暂无复习记录", day.date + " · No reviews")
    : t("悬停日期查看复习记录", "Hover over a date to inspect reviews");
  return <section className="rv-analytics-card rv-activity">
    <header><div><h3>{t("复习记录", "Review activity")}</h3><small>{t("过去一年", "Past year")}</small></div>
      <div className="rv-streak-metrics">{[[t("连续", "Current"), s.streakDays], [t("最长", "Longest"), s.longestStreakDays], [t("活跃", "Active"), s.activeDays]].map(([label, value]) =>
        <span key={label}><small>{label}</small><b>{t(value + " 天", value + " days")}</b></span>)}</div></header>
    <div ref={container} className="rv-calendar-viewport">
      <svg className="rv-calendar" width={gridWidth + 26} height={gridHeight + 20} viewBox={"0 0 " + (gridWidth + 26) + " " + (gridHeight + 20)}
        role="img" tabIndex={0} aria-label={t("过去一年复习记录。方向键查看日期，回车固定。", "Yearly review activity. Use arrow keys to inspect dates and Enter to pin.") + " " + readout}
        onPointerMove={e => setHover(inspectAt(e))} onPointerLeave={() => setHover(null)}
        onClick={() => { if (hover != null) setPinned(pinned === hover ? null : hover); }}
        onKeyDown={e => {
          const moves: Record<string, number> = { ArrowLeft: -7, ArrowRight: 7, ArrowUp: -1, ArrowDown: 1 };
          if (e.key in moves) { e.preventDefault(); setHover(Math.max(0, Math.min(lastPast, (inspected ?? lastPast) + moves[e.key]))); }
          else if (e.key === "Home" || e.key === "End") { e.preventDefault(); setHover(e.key === "Home" ? 0 : lastPast); }
          else if (e.key === "Enter" || e.key === " ") { e.preventDefault(); const i = inspected ?? lastPast; setPinned(pinned === i ? null : i); }
          else if (e.key === "Escape") { e.preventDefault(); setPinned(null); setHover(null); }
        }}>
        {months.map(m => <text key={m.column} x={Math.min(26 + m.column * step, 26 + gridWidth - 28)} y={11} fill="var(--muted-text)">{t(m.month + "月", new Date(Date.UTC(2024, m.month - 1)).toLocaleString("en", { month: "short", timeZone: "UTC" }))}</text>)}
        {[1, 3, 5].map((row, i) => <text key={row} x={20} y={20 + row * step + size / 2 + 3.5} textAnchor="end" fill="var(--muted-text)">{t(["一", "三", "五"][i], ["M", "W", "F"][i])}</text>)}
        {s.heatmap.map((d, index) => <rect key={d.date} data-review-day={d.date} x={26 + Math.floor(index / 7) * step} y={20 + index % 7 * step}
          width={size} height={size} rx={radius} fill={reviewHeatColor(d)}
          stroke={inspected === index ? "var(--primary-text)" : !d.isFuture && d.level === 0 ? "var(--divider)" : "none"}
          strokeWidth={inspected === index ? 1 : .5}/>)}
      </svg>
    </div>
    <div className="rv-calendar-readout" aria-live="polite"><div><span>{readout}</span>
      {!!day?.count && <small>{day.ratings.map((count, i) => t(gradeNames[i][0], gradeNames[i][1]) + " " + count).join(" · ")}</small>}</div>
      {pinned != null && <button type="button" onClick={() => setPinned(null)}>{t("取消固定", "Unpin")}</button>}</div>
    <footer><span>{t("少", "Less")}</span>{[0, 1, 2, 3, 4].map(level => <i key={level} style={{ background: reviewHeatColor({ level, isFuture: false }) }}/>)}
      <span>{t("多", "More")}</span><small>{t("点击日期可固定记录", "Click a date to pin its record")}</small></footer>
  </section>;
}

export function MemoryCurve({ stability, t }: { stability: number; t: Translate }) {
  if (!(stability > 0)) return <p className="rv-no-memory">{t("完成复习后查看记忆变化", "Complete a review to see the memory curve")}</p>;
  const effective = Math.max(1, stability), span = Math.max(14, effective * 2.4);
  const points = Array.from({ length: 49 }, (_, i) => {
    const fraction = i / 48, retention = Math.pow(1 + (19 / 81) * fraction * span / effective, -.5);
    return 100 * fraction + "," + 64 * (1 - Math.max(.5, retention));
  }).join(" ");
  return <figure className="rv-memory-curve"><svg role="img" aria-label={t("记忆保持曲线", "Memory retention curve")} viewBox="0 0 100 32" width="100" height="32">
    <path d="M0 6.4H100" stroke="var(--divider)" strokeWidth=".5" strokeDasharray="3 3"/>
    <polyline points={points} fill="none" stroke="var(--accent)" strokeWidth="1.5"/></svg>
    <figcaption>{t("记忆保持", "Memory retention")}<small>{t("平均记忆间隔 " + stability.toFixed(1) + " 天", "Average memory interval " + stability.toFixed(1) + " days")}</small></figcaption></figure>;
}

function Forecast({ stats: s, t }: { stats: ReviewStats; t: Translate }) {
  const rawMax = Math.max(0, ...s.forecast.map(d => d.dueCount)), yMax = rawMax <= 4 ? 4 : rawMax + rawMax % 2;
  return <section className="rv-analytics-card rv-forecast"><h3>{t("接下来 14 天", "Next 14 days")}</h3>
    <div className="rv-chart-legend"><span><i style={{ background: "var(--accent)" }}/>{t("复习卡", "Review cards")}</span>
      <span><i style={{ background: "var(--status-success)" }}/>{t("新卡与学习中", "New and learning")}</span></div>
    <div className="rv-forecast-chart"><div className="rv-forecast-axis"><span>{yMax}</span><span>{yMax / 2}</span><span>0</span></div>
      <div className="rv-forecast-plot"><i className="rv-grid-top"/><i className="rv-grid-mid"/>
        {s.forecast.slice(1).every(d => d.dueCount === 0) && <span className="rv-forecast-empty">{t("未来几天暂无到期", "No upcoming cards due")}</span>}
        {s.forecast.map(d => <div className="rv-forecast-column" data-review-forecast-day={d.date} key={d.date}
          title={t(d.date + "：共 " + d.dueCount + " 张，复习 " + d.reviewCount + " 张，新卡与学习中 " + d.learningCount + " 张",
            d.date + ": " + d.dueCount + " cards, " + d.reviewCount + " review, " + d.learningCount + " new or learning")}>
          {d.dueCount > 0 && <><b>{d.dueCount}</b><div className="rv-forecast-stack">
            {d.learningCount > 0 && <i style={{ height: Math.max(3, d.learningCount / yMax * 88), background: "var(--status-success)" }}/>}
            {d.reviewCount > 0 && <i style={{ height: Math.max(3, d.reviewCount / yMax * 88), background: "var(--accent)" }}/>}</div></>}</div>)}</div>
      <div className="rv-forecast-labels">{s.forecast.map((d, i) => <span key={d.date}>{[0, 3, 7, 13].includes(i) && <><i/>{i === 0 ? t("今日", "Today") : t("+" + i + "天", "+" + i + "d")}</>}</span>)}</div></div>
  </section>;
}

export function ReviewAnalytics({ stats: s, t, onSelectDeck }: { stats: ReviewStats; t: Translate; onSelectDeck?: (name: string) => void }) {
  const totals = s.heatmap.reduce((sum, day) => sum.map((n, i) => n + numeric(day.ratings[i])), [0, 0, 0, 0]);
  const reviewCount = totals.reduce((a, b) => a + b, 0);
  const titles = [[t("今日待复习", "Due today"), s.dueCards, s.reviewedToday === 0 && reviewCount > 0 ? t("今日待完成 · 累计 " + reviewCount + " 次", "Not yet reviewed today · " + reviewCount + " reviews") : t("今日已完成 " + s.reviewedToday + " 次 · 共 " + s.totalCards + " 张", s.reviewedToday + " reviews today · " + s.totalCards + " cards")],
    [t("新卡片", "New cards"), s.newCards, s.newCards ? t("待首次学习", "Awaiting first review") : t("全部已进入复习", "All cards have been studied")],
    [t("学习中", "Learning"), s.learningCards + s.relearningCards, s.relearningCards ? t("包含重新学习 " + s.relearningCards + " 张", "Includes " + s.relearningCards + " relearning") : t("正在巩固记忆", "Consolidating memory")],
    [t("进入复习", "In review"), s.reviewCards, s.totalCards > s.newCards ? t("平均回忆率 " + Math.round(100 * s.averageRetrievability) + "%", "Average recall " + Math.round(100 * s.averageRetrievability) + "%") : t("暂无记忆数据", "No memory data yet")]];
  const buckets = [[t("新卡未学", "New"), 0], [t("< 3天 (短期)", "< 3d (short)"), 1], [t("3~14天 (巩固)", "3–14d (building)"), 2], [t("15~60天 (中期)", "15–60d (medium)"), 3], [t("60天+ (长期记忆)", "60d+ (long term)"), 4]] as const;
  return <div className="rv-analytics-content">
    <section className="rv-analytics-card rv-kpis">{titles.map(([label, value, subtitle]) => <div key={label}><small>{label}</small><strong>{value}</strong><span>{subtitle}</span></div>)}</section>
    <ActivityCalendar stats={s} t={t}/>
    <div className="rv-analytics-pair"><Forecast stats={s} t={t}/>
      <section className="rv-analytics-card rv-stability"><h3>{t("记忆状态", "Memory state")}</h3>
        {buckets.map(([label, i]) => <div className="rv-stability-row" key={i}><span>{label}</span><i><b style={{ width: 100 * s.stabilityDistribution[i] / Math.max(1, s.totalCards) + "%", opacity: .42 + i * .14 }}/></i><small>{s.stabilityDistribution[i]}</small></div>)}
        <hr/><MemoryCurve stability={s.averageStability} t={t}/></section></div>
    <section className="rv-analytics-card rv-grade-breakdown"><header><h3>{t("复习评分", "Review ratings")}</h3><small>{reviewCount ? t("过去一年 · " + reviewCount + " 次", "Past year · " + reviewCount + " reviews") : t("暂无评分", "No ratings yet")}</small></header>
      <div className="rv-grade-bar">{totals.map((n, i) => n > 0 && <i key={i} style={{ width: 100 * n / reviewCount + "%", background: gradeColors[i] }}/>)}</div>
      <div className="rv-grade-legend">{gradeNames.map(([zh, en], i) => <span key={i}><i style={{ background: gradeColors[i] }}/>{t(zh, en)}<small>{totals[i]}{reviewCount ? " · " + Math.round(100 * totals[i] / reviewCount) + "%" : ""}</small></span>)}</div></section>
    {!!s.decks.length && <section className="rv-analytics-card rv-analytics-decks"><h3>{t("卡片组", "Decks")}</h3>{s.decks.map(deck => {
      const content = <><span><LibraryGlyph name="review" size={18}/><strong>{deck.name || t("未命名卡片组", "Untitled deck")}</strong><small>{t(deck.totalCards + " 张", deck.totalCards + " cards")}</small>{onSelectDeck && <ChevronRight size={12}/>}</span>
        <span className="rv-deck-counts">{[[t("新卡", "New"), deck.newDue, "var(--accent)"], [t("学习中", "Learning"), deck.learningDue, "var(--danger-text)"], [t("待复习", "Due"), deck.reviewDue, "var(--status-success)"]].map(([label, count, color]) =>
          <small key={label} style={{ color: count ? color : undefined } as CSSProperties}>{label} {count}</small>)}</span></>;
      return onSelectDeck ? <button key={deck.name} type="button" data-review-analytics-deck={deck.name} onClick={() => onSelectDeck(deck.name)}>{content}</button>
        : <div className="rv-analytics-deck" key={deck.name}>{content}</div>;
    })}</section>}
  </div>;
}
