import { forwardRef, lazy, Suspense, useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { confirm as confirmDialog } from "@tauri-apps/plugin-dialog";
import { Check, MessageSquare, PanelRight, Copy, X } from "lucide-react";
import { ReaderGlyph } from "../common/ReaderGlyph";
import { readerIconLineWidth } from "../common/readerIconMetrics";
import { useText } from "../../store/i18n";
import { useAexusFields } from "../../store/useAexusStore";
import { HIGHLIGHT_PALETTE, type Excerpt } from "../../types/aexus";
import { ReaderExcerptMenu, type ExcerptMenuItem, type ExcerptPageMargin } from "./ReaderExcerptMenu";
import { excerptClozePatch, savedClozeBody, type ExcerptEdit } from "./ReaderExcerptMenuActions";
import type { ReaderSelectionOwner } from "./readerSelection";
import { useReaderTranslation } from "./readerTranslation";
import "./ReaderExcerptActions.css";

const ReaderTranslationPanel = lazy(() => import("./ReaderTranslationPanel"));

export interface ReaderExcerptMenuBindings {
  margin: ExcerptPageMargin;
  setMargin: (value: ExcerptPageMargin) => void;
  merge?: () => void;
  title: () => void;
  fold: () => void;
  canFold: boolean;
  reorganize: () => void;
  insertContents: () => void;
  recognize: () => Promise<string | null>;
  canRecognize: boolean;
  applyText: (value: string) => Promise<boolean>;
  editCard: () => void;
  lookup: (anchor: DOMRect | null) => void;
  search: () => void;
  speak: () => void;
  canSpeak: boolean;
  research: () => void;
  extras?: ExcerptMenuItem[];
}

interface Props {
  excerpt: Excerpt | null;
  text: string;
  selectionKey: string;
  selectionOwner: ReaderSelectionOwner;
  pdf: boolean;
  direct: boolean;
  color: number;
  busy: boolean;
  fullPalette: boolean;
  more: boolean;
  onPalette: () => void;
  onMore: () => void;
  onDismissMore: () => void;
  onColor: (index: number) => void;
  onCopy: () => void;
  onExcerpt: () => void;
  onExtend: () => void;
  onRemove: () => void;
  onSave: (patch: ExcerptEdit) => Promise<boolean>;
  onClose: () => void;
  onPending: (pending: boolean) => void;
  menu: ReaderExcerptMenuBindings;
}

export interface ReaderExcerptActionsHandle { recognize: () => void; cloze: () => void }

function ExcerptUtilityGlyph({ kind }: { kind: "palette" | "chevron" | "more" }) {
  const size = 18;
  return <svg viewBox="0 0 44 44" width={size} height={size} fill="currentColor"
    aria-hidden="true" data-excerpt-utility-glyph={kind}>
    {kind === "palette" && <path fillRule="evenodd" d="M4 22a18 18 0 1 0 36 0a18 18 0 1 0-36 0Z
      M18.9 10.3a3.1 3.1 0 1 0 6.2 0a3.1 3.1 0 1 0-6.2 0Z
      M10.6 13.7a3.1 3.1 0 1 0 6.2 0a3.1 3.1 0 1 0-6.2 0Z
      M27.2 13.7a3.1 3.1 0 1 0 6.2 0a3.1 3.1 0 1 0-6.2 0Z
      M7.2 22a3.1 3.1 0 1 0 6.2 0a3.1 3.1 0 1 0-6.2 0Z
      M30.6 22a3.1 3.1 0 1 0 6.2 0a3.1 3.1 0 1 0-6.2 0Z
      M17.5 33a3.65 3.3 0 1 0 7.3 0a3.65 3.3 0 1 0-7.3 0Z"/>}
    {kind === "chevron" && <path d="M8.8 28.16 22 14.08 35.2 28.16" fill="none"
      stroke="currentColor" strokeWidth={readerIconLineWidth(size) * 44 / size} strokeLinecap="round" strokeLinejoin="round"/>}
    {kind === "more" && [.23, .5, .77].map(x => <circle key={x} cx={44 * x} cy={22} r={44 * .082}/>)}
  </svg>;
}

function normalizeExcerptTags(raw: string): string[] {
  return [...new Set(raw.split(/[\s,#，]+/u).filter(Boolean))];
}

export const ReaderExcerptActions = forwardRef<ReaderExcerptActionsHandle, Props>(function ReaderExcerptActions({ excerpt, text, selectionKey, selectionOwner, pdf, direct, color, busy, fullPalette, more,
  onPalette, onMore, onDismissMore, onColor, onCopy, onExcerpt, onExtend, onRemove, onSave, onClose, onPending, menu }, ref) {
  const t = useText();
  const store = useAexusFields("settings", "setSetting", "showToast", "headlessHost");
  const moreButton = useRef<HTMLButtonElement>(null);
  const translation = useReaderTranslation({ enabled: direct, selectionKey: JSON.stringify([excerpt?.id ?? null, selectionKey, text]), owner: selectionOwner,
    report: reason => store.showToast(reason instanceof Error ? reason.message : String(reason)) });
  const menuID = useId();
  const [composer, setComposer] = useState(false);
  const [comment, setComment] = useState(excerpt?.commentText ?? "");
  const [tags, setTags] = useState(excerpt?.tags.join(" ") ?? "");
  const [word, setWord] = useState("");
  const [hint, setHint] = useState("");
  const [textPanel, setTextPanel] = useState<{ title: string; value: string } | null>(null);
  const previous = useRef({ id: excerpt?.id, selectionKey });
  const operation = useRef(0);
  useLayoutEffect(() => {
    const old = previous.current;
    if (old.id ? old.id !== excerpt?.id : old.selectionKey !== selectionKey) {
      operation.current++;
      setComposer(false); setTextPanel(null);
      setComment(excerpt?.commentText ?? ""); setTags(excerpt?.tags.join(" ") ?? "");
      setWord(""); setHint("");
    } else if (!composer) {
      setComment(excerpt?.commentText ?? "");
      setTags(excerpt?.tags.join(" ") ?? "");
    }
    previous.current = { id: excerpt?.id, selectionKey };
  }, [excerpt?.id, excerpt?.commentText, excerpt?.tags, selectionKey, composer]);
  useLayoutEffect(() => () => { operation.current++; }, []);
  const normalizedTags = normalizeExcerptTags(tags);
  const savedTags = excerpt?.tags ?? [];
  const tagsChanged = normalizedTags.length !== savedTags.length || normalizedTags.some((tag, i) => tag !== savedTags[i]);
  const commentDirty = comment !== (excerpt?.commentText ?? "") || tagsChanged;
  const clozeDirty = Boolean(word || hint);
  const composerDirty = composer && (commentDirty || clozeDirty);
  const clozeBody = excerpt ? savedClozeBody(excerpt) : text;
  const confirming = useRef(false);
  useEffect(() => {
    onPending(composerDirty || (!!textPanel && textPanel.value !== text));
    return () => onPending(false);
  }, [composerDirty, textPanel, text, onPending]);

  const swatchCheckColor = (hex: string) => {
    const clean = hex.replace("#", "");
    if (clean.length !== 6) return "#1f2329";
    const r = parseInt(clean.slice(0, 2), 16), g = parseInt(clean.slice(2, 4), 16), b = parseInt(clean.slice(4, 6), 16);
    return (0.299 * r + 0.587 * g + 0.114 * b) < 145 ? "#FFFFFF" : "#1F2329";
  };
  const swatch = (index: number, large = false) => {
    const sw = HIGHLIGHT_PALETTE[index];
    return <button type="button" key={index} disabled={busy} aria-label={t(sw.name, "Highlight color " + (index + 1))}
      aria-pressed={index === color} className="ar-hud-color" onClick={() => onColor(index)}>
      <span style={{ background: sw.base, color: swatchCheckColor(sw.base), width: large ? 18 : 16, height: large ? 18 : 16 }}>{index === color && <Check size={11}/>}</span>
    </button>;
  };
  const action = (id: string, title: string, icon: ReactNode, run: () => void) =>
    <button type="button" className="ar-hud-text-action" data-excerpt-action={id} aria-label={title} title={title} disabled={busy} onClick={run}>
      <span>{title}</span><i>{icon}</i>
    </button>;

  async function saveComment() {
    const token = operation.current;
    const normalized = normalizeExcerptTags(tags);
    if (await onSave({ commentText: comment, tags: normalized }) && token === operation.current) {
      setTags(normalized.join(" "));
      if (!clozeDirty) setComposer(false);
    }
  }
  async function saveCloze() {
    if (!clozeBody.trim()) {
      if (text.trim()) {
        setTextPanel({ title: t("识别文字", "Recognized text"), value: text });
        store.showToast(t("请先保存识别或输入的文本，再添加填空", "Save the recognized or typed text before adding cloze."));
      } else if (menu.canRecognize) {
        await recognize();
      }
      return;
    }
    const token = operation.current;
    try {
      if (await onSave(excerptClozePatch(excerpt, clozeBody, word, hint, t)) && token === operation.current) {
        setWord(""); setHint("");
        if (!commentDirty) setComposer(false);
      }
    } catch (error) { store.showToast(String(error)); }
  }
  async function saveRecognizedText(value: string) {
    const token = operation.current;
    if (await menu.applyText(value) && token === operation.current) setTextPanel(null);
  }
  async function confirmDiscard(title: string, message: string): Promise<boolean> {
    if (confirming.current) return false;
    confirming.current = true;
    try {
      if (isTauri()) return await confirmDialog(message, { title, kind: "warning", okLabel: t("放弃", "Discard"), cancelLabel: t("取消", "Cancel") });
      return window.confirm(message);
    } finally {
      confirming.current = false;
    }
  }
  async function toggleComposer() {
    const token = operation.current;
    if (composer && composerDirty) {
      const ok = await confirmDiscard(
        t("放弃未保存的摘录编辑", "Discard unsaved excerpt edits"),
        t("当前评论或填空草稿尚未保存，收起将会放弃修改。确定放弃吗？", "Your comment or cloze draft is unsaved. Collapsing will discard it. Discard changes?")
      );
      if (!ok || token !== operation.current) return;
      setComment(excerpt?.commentText ?? "");
      setTags(excerpt?.tags.join(" ") ?? "");
      setWord("");
      setHint("");
    }
    setComposer(value => !value);
  }
  async function closeTextPanel() {
    const token = operation.current;
    if (textPanel && textPanel.value !== text) {
      const ok = await confirmDiscard(
        t("放弃未保存的识别文字", "Discard unsaved OCR text"),
        t("当前识别文字草稿尚未保存，关闭将会放弃修改。确定放弃吗？", "Your edited OCR text is unsaved. Closing will discard it. Discard changes?")
      );
      if (!ok || token !== operation.current) return;
    }
    setTextPanel(null);
  }
  async function recognize() {
    const token = operation.current;
    if (textPanel && textPanel.value !== text) {
      const ok = await confirmDiscard(
        t("覆盖未保存的识别文字", "Replace unsaved OCR text"),
        t("当前识别文字草稿尚未保存，重新识别将覆盖修改。确定继续？", "Your edited OCR text is unsaved. Re-running OCR will overwrite it. Continue?")
      );
      if (!ok || token !== operation.current) return;
    }
    const nextToken = ++operation.current;
    const value = await menu.recognize();
    if (value !== null && nextToken === operation.current) setTextPanel({ title: t("识别文字", "Recognized text"), value });
  }
  useImperativeHandle(ref, () => ({ recognize: () => void recognize(), cloze: () => void saveCloze() }));
  const row = (id: string, zh: string, en: string, run: () => void, disabled = false): ExcerptMenuItem =>
    ({ id, title: t(zh, en), run, disabled });
  const beforeMargin = [
    ...(!direct && menu.merge ? [row("merge", "合并至卡片", "Merge into card", menu.merge)] : []),
    ...(!direct ? [row("title", "设为标题", "Set as card title", menu.title, !text.trim())] : []),
    row("cloze", "划重点 / 填空", "Emphasize / make cloze", () => void saveCloze(), !clozeBody.trim() && !text.trim() && !menu.canRecognize),
    row("comment", "评论与填空选项…", "Comment and cloze options…", () => setComposer(true)),
    ...(pdf ? [
      row("fold", "折叠选中区域", "Fold selected region", menu.fold, !menu.canFold),
      row("reorganize", "将选区原页加入重组清单", "Add source page to document assembly", menu.reorganize),
    ] : []),
  ];
  const afterMargin = [
    row("contents", "插入目录", "Insert into table of contents", menu.insertContents, !pdf),
    row("recognize", "识别文字…", "Recognize text…", () => void recognize(), !menu.canRecognize),
    ...(!direct ? [row("edit-card", "编辑关联卡片…", "Edit linked card…", menu.editCard)] : [
      row("definition", "查找释义", "Look up definition", () => menu.lookup(moreButton.current?.getBoundingClientRect() ?? null), !text.trim()),
      row("search", "搜索选中文字", "Search selected text", menu.search, !text.trim()),
      ...(translation.available ? [row("translate", "翻译选中文字", "Translate selected text", () => void translation.present(text, moreButton.current?.getBoundingClientRect() ?? null), !text.trim() || translation.pending)] : []),
    ]),
    row("speak", "朗读选中文字", "Read selected text aloud", menu.speak, !text.trim() || !menu.canSpeak),
    row("research", "打开研究视图", "Open research view", menu.research, !text.trim()),
    ...(menu.extras ?? []),
  ];
  const finalActions = [
    ...(excerpt ? [{ ...row("delete", "删除摘录", "Delete excerpt", onRemove), destructive: true }] : []),
    row("clear", "清除选区", "Clear selection", onClose),
  ];

  return <div className="ar-excerpt-content" data-existing={Boolean(excerpt)} data-headless={store.headlessHost || undefined}>
    <div className="ar-hud-primary" role="toolbar" aria-label={t("摘录操作", "Excerpt actions")}>
      {action("copy", t("复制", "Copy"), <Copy size={18} strokeWidth={1.5}/>, onCopy)}
      {action("excerpt", t("摘录", "Save excerpt"), <ReaderGlyph kind={direct ? "highlighter" : "childMap"} size={18}/>, onExcerpt)}
      {action("extend", pdf ? t("留白", "Extend note") : t("边距", "Margin"), <PanelRight size={18} strokeWidth={1.5}/>, onExtend)}
      {action("comment", t("评论", "Comment"), <MessageSquare size={18} strokeWidth={1.5}/>, () => void toggleComposer())}
      <button type="button" data-excerpt-action="palette" aria-expanded={fullPalette} aria-label={t("色板", "Colors")} title={fullPalette ? t("收起 16 色摘录色板", "Collapse the 16-color excerpt palette") : t("展开 16 色摘录色板", "Expand the 16-color excerpt palette")} disabled={busy} onClick={onPalette}>
        <ExcerptUtilityGlyph kind={fullPalette ? "chevron" : "palette"}/>
      </button>
      {[0, 1, 2, 3].map(index => swatch(index))}
      {excerpt && <button type="button" className="ar-hud-delete" data-excerpt-action="delete" aria-label={t("删除摘录", "Delete excerpt")} title={t("删除摘录", "Delete excerpt")} disabled={busy} onClick={onRemove}><ReaderGlyph kind="trash" size={16.5}/></button>}
      <button ref={moreButton} type="button" data-excerpt-action="overflow" data-control-id="reader.excerpt.more" aria-haspopup="menu"
        aria-expanded={more} aria-controls={more ? menuID : undefined} aria-label={t("更多摘录操作", "More excerpt actions")} title={t("更多摘录操作", "More excerpt actions")} disabled={busy} onClick={onMore}>
        <ExcerptUtilityGlyph kind="more"/>
      </button>
    </div>
    {fullPalette && <div className="ar-hud-palette">
      <div className="ar-hud-colors" data-excerpt-palette="true">{HIGHLIGHT_PALETTE.map(sw => swatch(sw.index, true))}</div>
      <div className="ar-hud-fill-style"><span>{t("样式", "Style")}</span>{(["borderAndFill", "fillOnly", "borderOnly"] as const).map((style, index) =>
        <button key={style} type="button" disabled={busy} aria-label={t(["边框与填充", "仅填充", "仅边框"][index], ["Border and fill", "Fill only", "Border only"][index])}
          aria-pressed={(store.settings["excerpt.fill-style"] ?? "borderAndFill") === style} onClick={() => void store.setSetting("excerpt.fill-style", style)}>
          <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true"><rect x="3" y="4" width="14" height="12" rx="1" stroke={style === "fillOnly" ? "none" : "currentColor"}
            strokeWidth="1.5" fill={style === "borderOnly" ? "none" : "currentColor"} fillOpacity=".25"/></svg>
        </button>)}</div>
    </div>}
    {composer && <div className="ar-hud-composer">
      <form onSubmit={event => { event.preventDefault(); void saveComment(); }}>
        <input autoFocus readOnly={busy} value={comment} aria-label={t("摘录评论", "Excerpt comment")} placeholder={direct ? t("文档备注…", "Document note…") : t("添加批注（支持 Markdown / $公式$）…", "Add a comment…")} onChange={event => setComment(event.target.value)}/>
        <input className="ar-hud-tag" readOnly={busy} value={tags} aria-label={t("摘录标签", "Excerpt tags")} placeholder={t("#标签", "#tags")} onChange={event => setTags(event.target.value)}/>
        <button type="submit" disabled={busy || !commentDirty}>{t("保存", "Save")}</button>
      </form>
      {text.trim() && <form onSubmit={event => { event.preventDefault(); void saveCloze(); }}>
        <input readOnly={busy} value={word} aria-label={t("填空关键词", "Cloze keyword")} placeholder={t("填空关键词（留空则整段设为填空）", "Cloze keyword, or the whole excerpt")} onChange={event => setWord(event.target.value)}/>
        <input className="ar-hud-tag" readOnly={busy} value={hint} aria-label={t("填空提示词", "Cloze hint")} placeholder={t("提示词", "Hint")} onChange={event => setHint(event.target.value)}/>
        <button type="submit" disabled={busy}>{t("设为填空", "Make cloze")}</button>
      </form>}
    </div>}
    {textPanel && <div className="ar-hud-text-panel">
      <header><strong>{textPanel.title}</strong><button type="button" disabled={busy} aria-label={t("关闭", "Close")} onClick={() => void closeTextPanel()}><X size={13}/></button></header>
      <form onSubmit={event => { event.preventDefault(); void saveRecognizedText(textPanel.value); }}>
        <textarea autoFocus readOnly={busy} aria-label={textPanel.title} value={textPanel.value} onChange={event => setTextPanel({ ...textPanel, value: event.target.value })}/>
        <button type="submit" disabled={busy || !textPanel.value.trim()}>{t("保存识别文字", "Save recognized text")}</button>
      </form>
    </div>}
    {more && <ReaderExcerptMenu id={menuID} anchor={moreButton} existing={Boolean(excerpt)} beforeMargin={beforeMargin} afterMargin={afterMargin}
      finalActions={finalActions} margin={menu.margin} onMargin={menu.setMargin} busy={busy} onClose={onDismissMore}/>}
    {translation.offline && <Suspense fallback={null}>
      <ReaderTranslationPanel {...translation.offline} onDismiss={translation.close}/>
    </Suspense>}
    <blockquote className="ar-excerpt-description">{text}</blockquote>
  </div>;
});
