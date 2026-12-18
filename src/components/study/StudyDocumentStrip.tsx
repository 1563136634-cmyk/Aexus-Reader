import { useEffect, useRef, useState, type ReactNode } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import { api } from "../../api/tauri";
import { exportFilename } from "../../api/studyExport";
import { useText } from "../../store/i18n";
import { canUseNativeContextMenu, showNativeContextMenu } from "../../api/nativeContextMenu";
import { displayForFormat, persistReaderDisplay } from "../reader/readerDisplay";
import { adoptCommittedStudy, useAexusStore } from "../../store/useAexusStore";
import { dispatchLiveCommand } from "../../store/liveCommands";
import type { AexusDocument, StudySet } from "../../types/aexus";
import { isDarkTheme } from "../../types/themePresets";
import type { DirectReaderActions } from "../reader/DocumentReaderPane";
import { DocumentCover } from "../library/ShelfItem";
import { ReaderGlyph, type ReaderGlyphKind } from "../common/ReaderGlyph";
import { shortcutKeyLabel } from "../common/ShortcutCatalog";
import { Popup } from "./StudyControls";
import { ReaderPopoverMenu } from "./StudyPopoverPanels";

type Pair = NonNullable<StudySet["attachedNotebooks"]>[number];

export function DocumentTabPreview({ document }: { document: AexusDocument }) {
  const theme = useAexusStore(state => state.theme);
  const dark = isDarkTheme(theme);
  return <span className="study-tab-preview" aria-hidden="true">
    {dark ? <span className="study-tab-preview-lines"><i/><i/><i/></span> : <DocumentCover doc={document}/>}
  </span>;
}

function AttachedNotebookControl({ document, study, referenceID, onShow, onClose }: {
  document: AexusDocument; study: StudySet; referenceID: string | null;
  onShow: (source: string, notebook: string) => void; onClose: () => void;
}) {
  const t = useText(), trigger = useRef<HTMLButtonElement>(null), alive = useRef(true);
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const [unlink, setUnlink] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const pair = study.attachedNotebooks?.find(pair => pair.sourceDocumentID === document.id || pair.notebookDocumentID === document.id);
  const otherID = pair && (pair.sourceDocumentID === document.id ? pair.notebookDocumentID : pair.sourceDocumentID);
  const label = t("附属笔记本", "Attached notebook");
  useEffect(() => {alive.current = true; return () => {alive.current = false;};}, []);
  async function perform(work: () => Promise<void>) {
    if (busy) return;
    setBusy(true); setError("");
    try { await work(); if (alive.current) {setAnchor(null); setUnlink(false);} }
    catch (reason) { if (alive.current) setError(String(reason)); }
    finally { if (alive.current) setBusy(false); }
  }
  async function refresh(next: StudySet, open: boolean) {
    const store = useAexusStore.getState();
    if (!adoptCommittedStudy(next, store.dbPath)) await store.refreshLibrary();
    if (open && alive.current) {
      const attached = next.attachedNotebooks?.find(item => item.sourceDocumentID === document.id || item.notebookDocumentID === document.id);
      if (attached) onShow(attached.sourceDocumentID, attached.notebookDocumentID);
    }
  }
  async function bind() {
    if (!referenceID) return;
    const position = async (documentID: string) => {
      const result = await dispatchLiveCommand({id: crypto.randomUUID(), command: "reader.viewport",
        args: {}, studySetID: study.id, documentID});
      const value = result.viewport as {documentID?: string; pageIndex?: number} | undefined;
      if (value?.documentID !== documentID || !Number.isSafeInteger(value.pageIndex)) throw new Error(t("无法读取对应书页", "Page position unavailable"));
      return value.pageIndex!;
    };
    const sourcePage = await position(document.id), notebookPage = await position(referenceID);
    const bound: Pair = {sourceDocumentID: document.id, notebookDocumentID: referenceID, pageOffset: sourcePage - notebookPage};
    await refresh(await api.bindAttachedNotebook(study.id, bound), true);
  }
  async function exportPdf(attached: Pair) {
    const notebook = useAexusStore.getState().documents.find(doc => doc.id === attached.notebookDocumentID);
    if (!notebook) throw new Error(t("笔记本已不可用", "Notebook is unavailable"));
    const outputPath = await save({defaultPath: exportFilename(notebook.title, "pdf"), filters: [{name:"PDF",extensions:["pdf"]}]});
    if (outputPath) {
      await api.exportDocumentPdf({studySetId: study.id, documentId: notebook.id, outputPath,
        options:{mode:"flattened",pages:"all",marginColumn:false,includeExcerpts:true,includeAnnotations:true,includePopupNotes:true}});
      useAexusStore.getState().showToast(t("笔记本 PDF 已导出", "Notebook PDF exported"));
    }
  }
  const reference = useAexusStore(state => state.documents.find(doc => doc.id === referenceID));
  return <>
    <button type="button" ref={trigger} title={label} aria-label={label} data-control-id="study.docStrip.attachedNotebook"
      className="study-control study-menu-trigger" aria-haspopup="dialog" aria-expanded={!!anchor} disabled={busy}
      onClick={() => {setError(""); setUnlink(false); setAnchor(anchor ? null : trigger.current!.getBoundingClientRect());}}>
      <ReaderGlyph kind="notebook" size={17}/>
    </button>
    {anchor && <Popup className="sp-popover" anchor={anchor} trigger={trigger.current} close={() => {if (!busy) setAnchor(null);}} label={unlink ? t("解除附属关系", "Unlink notebook") : label}>
      <ReaderPopoverMenu
        minWidth={210}
        onClose={() => { if (!busy) setAnchor(null); }}
        sections={unlink && pair ? [{
          id: "unlink",
          title: t("解除附属关系", "Unlink notebook"),
          items: [
            { id: "keep", title: t("解除并保留笔记本", "Unlink and keep notebook"), icon: "notebook", disabled: busy, keepOpen: true, onClick: () => void perform(async () => { await refresh(await api.unbindAttachedNotebook(study.id, pair, false), false); if (referenceID === otherID) onClose(); }) },
            { id: "trash", title: t("解除并移入回收站", "Unlink and move to Trash"), icon: "trash", destructive: true, disabled: busy, keepOpen: true, onClick: () => void perform(async () => { await refresh(await api.unbindAttachedNotebook(study.id, pair, true), false); if (referenceID === otherID) onClose(); }) },
            { id: "cancel", title: t("取消", "Cancel"), disabled: busy, keepOpen: true, onClick: () => setUnlink(false) },
          ],
        }] : pair ? [{
          id: "attached",
          title: t("附属笔记本", "Attached notebook"),
          items: [
            { id: "toggle", title: referenceID === otherID ? t("关闭附属笔记本", "Close attached notebook") : t("打开附属笔记本", "Open attached notebook"), icon: "notebook", disabled: busy, onClick: () => { if (referenceID === otherID) onClose(); else onShow(pair.sourceDocumentID, pair.notebookDocumentID); } },
            { id: "export", title: t("导出笔记本 PDF…", "Export notebook PDF…"), icon: "singleDocument", disabled: busy, keepOpen: true, onClick: () => void perform(() => exportPdf(pair)) },
          ],
        }, {
          id: "danger",
          items: [
            { id: "unlink-open", title: t("解除附属关系…", "Unlink notebook…"), icon: "trash", destructive: true, disabled: busy, keepOpen: true, onClick: () => setUnlink(true) },
          ],
        }] : [{
          id: "create",
          title: t("附属笔记本", "Attached notebook"),
          items: [
            { id: "new", title: t("新建附属笔记本", "New attached notebook"), icon: "plus", disabled: busy, keepOpen: true, onClick: () => void perform(async () => refresh(await api.createAttachedNotebook(study.id, document.id), true)) },
            ...(reference?.format === "pdf" ? [{ id: "bind", title: t("保存当前对照为附属笔记本", "Save comparison as attached notebook"), icon: "notebook" as const, disabled: busy, keepOpen: true, onClick: () => void perform(bind) }] : []),
          ],
        }]}
      />
      {busy && <p role="status" style={{ padding: "4px 10px" }}>{t("正在处理…", "Working…")}</p>}
      {error && <p role="alert" style={{ padding: "4px 10px" }}>{error}</p>}
    </Popup>}
  </>;
}

export function StudyDocumentStrip({ document, study, tabs, extra, actions, referenceID, toggleComparison, onShowNotebook, closeComparison }: {
  document: AexusDocument; study: StudySet; tabs: ReactNode; extra: ReactNode; actions: DirectReaderActions;
  referenceID: string | null; toggleComparison: () => void;
  onShowNotebook: (source: string, notebook: string) => void; closeComparison: () => void;
}) {
  const t = useText(), finder = useRef<HTMLButtonElement>(null);
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const tabEntries: Array<[string, string, number, ReaderGlyphKind]> = [
    ["目录", "Contents", 0, "contents"],
    ["缩略图", "Thumbnails", 5, "grid"],
    ["书签", "Bookmarks", 1, "bookmark"],
    ["标注", "Annotations", 3, "pen"],
    ["摘录卡片", "Excerpt cards", 2, "outline"],
    ...(document.format === "pdf" ? [["折叠", "Folds", 4, "sidebar"] as [string, string, number, ReaderGlyphKind]] : []),
  ];
  const compareLabel = referenceID ? t("关闭双文对照","Close comparison") : t("开启双文对照","Compare documents");
  return <>
    <button type="button" className="study-control" title={compareLabel} aria-label={compareLabel} data-control-id="study.docStrip.readingMode"
      aria-pressed={!!referenceID} onClick={toggleComparison} onContextMenu={event => {
        event.preventDefault();
        if (!canUseNativeContextMenu()) { actions.toggleDisplay(); return; }
        const st = useAexusStore.getState();
        const stored = st.settings["reader.display-mode"] ?? st.settings["reader.display_mode"];
        const cur = displayForFormat(document.format, stored);
        const supportsPaged = document.format === "pdf" || document.format === "epub" || document.format === "markdown";
        const supportsSpread = document.format === "pdf" || document.format === "epub";
        void showNativeContextMenu([
          { kind: "item", id: "continuous", label: t("竖向阅读", "Vertical Scroll"), checked: supportsPaged && cur === "continuous", enabled: supportsPaged },
          { kind: "item", id: "single", label: t("翻页阅读", "Single Page"), checked: supportsPaged && cur === "single", enabled: supportsPaged },
          { kind: "item", id: "spread", label: t("双页模式", "Two-Page Spread"), checked: supportsSpread && cur === "spread", enabled: supportsSpread },
          { kind: "separator" },
          { kind: "item", id: "compare", label: compareLabel },
        ], null).then(res => {
          if (!res.handled || !res.selectedId) return;
          if (res.selectedId === "compare") toggleComparison();
          else if (res.selectedId === "continuous" || res.selectedId === "single" || res.selectedId === "spread") {
            void persistReaderDisplay(res.selectedId).catch(err => st.showToast(String(err)));
          }
        });
      }}>
      <ReaderGlyph kind="compare" size={18}/>
    </button>
    {document.format === "pdf" && <AttachedNotebookControl key={document.id} document={document} study={study} referenceID={referenceID}
      onShow={onShowNotebook} onClose={closeComparison}/>}
    <div className="ar-reader-tabs">{tabs}</div>
    {extra}
    {document.format !== "media" && <>
      <button type="button" className="study-control" title={t("文档导航","Document navigator")} aria-label={t("文档导航","Document navigator")}
        data-control-id="study.docStrip.tocToggle" aria-expanded={actions.navigatorOpen} aria-pressed={actions.navigatorOpen} onClick={actions.toggleNavigator}>
        <ReaderGlyph kind="sidebar" size={18}/>
      </button>
      <button type="button" ref={finder} className="study-control study-finder-menu study-menu-trigger"
        title={t("选择页面查找器内容","Choose navigator content")} aria-label={t("选择页面查找器内容","Choose navigator content")}
        data-control-id="study.docStrip.finderMenu" aria-haspopup="dialog" aria-expanded={!!anchor}
        onClick={() => setAnchor(anchor ? null : finder.current!.getBoundingClientRect())}>
        <svg width="8" height="8" viewBox="0 0 8 8" fill="none" stroke="currentColor" strokeWidth="1.15" strokeLinecap="round" strokeLinejoin="round"><path d="M1.6 2.736L4 5.168L6.4 2.736"/></svg>
      </button>
      {anchor && <Popup className="sp-popover" anchor={anchor} trigger={finder.current} close={() => setAnchor(null)} label={t("页面查找器","Page finder")}>
        <ReaderPopoverMenu
          minWidth={208}
          onClose={() => setAnchor(null)}
          sections={[
            {
              id: "finder-tabs",
              title: t("书页查找器", "Page Finder"),
              items: tabEntries.map(([zh, en, idx, icon]) => ({
                id: "tab-" + idx,
                title: t(zh, en),
                icon,
                selected: actions.navigatorOpen && actions.navigatorTab === idx,
                onClick: () => actions.selectNavigatorTab(idx),
              })),
            },
            {
              id: "finder-actions",
              title: t("阅读控制", "Reader Controls"),
              items: [
                {
                  id: "toggle-nav",
                  title: actions.navigatorOpen ? t("隐藏页面查找器", "Hide page finder") : t("显示页面查找器", "Show page finder"),
                  icon: "sidebar",
                  shortcut: shortcutKeyLabel("Mod+0", useAexusStore.getState().platform === "macos"),
                  onClick: actions.toggleNavigator,
                },
                {
                  id: "display",
                  title: t("阅读显示与外观", "Reader display"),
                  icon: "appearance",
                  onClick: actions.toggleDisplay,
                },
                {
                  id: "jump",
                  title: t("跳转到页码…", "Go to page…"),
                  icon: "jumpSource",
                  shortcut: shortcutKeyLabel("Mod+G", useAexusStore.getState().platform === "macos"),
                  onClick: actions.openPageJump,
                },
              ],
            },
          ]}
        />
      </Popup>}
    </>}
  </>;
}
