import { useMemo } from "react";
import { api } from "../../api/tauri";
import { HIGHLIGHT_PALETTE, type AexusDocument, type CommentBlock, type Excerpt, type Flashcard, type ReviewLog, type Topic } from "../../types/aexus";
import { MiddleEllipsis } from "../common/MiddleEllipsis";
import { ReaderGlyph } from "../common/ReaderGlyph";
import { LibraryGlyph } from "../library/LibraryGlyph";
import { bodyOf, colorOf, commentsOf } from "../study/StudyCardModel";
import { RichText, splitClozes, type Translate, useResource } from "./ReviewContent";
import type { ReviewSourceContext } from "./reviewSourceContext";
import "./ReviewSourceCard.css";

interface Props {
  card: Flashcard;
  context: ReviewSourceContext;
  back: boolean;
  logs: ReviewLog[];
  logsLoading?: boolean;
  logsError?: string;
  onRetryLogs?: () => void;
  documents: AexusDocument[];
  opening: boolean;
  openMap: (topic: Topic) => void;
  openBook: (excerpt?: Excerpt) => void;
  preview: (excerpt: Excerpt) => void;
  t: Translate;
}

const sourceID = "review.context.sourceCard";
const characters = typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;
const plain = (text: string) => splitClozes(text).map(part => part.text).join("");
const normalized = (text: string) => plain(text).replace(/\s+/gu, " ").trim().normalize("NFC");

// Swift's 12-character containment threshold counts graphemes, not UTF-16 code units.
function longEnough(text: string) {
  let count = 0;
  for (const _ of characters?.segment(text) ?? text) if (++count === 12) return true;
  return false;
}

function stageComparison(card: Flashcard, back: boolean) {
  const fields = [card.frontTitle, card.frontPrompt, card.clozeMarkup];
  if (back) fields.push(card.backContent);
  const visible = fields.map(normalized).filter(Boolean);
  return (candidate: string) => !!candidate && visible.some(text => text === candidate ||
    (text.includes(candidate) && longEnough(candidate)) || (candidate.includes(text) && longEnough(text)));
}

function SourceText({ text }: { text: string }) {
  return <div className="rv-sc-text"><RichText text={plain(text)} /></div>;
}

function Tags({ tags }: { tags: string[] }) {
  return tags.length ? <div className="rv-sc-tags">{tags.map(tag => tag.startsWith("#") ? tag : "#" + tag).join("  ")}</div> : null;
}

function SourceImage({ path, t }: { path: string; t: Translate }) {
  const image = useResource(useMemo(() => () => api.readMediaBase64(path), [path]));
  if (!image) return <span hidden data-source-image-pending="true" />;
  return image.data ? <img className="rv-sc-image" alt={t("原卡片图片", "Original card image")}
    src={image.data} onError={event => { event.currentTarget.hidden = true; }} /> : null;
}

function SourceHistory({ card, logs, logsLoading, logsError, onRetryLogs, t }: Pick<Props, "card" | "logs" | "logsLoading" | "logsError" | "onRetryLogs" | "t">) {
  const rows = useMemo(() => logs.filter(row => row.cardID === card.id).sort((a, b) =>
    b.reviewedAt - a.reviewedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)), [logs, card.id]);
  const ratings = [null, t("重来", "Again"), t("困难", "Hard"), t("良好", "Good"), t("简单", "Easy")];
  const locale = t("zh-CN", "en-US");
  const { due, reviewed } = useMemo(() => {
    const parts: Intl.DateTimeFormatOptions = { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" };
    return { due: new Intl.DateTimeFormat(locale, parts), reviewed: new Intl.DateTimeFormat(locale, { ...parts, year: "numeric" }) };
  }, [locale]);
  return <section className="rv-sc-surface">
    <div className="rv-sc-pair">
      <span className="rv-sc-secondary">{t("下次复习", "Next review")}</span>
      {card.dueAt <= Date.now() ? <span className="rv-sc-accent">{t("已到期", "Due")}</span> : <span>{due.format(card.dueAt)}</span>}
    </div>
    {logsError && <div className="rv-sc-pair"><span className="rv-sc-danger" role="alert">{logsError}</span>{onRetryLogs && <button type="button" onClick={onRetryLogs}>{t("重试", "Retry")}</button>}</div>}
    <details data-control-id={sourceID + ".history"}>
      <summary tabIndex={0}>{t("复习记录", "Review history")} ({logsLoading ? "…" : rows.length})</summary>
      <div className="rv-sc-history">
        {logsLoading ? <span className="rv-sc-muted" role="status">{t("正在载入复习记录…", "Loading review history…")}</span>
          : logsError ? <span className="rv-sc-danger">{logsError}</span>
          : !rows.length && <span className="rv-sc-muted">{t("暂无复习记录", "No review history")}</span>}
        {!logsLoading && !logsError && rows.map(row => <div key={row.id} className="rv-sc-log rv-sc-numeric">
          <div className="rv-sc-pair">
            <span className="rv-sc-secondary">{reviewed.format(row.reviewedAt)}</span>
            <span className={row.rating === 1 ? "rv-sc-warning" : "rv-sc-accent"}>{ratings[row.rating] ?? row.rating}</span>
          </div>
          <div className="rv-sc-pair rv-sc-muted">
            <span>{t("间隔 ", "Interval: ")}{row.scheduledDays.toFixed(1)}{t(" 天", " days")}</span>
            <span>{(row.durationMs / 1000).toFixed(1)}{t(" 秒", " s")}</span>
          </div>
        </div>)}
      </div>
    </details>
  </section>;
}

export function ReviewSourceCard({ card, context, back, logs, logsLoading, logsError, onRetryLogs, documents, opening, openMap, openBook, preview, t }: Props) {
  const { topic, ancestors, siblings, children, excerpts, imagePath } = context;
  const onStage = stageComparison(card, back);
  const primaryBody = topic ? normalized(bodyOf(topic)) : "";
  const documentFor = (id?: string | null) => documents.find(doc => doc.id === id && !doc.isTrashed);
  const path = ancestors.map(node => node.title || t("无标题节点", "Untitled node")).join(" › ");
  const meta = [card.deckName.trim(), children.length && t("子卡片 ", "Children ") + children.length,
    siblings.length && t("同级 ", "Siblings ") + siblings.length].filter(Boolean).join(" · ");
  const kinds: Record<CommentBlock["kind"], string> = {
    plainText: t("文本", "Text"), markdown: "Markdown", latex: t("公式", "Formula"),
    image: t("图片", "Image"), drawing: t("手绘", "Drawing"),
  };

  function nodeSurface(node: Topic, original: boolean) {
    const body = bodyOf(node).trim();
    const title = normalized(node.title);
    const showBody = !!body && (!original || (!onStage(primaryBody) && (!title || title !== primaryBody)));
    const comments = commentsOf(node).filter(block => !original || !block.content?.trim() || !onStage(normalized(block.content)));
    const name = node.title || t("无标题卡片", "Untitled card");
    return <section className="rv-sc-surface" key={node.id}>
      <div className="rv-sc-heading">
        <span className="rv-sc-dot" style={{ backgroundColor: HIGHLIGHT_PALETTE[colorOf(node)].cardHeader }} />
        <strong className={"rv-sc-title rv-sc-clamp" + (original ? "" : " rv-sc-child")}>{name}</strong>
        {original && <span className="rv-sc-badge">{t("原卡片", "Original")}</span>}
      </div>
      {original && (path || meta) && <div className="rv-sc-meta">
        {path && <div className="rv-sc-path"><ReaderGlyph kind="mindMapTree" size={10.5} /><MiddleEllipsis text={path} /></div>}
        {meta && <div className="rv-sc-numeric rv-sc-muted" title={meta}>{meta}</div>}
      </div>}
      {showBody && <SourceText text={body} />}
      <Tags tags={node.labels} />
      {comments.length > 0 && <>
        <hr />
        <strong className="rv-sc-label">{t("批注", "Comments")}</strong>
        {comments.map(block => block.content?.trim() ? <SourceText key={block.id} text={block.content} /> :
          <span key={block.id} className="rv-sc-muted">{kinds[block.kind]}</span>)}
      </>}
      <button type="button" className="rv-sc-map" disabled={opening} onClick={() => openMap(node)}
        aria-label={t("在脑图中查看：", "View in mind map: ") + name} data-control-id={sourceID + ".node." + node.id}>
        <ReaderGlyph kind="focus" size={12} />{t("在脑图中查看", "View in mind map")}
      </button>
    </section>;
  }

  function excerptSurface(excerpt: Excerpt) {
    const doc = documentFor(excerpt.documentID);
    const page = Math.max(0, excerpt.pageIndex) + 1;
    const raw = excerpt.text.trim() ? excerpt.text : excerpt.ocrText ?? "";
    const text = normalized(raw);
    const duplicate = !!text && (onStage(text) || text === primaryBody);
    const comment = excerpt.commentText?.trim();
    const tint = HIGHLIGHT_PALETTE[excerpt.colorIndex] ?? HIGHLIGHT_PALETTE[0];
    return <section key={excerpt.id} className="rv-sc-surface">
      <div className="rv-sc-heading rv-sc-excerpt">
        <span style={{ color: tint.cardHeader }}><ReaderGlyph kind="jumpSource" size={12} /></span>
        <span className="rv-sc-clamp">{doc?.title ?? t("原文摘录", "Source excerpt")}</span>
        <span className="rv-sc-badge">P.{page}</span>
      </div>
      {raw && !duplicate ? <SourceText text={raw} /> : doc && <span className="rv-sc-muted">
        {t(`原文摘录位于第 ${page} 页，可在文档对照中查看上下文。`, `The excerpt is on page ${page}. Preview the document to see its context.`)}
      </span>}
      {comment && !onStage(normalized(comment)) && <><hr /><SourceText text={comment} /></>}
      <Tags tags={excerpt.tags} />
      {doc && <div className="rv-sc-actions">
        <button type="button" disabled={opening} onClick={()=>preview(excerpt)}>
          <LibraryGlyph name="document" size={11} lineWidth={1.38} />{t("原文对照", "Preview source")}
        </button>
        <button type="button" disabled={opening} onClick={() => openBook(excerpt)}
          aria-label={t("查看原文：", "View source: ") + doc.title + " P." + page} data-control-id={sourceID + ".excerpt." + excerpt.id}>
          {t("查看原文", "View source")}<ReaderGlyph kind="jumpSource" size={11} />
        </button>
      </div>}
    </section>;
  }

  return <div className="rv-source-card" data-source-ready="true" data-control-id={sourceID} aria-busy={opening}>
    {topic ? nodeSurface(topic, true) : !excerpts.length && <>
      <section className="rv-sc-surface">
        <strong className="rv-sc-title">{card.frontTitle || t("复习卡片", "Review card")}</strong>
        {card.frontPrompt && card.frontPrompt !== card.frontTitle && <SourceText text={card.frontPrompt} />}
        {card.backContent && <><hr /><SourceText text={card.backContent} /></>}
        <Tags tags={card.tags} />
        {documentFor(card.documentID) && <button type="button" disabled={opening} onClick={() => openBook()}>{t("查看原文", "View source")}</button>}
      </section>
      {(card.sourceNodeID != null || card.sourceExcerptID != null) && <span className="rv-sc-muted">
        {t("原卡片已不可用，显示保存的复习卡片内容。", "The original card is unavailable. Showing the saved review card.")}
      </span>}
    </>}
    {imagePath && <SourceImage key={imagePath} path={imagePath} t={t} />}
    {excerpts.map(excerptSurface)}
    {children.length > 0 && <>
      <strong className="rv-sc-label">{t("子卡片", "Child cards")} ({children.length})</strong>
      {children.map(node => nodeSurface(node, false))}
    </>}
    <SourceHistory key={card.id} card={card} logs={logs} logsLoading={logsLoading} logsError={logsError} onRetryLogs={onRetryLogs} t={t} />
  </div>;
}
