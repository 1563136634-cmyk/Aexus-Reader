import { Pencil, Star, Trash2, Play } from "lucide-react";
import { canUseNativeContextMenu, showNativeContextMenu } from "../../api/nativeContextMenu";
import { HIGHLIGHT_PALETTE, type AexusDocument, type Flashcard, type ReviewLog } from "../../types/aexus";
import { ReaderGlyph } from "../common/ReaderGlyph";
import { ReviewRows, reviewStateNames } from "./ReviewQueue";
import { RichText, splitClozes, type Translate } from "./ReviewContent";
import { deckDisplayLabel, deckFilterFromName, questionModes } from "./ReviewQueueState";
import { Stats } from "./ReviewPanels";
import { ReviewDeckHome, type DeckHomeControls } from "./ReviewDeckHome";
import type { ReviewOptions, ReviewTab } from "./ReviewQueueState";

export function tabLabel(tab:ReviewTab,t:Translate) {
  switch(tab) {
    case "deckHome":return t("卡片组","Decks");
    case "dueStage":return t("卡片复习","Due queue");
    case "cramAllStage":return t("全卡演练","Practice all");
    case "incorrect":return t("错题演练","Practice mistakes");
    case "cardBrowser":return t("卡片浏览","Card browser");
    case "statsHeatmap":return t("复习统计","Analytics");
  }
}

function dueLabel(seconds:number,t:Translate) {
  if (seconds<=0) return t("已到期","Due");
  const [unit,zh,en] = seconds<3600 ? [60,"分钟","m"] as const : seconds<86400 ? [3600,"小时","h"] as const :
    seconds<2592000 ? [86400,"天","d"] as const : seconds<31536000 ? [2592000,"个月","mo"] as const : [31536000,"年","y"] as const;
  const count=seconds/unit;
  const label=unit>=2592000 && count<10 ? count.toFixed(1) : Math.max(1,Math.round(count));
  return t(label+zh+"后","in "+label+en);
}

export function ReviewWorkbench({opt,patch,onSelectDeck,cards,all,card,studyId,scopedStats,activeFilterCount=0,onClearFilters,select,back,t,image,revision,logs,logsLoading,todayLogsReady,logsError,onRetryLogs,deckControls,onEdit,onReviewNow,onBatchStar,onBatchDelete,onSetDueToday,onOpenSource,onLocateMap}:{
  opt:ReviewOptions;patch:(values:Partial<ReviewOptions>)=>void; onSelectDeck?:(deckFilter:string, tab?:ReviewTab)=>void; cards:Flashcard[];all:Flashcard[];card?:Flashcard;
  studyId:string|null;scopedStats:boolean;activeFilterCount?:number;onClearFilters?:()=>void;select:(id:string)=>void;back:boolean;image?:string|null;t:Translate;revision:number;logs:ReviewLog[];logsLoading?:boolean;todayLogsReady?:boolean;logsError?:string;onRetryLogs?:()=>void;deckControls:DeckHomeControls;
  onEdit:(card:Flashcard)=>void;
  onReviewNow?:(card:Flashcard)=>void;
  onBatchStar?:(ids:string[], starred:boolean)=>Promise<void>;
  onBatchDelete?:(ids:string[])=>Promise<void>;
  onSetDueToday?:(card:Flashcard)=>Promise<void>;
  onOpenSource?:(card:Flashcard)=>void;
  onLocateMap?:(card:Flashcard)=>void;
}){
  if(opt.tab==="statsHeatmap")return <section className="rv-analytics" data-review-page="statsHeatmap">
    {scopedStats && (activeFilterCount > 0 || opt.search.trim()) && onClearFilters && <div className="rv-analytics-scope-banner" role="status">
      <span>{t(`当前统计仅含符合筛选的 ${cards.length} 张卡片`, `Showing analytics for ${cards.length} filtered cards`)}</span>
      <button type="button" onClick={onClearFilters}>{t("清除筛选", "Clear filters")}</button>
    </div>}
    <Stats key={revision} studyId={studyId} scopedCards={scopedStats ? cards : undefined} scopedLogs={logs} logsLoading={logsLoading} logsError={logsError} onRetryLogs={onRetryLogs} scopeLabel={opt.deckName ? deckDisplayLabel(opt.deckName, t) : undefined} t={t} onSelectDeck={name=>onSelectDeck?onSelectDeck(deckFilterFromName(name),"dueStage"):patch({deckName:deckFilterFromName(name),tab:"dueStage"})}/>
  </section>;
  if(opt.tab==="deckHome")return <ReviewDeckHome cards={all} logs={logs} todayLogsReady={todayLogsReady} logsError={logsError} onRetryLogs={onRetryLogs} studyId={studyId} t={t} {...deckControls}/>;
  const selected = new Set(opt.selectedCardIDs);
  const visibleSelected = selected.size ? cards.filter(c => selected.has(c.id)).map(c => c.id) : [];
  const openRowMenu = (c: Flashcard, row: HTMLElement) => {
    if (deckControls.busy || !canUseNativeContextMenu()) return;
    void showNativeContextMenu([
      { kind: "item", id: "review", label: t("立即复习", "Review Now") },
      { kind: "item", id: "edit", label: t("编辑卡片…", "Edit Card…") },
      { kind: "item", id: "star", label: c.isStarred ? t("取消星标", "Remove Star") : t("标记星标", "Star Card") },
      ...(c.documentID || c.sourceExcerptID || c.sourceNodeID ? [{ kind: "item" as const, id: "source", label: t("查看原文", "Open Source") }] : []),
      ...(c.sourceNodeID && onLocateMap ? [{ kind: "item" as const, id: "locate-map", label: t("在脑图中定位", "Locate in Mind Map") }] : []),
      { kind: "item", id: "due", label: t("设为今日到期", "Schedule Due Today") },
      { kind: "separator" },
      { kind: "item", id: "delete", label: t("从复习移除", "Remove from Review") },
    ], null).then(res => {
      if (!res.handled || !res.selectedId || !row.isConnected) return;
      if (res.selectedId === "review") onReviewNow?.(c);
      else if (res.selectedId === "edit") onEdit(c);
      else if (res.selectedId === "star") void onBatchStar?.([c.id], !c.isStarred);
      else if (res.selectedId === "source") onOpenSource?.(c);
      else if (res.selectedId === "locate-map") onLocateMap?.(c);
      else if (res.selectedId === "due") void onSetDueToday?.(c);
      else if (res.selectedId === "delete") void onBatchDelete?.([c.id]);
    });
  };
  const states = reviewStateNames(t);
  const types = {cloze:t("挖空填空","Cloze"),frontBack:t("正反闪卡","Front/back"),
    titleToContent:t("标题问答","Title Q&A"),excerptToComment:t("摘录批注","Comment")};
  const now = Date.now();
  const choose = (c:Flashcard) => {
    select(c.id);
    if (opt.multiSelect) patch({selectedCardIDs:selected.has(c.id) ? visibleSelected.filter(id=>id!==c.id) : [...visibleSelected,c.id]});
  };
  return <section className={"rv-browser"+(opt.compact?" compact":"")} data-review-page="cardBrowser">
    <div className="rv-browser-table">
    <div className="rv-browser-controls"><input value={opt.search} aria-label={t("搜索卡片","Search cards")} placeholder={t("搜索卡片标题、正文或 #标签","Search card titles, text or #tags")} onChange={e=>patch({search:e.target.value})}/>
      <small>{t("共 "+cards.length+" 张",cards.length+" cards")}</small></div>
    <div className="rv-browser-controls">
      <select aria-label={t("排序方式","Sort order")} value={opt.sort} onChange={e=>patch({sort:e.target.value as ReviewOptions["sort"]})}>
        <option value="due">{t("到期时间","Due date")}</option>
        <option value="new">{t("最新创建","Newest")}</option>
        <option value="title">{t("标题","Title")}</option>
        <option value="page">{t("原文位置","Source position")}</option>
        <option value="random">{t("随机","Shuffle")}</option>
        <option value="difficulty">{t("难度","Difficulty")}</option>
      </select>
      <label><input type="checkbox" checked={opt.dueOnly} onChange={e=>patch({dueOnly:e.target.checked})}/>{t("仅待复习","Due only")}</label>
      <label><input type="checkbox" checked={opt.starredOnly} onChange={e=>patch({starredOnly:e.target.checked})}/>{t("星标","Starred")}</label>
      <label><input type="checkbox" checked={opt.compact} onChange={e=>patch({compact:e.target.checked})}/>{t("单行","Compact")}</label>
      <label><input type="checkbox" checked={opt.multiSelect} onChange={e=>patch({multiSelect:e.target.checked,selectedCardIDs:[]})}/>{t("多选","Multi-select")}</label></div>
    {opt.multiSelect&&<div className="rv-browser-batch" data-review-batch-ids={JSON.stringify(visibleSelected)}>
      <small>{t("已选","Selected")} {visibleSelected.length} / {cards.length}</small>
      <button type="button" disabled={visibleSelected.length===cards.length} onClick={()=>patch({selectedCardIDs:cards.map(c=>c.id)})}>{t("全选当前结果","Select all")}</button>
      <button type="button" disabled={!visibleSelected.length} onClick={()=>patch({selectedCardIDs:[]})}>{t("取消选择","Deselect all")}</button>
      <button type="button" disabled={deckControls.busy||!cards.some(c=>selected.has(c.id)&&!c.isStarred)} onClick={()=>void onBatchStar?.(visibleSelected,true)}><Star size={12}/>{t("星标","Star")}</button>
      <button type="button" disabled={deckControls.busy||!cards.some(c=>selected.has(c.id)&&c.isStarred)} onClick={()=>void onBatchStar?.(visibleSelected,false)}>{t("取消星标","Unstar")}</button>
      <button type="button" className="rv-danger-btn" disabled={!visibleSelected.length||deckControls.busy} onClick={()=>void onBatchDelete?.(visibleSelected)}><Trash2 size={12}/>{t("移除","Remove")}</button>
    </div>}
    <div className="rv-browser-columns">
      <span>{t("正面（问题）","Question")}</span><span>{t("卡片组","Deck")}</span>
      <span>{t("题型","Type")}</span><span>{t("状态","State")}</span><span>{t("下次复习","Next review")}</span>
    </div>
    <ReviewRows cards={cards} current={card} rowHeight={opt.compact?36:72} className="rv-browser-list"
      empty={<p>{t("没有符合筛选条件的卡片","No cards match these filters")}</p>}>
      {c=>{
        const title = c.frontTitle || c.frontPrompt || t("未命名卡片","Untitled");
        const prompt = opt.compact ? "" : splitClozes(c.clozeMarkup || c.frontPrompt).map(p=>p.group===undefined?p.text:"["+(p.hint||"…")+"]").join("");
        const pressed = opt.multiSelect ? selected.has(c.id) : c.id===card?.id;
        return <div data-review-browser-card={c.id} className="rv-browser-line" onContextMenu={e=>{e.preventDefault();openRowMenu(c,e.currentTarget);}}>
          {opt.multiSelect&&<input type="checkbox" aria-label={t("选中卡片 ","Select card ")+title} checked={pressed} onChange={()=>choose(c)}/>}
          <button aria-pressed={pressed} onClick={()=>choose(c)}>
            <span><strong><i style={{background:(HIGHLIGHT_PALETTE[c.colorIndex]??HIGHLIGHT_PALETTE[0]).cardHeader}}/>{title}{c.isStarred && " ★"}</strong>
              {!opt.compact && <>
                {prompt && prompt!==title && <small>{prompt}</small>}
                <small className="rv-browser-narrow">{deckDisplayLabel(c.deckName, t)} · {types[c.questionMode]}</small>
                {!!c.tags.length && <small>{c.tags.map(tag=>tag.startsWith("#")?tag:"#"+tag).join("  ")}</small>}
              </>}
            </span>
            <span>{deckDisplayLabel(c.deckName, t)}</span><span>{types[c.questionMode]}</span><span data-state={c.state}>{states[c.state]}</span>
            <span title={new Date(c.dueAt).toLocaleString()} data-due={c.dueAt<=now}>{dueLabel((c.dueAt-now)/1000,t)}</span>
          </button>
        </div>;
      }}
    </ReviewRows>
    </div>
    {card&&<article key={card.id} className="rv-browser-preview" data-review-browser-preview={card.id} data-review-browser-back={back}>
      <header><strong>{t("卡片详情","Card details")}</strong>
        <button data-review-edit-card={card.id} aria-haspopup="dialog" disabled={deckControls.busy} onClick={()=>onEdit(card)}><Pencil size={11.5}/>{t("编辑","Edit")}</button>
      </header>
      <div className="rv-browser-paper">
        <small>{t("正面","Front")}</small><strong>{card.frontTitle||card.frontPrompt}</strong>
        {card.clozeMarkup && <code>{card.clozeMarkup}</code>}
        {image && <img src={image} alt={t("当前复习卡片的图片","Review card image")}/>}
        <hr/><small>{t("背面","Back")}</small>
        <div><RichText text={splitClozes(card.backContent).map(p=>p.text).join("")}/></div>
      </div>
      <div className="rv-browser-detail-actions">
        {onReviewNow&&<button onClick={()=>onReviewNow(card)}><Play size={11}/>{t("进入复习","Review")}</button>}
        {(card.documentID||card.sourceExcerptID) && onOpenSource && <button onClick={()=>onOpenSource(card)}><ReaderGlyph kind="jumpSource" size={12}/>{t("回源","Source")}</button>}
        {card.sourceNodeID && onLocateMap && <button onClick={()=>onLocateMap(card)}><ReaderGlyph kind="focus" size={12}/>{t("脑图","Map")}</button>}
      </div>
    </article>}
  </section>;
}

function FilterSelectionIndicator({selected}:{selected:boolean}) {
  return <span className="rv-filter-indicator" aria-hidden="true">{selected ?
    <svg width={16} height={16} viewBox="0 0 100 100" focusable="false">
      <circle cx="50" cy="50" r="44" fill="white" stroke="currentColor" strokeWidth={.35 * 100 / 16}/>
      <circle cx="50" cy="50" r="39" fill="var(--rv-selection-check-blue)"/>
      <path d="M20.5 52L25 47.5L40.5 63L75 28.5L79.5 33L40.5 72Z" fill="white"/>
    </svg> : <i/>}</span>;
}

export function ReviewQueueFilters({opt,patch,onSelectDeck,cards,documents,t,mode,setMode,count,activeFilterCount,clear}:{
  opt:ReviewOptions;patch:(values:Partial<ReviewOptions>)=>void;onSelectDeck?:(deckFilter:string)=>void;cards:Flashcard[];documents:AexusDocument[];t:Translate;
  mode:string;setMode:(value:string)=>void;count:number;activeFilterCount:number;clear:()=>void;
}) {
  const decks = [...new Set(cards.map(c=>c.deckName))].sort((a,b)=>a.localeCompare(b));
  const tags = [...new Set(cards.flatMap(c=>c.tags))].sort();
  const sourceIDs = new Set(cards.map(c=>c.documentID));
  const sources = documents.filter(doc=>sourceIDs.has(doc.id) && !doc.isTrashed)
    .sort((a,b)=>a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
  const canClear = activeFilterCount > 0 || !!opt.search.trim();
  const row = (id:string,label:string,checked:boolean,choose:()=>void,color?:string) => <button key={id} type="button"
    className={color ? "rv-filter-color" : undefined} data-control-id={"review.filter."+id} aria-label={color ? label : undefined} aria-pressed={checked} onClick={choose}>
    <FilterSelectionIndicator selected={checked}/>{color ? <span className="rv-filter-swatch" style={{backgroundColor:color}} aria-hidden="true"/> : <span className="rv-filter-label">{label}</span>}</button>;
  return <><div className="rv-filter-list" aria-label={t("筛选选项","Filter options")}>
    <h4>{t("到期","Due")}</h4>{row("due",t("到期","Due"),opt.dueOnly,()=>patch({dueOnly:!opt.dueOnly}))}
    <h4>{t("评分","Rating")}</h4>{[t("重来","Again"),t("困难","Hard"),t("良好","Good"),t("简单","Easy")].map((label,i)=>
      row("rating."+(i+1),label,opt.rating===i+1,()=>patch({rating:opt.rating===i+1?0:i+1})))}
    <h4>{t("收藏","Favorites")}</h4>{row("starred",t("星标","Starred"),opt.starredOnly,()=>patch({starredOnly:!opt.starredOnly}))}
    <h4>{t("标签","Tags")}</h4>{tags.length?tags.map(tag=>row("tag."+tag,tag.startsWith("#")?tag:"#"+tag,opt.tag===tag,()=>patch({tag:opt.tag===tag?"":tag}))):<p>{t("当前范围没有标签","No tags in this scope")}</p>}
    <h4>{t("文档","Documents")}</h4>{sources.length?sources.map(doc=>row("document."+doc.id,doc.title,opt.documentID===doc.id,()=>patch({documentID:opt.documentID===doc.id?"":doc.id}))):<p>{t("当前范围没有来源文档","No source documents in this scope")}</p>}
    <h4>{t("颜色","Color")}</h4>{HIGHLIGHT_PALETTE.map(color=>row("color."+color.index,t(color.name,"Color "+(color.index+1)),opt.colorIndex===color.index,()=>patch({colorIndex:opt.colorIndex===color.index?-1:color.index}),color.cardHeader))}
    <h4>{t("题型","Question type")}</h4>{(Object.keys(questionModes) as (keyof typeof questionModes)[]).map(key=>row("mode."+key,t(questionModes[key][0],questionModes[key][1]),mode===key,()=>setMode(mode===key?"":key)))}
    {row("mode.qa",t("所有问答题","All question and answer cards"),mode==="qa",()=>setMode(mode==="qa"?"":"qa"))}
    {!!decks.length && <><h4>{t("卡片组","Deck")}</h4>{decks.map(deck=>{
      const filterVal = deckFilterFromName(deck);
      const next = opt.deckName === filterVal ? "" : filterVal;
      return row("deck."+(deck || "__untitled__"), deckDisplayLabel(deck, t), opt.deckName===filterVal, ()=>onSelectDeck ? onSelectDeck(next) : patch({deckName:next}));
    })}</>}
  </div><footer><button type="button" data-control-id="review.filter.clear" disabled={!canClear} onClick={clear}>{t("清除筛选与搜索","Clear filters and search")}</button><span>{t(count+" 张",count+" cards")}</span></footer></>;
}
