import { useEffect, useMemo, useRef, useState } from "react";
import { openReviewMapNode, openReviewSource, reviewSourcePage } from "./reviewSourceNavigation";
import { BookOpen, ChevronLeft, ChevronRight, ExternalLink, Files, Network, Rows2, Minus, Plus, X } from "lucide-react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { api } from "../../api/tauri";
import { usePdfTileUrl } from "../../api/pdfRaster";
import { HIGHLIGHT_PALETTE } from "../../types/highlightPalette";
import { isDarkTheme } from "../../types/themePresets";
import { pdfPageSource } from "../reader/pdfSelectionLines";
import { useAexusStore } from "../../store/useAexusStore";
import type { AexusDocument, CodableRect, Excerpt, Flashcard, ReviewLog, Topic } from "../../types/aexus";
import { tileAffine } from "../reader/ReaderPage";
import { ReviewSourceCard } from "./ReviewSourceCard";
import { ReviewMapNeighborhood } from "./ReviewMapNeighborhood";
import { reviewBranch, reviewSourceContext, type ReviewBranch, type ReviewResources } from "./reviewSourceContext";
import { ReaderArticle } from "../reader/ReaderArticle";
import { pageRect } from "../reader/pageGeometry";
import { useResource, type Translate } from "./ReviewContent";

export type Perspective = "card" | "map" | "document" | "dual";

function PdfSource({ doc, page, zoom, rects, color, t }: {
  doc: AexusDocument; page: number; zoom: number; rects: CodableRect[]; color: number; t: Translate;
}) {
  const theme = useAexusStore(s => s.theme), db = useAexusStore(s => s.dbPath);
  const preserve = useAexusStore(s => s.settings["reader.preserve-image-colors"] !== "false");
  const { sourceId, sourcePage } = pdfPageSource(doc, page);
  // Like ReviewContextPDFPageView, zoom changes presentation only. A page or theme
  // change must never expose the old document's pixels.
  const tile = useResource(useMemo(() => () => api.renderPdfPage(sourceId, sourcePage, 1.4, theme),
    [sourceId, sourcePage, theme, db, preserve, doc.id, doc.fileSize, doc.filePath]));
  const src = usePdfTileUrl(tile?.data);
  if (!tile?.data || !src) return <p className="rv-message">{tile?.error ?? t("正在载入原文…", "Loading source…")}</p>;
  const data = tile.data, matrix = tileAffine(data);
  const swatch = HIGHLIGHT_PALETTE[color] ?? HIGHLIGHT_PALETTE[0];
  const w = data.pageWidthPt, h = data.pageHeightPt;
  return <div className="rv-pdf" style={{ width: zoom * 100 + "%" }}>
    <img alt={t("原文第 ", "Source page ") + (page + 1)} src={src} />
    {!!rects.length && <svg aria-hidden="true" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none">
      {rects.map((r,i) => {
        const c = pageRect(r,w,h,matrix);
        return <rect key={i} x={c.x*w-2.5} y={c.y*h-1.5} width={c.width*w+5} height={c.height*h+3}
          rx={2} fill={swatch.base} fillOpacity={isDarkTheme(theme) ? .26 : .28}
          stroke={swatch.cardHeader} strokeOpacity={.55} strokeWidth={.75}/>;
      })}
    </svg>}
  </div>;
}

function BookSource({ doc, page, zoom, excerpt, card, navigate, t, revision }: { revision:number; doc: AexusDocument; page: number; zoom: number; excerpt?: Excerpt; card: Flashcard; navigate: (page: number) => void; t: Translate }) {
  const text = useResource(useMemo(() => doc.format === "markdown" ? () => api.getMarkdownContent(doc.id) : null, [doc.id,doc.format,revision]));
  const epub = useResource(useMemo(() => doc.format === "epub" ? () => api.getEpubContent(doc.id) : null, [doc.id,doc.format,revision]));
  const anchor = useRef<string | undefined>(undefined);
  const article = useRef<HTMLDivElement>(null);
  const jump = (id: string) => article.current?.querySelector("#"+CSS.escape("reader-anchor-"+id))?.scrollIntoView({block:"nearest"});
  useEffect(() => { if(anchor.current){jump(anchor.current);anchor.current=undefined;} },[page]);
  if (doc.format === "pdf") {
    const rects = page === reviewSourcePage(card.pageIndex ?? excerpt?.pageIndex, doc.pageCount) ? card.highlightRect ? [card.highlightRect] : excerpt?.rects ?? [] : [];
    return <PdfSource key={revision} doc={doc} page={page} zoom={zoom} rects={rects} color={card.colorIndex} t={t} />;
  }
  if (doc.format === "image") return <img className="rv-image" src={convertFileSrc(doc.filePath)} alt={doc.title} style={{ width: zoom * 100 + "%" }} />;
  if (doc.format === "media") {
    const anchor = excerpt?.mediaRange;
    const Player = doc.mediaInfo?.hasVideo === false ? "audio" : "video";
    return <Player controls preload="metadata" style={{ width: "100%" }} src={convertFileSrc(doc.filePath)}
      onLoadedMetadata={e => { if (anchor) e.currentTarget.currentTime = anchor.startMs / 1000; }}
      onPlay={e => { if (anchor && (e.currentTarget.currentTime < anchor.startMs / 1000 || e.currentTarget.currentTime >= anchor.endMs / 1000)) e.currentTarget.currentTime = anchor.startMs / 1000; }}
      onTimeUpdate={e => { if (anchor && !e.currentTarget.paused && e.currentTarget.currentTime >= anchor.endMs / 1000) e.currentTarget.pause(); }} />;
  }
  const error = text?.error || epub?.error;
  const chapter = epub?.data?.chapters[page];
  const source = chapter?.html || chapter?.plainText || text?.data;
  if (error || source === undefined) return <p>{error ?? (epub?.data ? t("章节不存在","Chapter unavailable") : t("正在载入原文…","Loading source…"))}</p>;
  return <div className="rv-source-text" ref={article}><ReaderArticle documentId={doc.id} source={source} markdown={doc.format === "markdown"} plainText={doc.format==="markdown"&&/\.txt$/i.test(doc.filePath)} fontSize={12 * zoom} lineHeight={1.55} chapters={epub?.data?.chapters} index={page}
    onNavigate={(index,id) => { if(index === page){if(id)jump(id);return;} anchor.current = id; navigate(index); }} /></div>;
}

interface SourceProps {
  resources: ReviewResources;
  revision: number;
  card: Flashcard;
  perspective: Perspective;
  close: () => void;
  t: Translate;
  back: boolean;
  logs: ReviewLog[];
  logsLoading?: boolean;
  logsError?: string;
  onRetryLogs?: () => void;
  preview: () => void;
  onBranch: (branch: ReviewBranch) => void;
}

export function ReviewSource({resources,card,perspective,close,t,revision,back,logs,logsLoading,logsError,onRetryLogs,preview,onBranch}: SourceProps) {
  const documents = useAexusStore(s => s.documents);
  const db = useAexusStore(s => s.dbPath);
  const [opening, setOpening] = useState(false), openingRequest = useRef(false);
  const sourcePanel = useRef<HTMLElement>(null);
  const includeMap = perspective !== "document";
  const result = useResource(useMemo(() => () => reviewSourceContext(card,includeMap,t,resources), [card,includeMap,t,resources]));
  const context = result?.data;
  const [selection, setSelection] = useState<{row:Excerpt;revision:number}>();
  useEffect(() => { if (perspective !== "document") setSelection(undefined); }, [perspective]);
  const chosen = perspective === "document" && selection?.revision === revision ? selection.row : undefined;
  const candidate = chosen ?? context?.primary;
  const docID = chosen?.documentID ?? card.documentID ?? candidate?.documentID;
  const doc = documents.find(d => d.id === docID && !d.isTrashed);
  const direct = candidate?.documentID === doc?.id;
  const anchor = reviewSourcePage(chosen?.pageIndex ?? card.pageIndex ?? (direct ? candidate?.pageIndex : null), doc?.pageCount ?? 0);
  const occurrence = doc?.virtualPDF?.pages[anchor];
  const excerpt = candidate && (direct ? candidate.pageIndex === anchor :
    occurrence?.documentID === candidate.documentID && occurrence.pageIndex === candidate.pageIndex &&
      occurrence.sourceExcerptIds?.includes(candidate.id)) ? candidate : undefined;
  const [offset, setOffset] = useState(0);
  const [zoom, setZoom] = useState(1);
  const page = Math.min(Math.max(0, (doc?.pageCount ?? 1) - 1), Math.max(0, anchor + offset));
  const canOpenSource = Boolean(card.documentID || card.sourceExcerptID || card.sourceNodeID);
  const jump = (target:Flashcard, map:boolean) => {
    const host = sourcePanel.current;
    if (!host || openingRequest.current) return;
    openingRequest.current = true; setOpening(true);
    host.querySelectorAll<HTMLMediaElement>("audio,video").forEach(el => el.pause());
    const owns = () => sourcePanel.current === host && host.isConnected && host.dataset.sourceCard === card.id &&
      host.dataset.sourceRevision === String(revision) && host.dataset.sourcePerspective === perspective &&
      useAexusStore.getState().dbPath === db;
    const navigate = map ? openReviewMapNode : openReviewSource;
    void navigate(target,owns,t).finally(() => {
      openingRequest.current = false;
      if (sourcePanel.current === host && host.isConnected) setOpening(false);
    });
  };
  const openMap = (topic:Topic) => jump({...card,sourceNodeID:topic.id},true);
  const sourceCard = (row?:Excerpt):Flashcard => row ? {...card,sourceNodeID:null,sourceExcerptID:row.id,
    studySetID:row.studySetID,documentID:row.documentID,pageIndex:row.pageIndex,
    colorIndex:row.colorIndex,highlightRect:null} : card;
  const openBook = (row?:Excerpt) => jump(sourceCard(row ?? chosen),false);
  const previewExcerpt = (row:Excerpt) => {
    setSelection({row,revision}); setOffset(0); setZoom(1); preview();
  };
  const branchRoot = context?.ancestors.at(-1) ?? context?.topic;
  const book = perspective === "document" || perspective === "dual";
  const jumpToMap = perspective === "map" || perspective === "card" && !!card.sourceNodeID;
  const icons = {card:Files,map:Network,document:BookOpen,dual:Rows2};
  const Icon = icons[perspective];
  const title = {card:t("原卡片","Source card"),map:t("脑图位置","Map position"),
    document:t("原文对照","Original source"),dual:t("脑图与原文","Map and source")}[perspective];
  const status = result?.error ? <p className="rv-message" role="alert">{result.error}</p> :
    <p className="rv-message" role="status">{t("正在载入来源…","Loading source…")}</p>;
  return <aside ref={sourcePanel} className="rv-source" data-source-card={card.id} data-source-revision={revision}
    data-source-perspective={perspective}>
    <header>
      <Icon size={13.5} strokeWidth={1.48}/><strong>{title}</strong>
      <button type="button" disabled={opening || (jumpToMap ? !card.sourceNodeID : !canOpenSource)}
        aria-label={t("查看所选对照内容的出处","Open selected source")} aria-busy={opening}
        title={jumpToMap?t("在脑图中查看原卡片 (M)","Show original card in map (M)"):t("打开原书","Open original book")}
        onClick={()=>jumpToMap?jump(card,true):openBook()}><ExternalLink size={14.5} strokeWidth={1.48}/></button>
      <button type="button" aria-label={t("收起右侧对照抽屉","Close context")} onClick={close}><X size={12.5} strokeWidth={1.48}/></button>
    </header>
    {perspective === "card" && (context ? <ReviewSourceCard {...{card,context,back,logs,logsLoading,logsError,onRetryLogs,documents,opening,openMap,openBook,preview:previewExcerpt,t}}/> : status)}
    {book && <div className="rv-source-book">
    {doc && <nav><BookOpen size={13}/><span title={doc.title}>{doc.title}</span><button type="button" aria-label={t("上一页","Previous page")} title={t("上一页","Previous page")} disabled={page <= 0} onClick={() => setOffset(page - 1 - anchor)}><ChevronLeft size={13}/></button><button type="button" className={"rv-page-anchor" + (page === anchor ? " is-anchor" : "")} title={t("返回卡片锚点页","Jump back to card anchor page")} onClick={() => setOffset(0)}>p.{page + 1}/{Math.max(1,doc.pageCount)}</button><button type="button" aria-label={t("下一页","Next page")} title={t("下一页","Next page")} disabled={page + 1 >= doc.pageCount} onClick={() => setOffset(page + 1 - anchor)}><ChevronRight size={13}/></button>
      {doc.format !== "media" && <><button title={t("缩小","Zoom out")} disabled={zoom <= .7} onClick={() => setZoom(Math.max(.7,zoom - .25))}><Minus size={12}/></button><button onClick={() => setZoom(1)}>{t("适宽","Fit")}</button><button title={t("放大","Zoom in")} disabled={zoom >= 2.5} onClick={() => setZoom(Math.min(2.5,zoom + .25))}><Plus size={12}/></button></>}</nav>}
    <div className="rv-source-scroll"><div className="rv-source-page">{doc ? <BookSource key={doc.id} revision={revision} card={sourceCard(chosen)} doc={doc} page={page} zoom={zoom} excerpt={excerpt} navigate={p=>setOffset(p-anchor)} t={t} /> : !context ? status : <p>{t("此卡片没有可打开的原文文档","No source document is linked to this card")}</p>}</div></div>
    </div>}
    {perspective==="document" && canOpenSource && <footer>
      <span>{t("卡片来自","Card source")}{doc ? " p." + (anchor+1) : ""}</span>
      <button type="button" disabled={opening} aria-busy={opening} onClick={()=>openBook()}>
        {t("查看原书","Open source")}<ExternalLink size={10.5} strokeWidth={1.38}/>
      </button>
    </footer>}
    {(perspective === "map" || perspective === "dual") && <div className="rv-source-neighbors">
      {perspective === "dual" && <div className="rv-dual-divider"><Network size={12} strokeWidth={1.5}/><span>{t("脑图上下文","Mind map context")}</span></div>}
      {context ? <ReviewMapNeighborhood {...{card,context,opening,openMap,t}} compact={perspective==="dual"} flipped={back}
        onBranch={branchRoot ? () => onBranch(reviewBranch(card.studySetID,branchRoot)) : undefined}/> : status}
    </div>}
  </aside>;
}
