import { useCallback, useEffect, useMemo, useState, type CSSProperties } from "react";
import { List, Play, Share, X } from "lucide-react";
import { api, type LibraryStudyPreview } from "../../api/tauri";
import { useAexusStore } from "../../store/useAexusStore";
import { HIGHLIGHT_PALETTE, type Flashcard, type ReviewLog } from "../../types/aexus";
import { ReaderGlyph } from "../common/ReaderGlyph";
import { ActionMenu, type ActionItem } from "../common/ActionMenu";
import { LibraryGlyph } from "../library/LibraryGlyph";
import type { Translate } from "./ReviewContent";
import { deckDisplayLabel, deckFilterFromName, type ReviewTab } from "./ReviewQueueState";
import "./reviewDeckHome.css";

export interface DeckTarget { studySetID: string | null; deckName: string }
export type DeckHomeAction = "generate" | "newCard" | "rename" | "export" | "reset" | "delete" | "sync";
export interface DeckHomeControls {
  activate: (target: DeckTarget, tab: ReviewTab) => void;
  action: (action: DeckHomeAction, target?: DeckTarget) => void;
  busy: boolean;
}
interface Cover extends DeckTarget {
  key: string; title: string; studyTitle: string; color: string; count: number; due: number; samples: string[]; smart: boolean;
}
interface Props extends DeckHomeControls {
  cards: Flashcard[]; logs: ReviewLog[]; todayLogsReady?: boolean; logsError?: string; onRetryLogs?: () => void; studyId: string | null; t: Translate;
}

export function ReviewDeckHome({ cards, logs, todayLogsReady = true, logsError = "", onRetryLogs, studyId, activate, action, busy, t }: Props) {
  const studySets = useAexusStore(s => s.studySets);
  const [search, setSearch] = useState("");
  const [context, setContext] = useState<{ anchor: DOMRect; cover: Cover } | null>(null);
  const closeContext = useCallback(() => setContext(null), []);
  const studies = useMemo(() => studySets.filter(s => !s.isTrashed), [studySets]);
  const [asOf, setAsOf] = useState(Date.now);
  const nextDeadline = useMemo(() => {
    let next = Infinity;
    for (const card of cards) if (card.dueAt > asOf && card.dueAt < next) next = card.dueAt;
    return next;
  }, [cards, asOf]);
  useEffect(() => {
    let timer = 0;
    const nextMidnight = new Date(asOf);
    nextMidnight.setHours(24, 0, 0, 0);
    const target = Math.min(nextDeadline, nextMidnight.getTime());
    const wake = () => {
      window.clearTimeout(timer);
      const current = Date.now();
      if (current < target) {
        timer = window.setTimeout(wake, Math.min(2147483647, target - current + 50));
        return;
      }
      setAsOf(current);
    };
    const refreshNow = () => {
      const current = Date.now();
      if (current >= target) setAsOf(current);
      else wake();
    };
    wake();
    window.addEventListener("focus", refreshNow);
    document.addEventListener("visibilitychange", refreshNow);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", refreshNow);
      document.removeEventListener("visibilitychange", refreshNow);
    };
  }, [nextDeadline, asOf]);
  const now = asOf, today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const due = useMemo(() => cards.filter(card => card.dueAt <= now).length, [cards, now]);
  const reviewedToday = useMemo(() => logs.filter(log => log.reviewedAt >= today.getTime()).length, [logs, today.getTime()]);
  const grouped = useMemo(() => {
    const map = new Map<string, Flashcard[]>();
    for (const card of cards) {
      const key = JSON.stringify([card.studySetID, card.deckName]);
      const group = map.get(key) ?? [];
      group.push(card); map.set(key, group);
    }
    return map;
  }, [cards]);
  const deckCount = grouped.size;
  const query = search.trim().toLocaleLowerCase();
  const covers = useMemo(() => {
    const result: Cover[] = [];
    for (const [key, group] of grouped) {
      const first = group[0], study = studies.find(s => s.id === first.studySetID);
      const studyTitle = study?.title ?? t("跨学习集卡组", "Deck across study sets");
      const displayTitle = deckDisplayLabel(first.deckName, t);
      if (query) {
        const hitHeader = first.deckName.toLocaleLowerCase().includes(query)
          || displayTitle.toLocaleLowerCase().includes(query)
          || studyTitle.toLocaleLowerCase().includes(query);
        if (!hitHeader && !group.some(c => c.frontTitle.toLocaleLowerCase().includes(query))) continue;
      }
      const colors = new Map<number, number>();
      for (const card of group) colors.set(card.colorIndex, (colors.get(card.colorIndex) ?? 0) + 1);
      const dominant = [...colors].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0] ?? 7;
      result.push({ key, title: displayTitle, deckName: first.deckName,
        studySetID: first.studySetID, studyTitle, color: (HIGHLIGHT_PALETTE[dominant] ?? HIGHLIGHT_PALETTE[7]).cardHeader,
        count: group.length, due: group.filter(c => c.dueAt <= now).length,
        samples: group.map(c => c.frontTitle).filter(Boolean).slice(0, 2), smart: false });
    }
    result.sort((a, b) => b.due - a.due || a.deckName.localeCompare(b.deckName, undefined, { numeric: true }));
    if (result.length >= 2 && !query && studyId) {
      result.unshift({ key: "__smart_all_due__", title: t("全部待复习卡片", "All due cards"), deckName: "", studySetID: studyId,
        studyTitle: t("汇总 " + result.length + " 个复习卡片组", "Across " + result.length + " review decks"), color: "var(--accent)",
        count: cards.length, due, samples: cards.filter(c => c.dueAt <= now).map(c => c.frontTitle).filter(Boolean).slice(0, 2), smart: true });
    }
    return result;
  }, [grouped, studies, query, now, studyId, cards, due, t]);
  const synced = new Set(cards.map(card => card.studySetID));
  const suggestions = studies.filter(study => !synced.has(study.id)).slice(0, 8);
  const suggestionKey = suggestions.map(study => study.id).join("\u001f");
  const [previews, setPreviews] = useState<Record<string, LibraryStudyPreview>>({});
  useEffect(() => {
    let active = true;
    const ids = suggestionKey ? suggestionKey.split("\u001f") : [];
    if (ids.length) void api.libraryStudyPreviews(ids, false).then(values => { if (active) setPreviews(values); })
      .catch(error => useAexusStore.getState().showToast(String(error)));
    return () => { active = false; };
  }, [suggestionKey]);
  function menuItems(cover: Cover): ActionItem[] {
    const activateTarget = { studySetID: cover.studySetID, deckName: cover.smart ? "" : deckFilterFromName(cover.deckName) };
    const target = { studySetID: cover.studySetID, deckName: cover.deckName };
    const items: ActionItem[] = [
      { title: t("开始复习", "Start review"), run: () => activate(activateTarget, "dueStage") },
      { title: t("全卡演练（不计调度）", "Practice all (without scheduling)"), run: () => activate(activateTarget, "cramAllStage") },
      { title: t("浏览卡片列表", "Browse cards"), run: () => activate(activateTarget, "cardBrowser") }
    ];
    if (!cover.smart) items.push(
      { title: t("从脑图分支同步卡片…", "Sync cards from a map branch…"), run: () => action("generate", target), separatorBefore: true },
      { title: t("重命名复习卡片组…", "Rename review deck…"), run: () => action("rename", target) },
      { title: t("导出 Anki 卡包 (.apkg)…", "Export Anki package (.apkg)…"), run: () => action("export", target) },
      { title: t("重置全部卡片为今日到期", "Reset all cards to be due today"), run: () => action("reset", target) },
      { title: t("删除复习卡片组", "Delete review deck"), run: () => action("delete", target), destructive: true, separatorBefore: true }
    );
    return items.map(item => ({ ...item, disabled: busy }));
  }
  return <section className="rv-deck-home" data-review-page="deckHome">
    <header className="rv-deck-home-header">
      <div className="rv-deck-home-heading"><div><h2>{t("复习卡片组", "Review decks")}</h2>{due > 0 && <span className="rv-deck-due-badge">{due} {t("待复习", "due")}</span>}</div>
        <p>{t("共 " + deckCount + " 个卡片组 · " + cards.length + " 张卡片 · ", deckCount + " decks · " + cards.length + " cards · ")}
          {logsError ? <>{t("今日复习统计读取失败","Today's review count unavailable")}{onRetryLogs && <>{" · "}<button type="button" onClick={onRetryLogs}>{t("重试","Retry")}</button></>}</>
            : !todayLogsReady ? t("正在读取今日复习…","Loading today's reviews…")
            : t("今日已复习 " + reviewedToday + " 次", reviewedToday + " reviewed today")}</p></div>
      <label className="rv-deck-search"><ReaderGlyph kind="search" size={12}/><input type="search" value={search}
        aria-label={t("搜索复习卡片组", "Search review decks")} placeholder={t("搜索复习卡片组", "Search review decks")} onChange={event => setSearch(event.target.value)}/>
        {search && <button type="button" aria-label={t("清除搜索", "Clear search")} onClick={() => setSearch("")}><X size={10}/></button>}</label>
      <button type="button" disabled={busy} onClick={() => action("export")}><Share size={12}/>{t("导出", "Export")}</button>
      <button type="button" disabled={busy} onClick={() => action("generate")}><ReaderGlyph kind="plus" size={12}/>{t("添加卡片", "Add cards")}</button>
    </header>
    {covers.length ? <div className="rv-deck-grid">{covers.map(cover => <article key={cover.key} className="rv-deck-cover"
      data-review-deck-cover={cover.key} data-study-set-id={cover.studySetID ?? ""} data-deck-name={cover.deckName} data-smart-deck={cover.smart}
      style={{ "--deck-spine": cover.color } as CSSProperties} tabIndex={0} aria-label={cover.title}
      onClick={event => { if (!busy && !event.metaKey && !event.ctrlKey && !event.shiftKey && !(event.target as Element).closest("button")) activate({ studySetID: cover.studySetID, deckName: cover.smart ? "" : deckFilterFromName(cover.deckName) }, "dueStage"); }}
      onKeyDown={event => { if (event.currentTarget === event.target && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); if (!busy) activate({ studySetID: cover.studySetID, deckName: cover.smart ? "" : deckFilterFromName(cover.deckName) }, "dueStage"); } }}
      onContextMenu={event => { event.preventDefault(); setContext({ cover, anchor: new DOMRect(event.clientX, event.clientY, 0, 0) }); }}>
      <div className="rv-deck-cover-title"><span className="rv-deck-cover-icon"><LibraryGlyph name="review" size={17}/></span>
        <div><h3>{cover.title}</h3><p>{cover.studyTitle}</p></div></div>
      <div className="rv-deck-samples">{cover.samples.length ? cover.samples.map((sample, i) => <p key={i}>{sample}</p>)
        : <p>{t("包含 " + cover.count + " 张复习卡片", cover.count + " review cards")}</p>}</div>
      <div className="rv-deck-count">{cover.due > 0 ? <><i/><span>{cover.due} {t("待复习", "due")}</span><small>· {t("共 " + cover.count + " 张", cover.count + " cards")}</small></>
        : <small>{t("0 待复习 · 共 " + cover.count + " 张", "0 due · " + cover.count + " cards")}</small>}</div>
      <hr/>
      <div className="rv-deck-cover-actions">
        <button type="button" data-deck-action="review" disabled={busy} data-due={cover.due > 0}
          onClick={() => activate({ studySetID: cover.studySetID, deckName: cover.smart ? "" : deckFilterFromName(cover.deckName) }, cover.due > 0 ? "dueStage" : "cramAllStage")}><Play size={11}/>{cover.due > 0 ? t("开始复习", "Start review") : t("全卡演练", "Practice all")}</button>
        <button type="button" data-deck-action="browse" disabled={busy} onClick={() => activate({ studySetID: cover.studySetID, deckName: cover.smart ? "" : deckFilterFromName(cover.deckName) }, "cardBrowser")}><List size={12}/>{t("浏览", "Browse")}</button>
        {!cover.smart && <button type="button" className="rv-deck-add" disabled={busy} aria-label={t("向此卡片组添加卡片", "Add cards to this deck")}
          title={t("从学习集或脑图分支追加卡片到此卡片组", "Append cards from a study set or map branch")} onClick={() => action("generate", cover)}><ReaderGlyph kind="plus" size={13.5}/></button>}
      </div>
    </article>)}</div> : query && cards.length > 0 ? <div className="rv-deck-empty"><ReaderGlyph kind="search" size={30}/><h3>{t("没有匹配的复习卡片组", "No matching review decks")}</h3>
      <p>{t(`未找到包含「${search.trim()}」的卡片组或卡片。`, `No decks or cards matched "${search.trim()}".`)}</p>
      <div><button type="button" onClick={() => setSearch("")}>{t("清除搜索", "Clear search")}</button></div></div>
      : <div className="rv-deck-empty"><LibraryGlyph name="review" size={34}/><h3>{t("复习卡片组是空的", "No review decks")}</h3>
      <p>{t("从学习集脑图或摘录添加卡片，按间隔记忆节奏开始复习", "Add cards from study maps or excerpts and start spaced review.")}</p>
      <div><button type="button" disabled={busy} onClick={() => action("generate")}><ReaderGlyph kind="plus" size={11.5}/>{t("添加卡片到复习", "Add review cards")}</button>
        <button type="button" disabled={busy} onClick={() => action("newCard")}>{t("手动新建卡片", "Create a card")}</button></div></div>}
    {!!suggestions.length && (!cards.length || !studyId) && <section className="rv-deck-sync"><h3>{t("从现有学习集添加卡片组", "Add decks from existing study sets")}</h3>
      <div>{suggestions.map(study => <article key={study.id}><LibraryGlyph name="study" size={14}/><div><strong>{study.title}</strong>
        <small>{previews[study.id] ? t(previews[study.id].nodeCount + " 卡片 · " + previews[study.id].excerptCount + " 摘录",
          previews[study.id].nodeCount + " cards · " + previews[study.id].excerptCount + " excerpts") : t("正在读取…", "Loading…")}</small></div>
        <button type="button" disabled={busy} onClick={() => action("sync", { studySetID: study.id, deckName: study.title })}>{t("添加", "Add")}</button></article>)}</div></section>}
    {context && <ActionMenu anchor={context.anchor} surface="review-deck-context-menu" items={menuItems(context.cover)} close={closeContext}/>}
  </section>;
}
