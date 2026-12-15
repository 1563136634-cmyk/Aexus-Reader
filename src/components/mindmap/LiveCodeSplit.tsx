import { forwardRef, useContext, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { graphBranchExportSheet } from "./GraphNodeActionPlans";
import { entries } from "./workbookEditing";
import { api } from "../../api/tauri";
import { useText } from "../../store/i18n";
import { StandaloneOwnerContext } from "../../store/standaloneOwner";
export { hasLiveCodeDraft } from "./LiveCodeDrafts";
import type { WorkbookSession } from "./WorkbookSession";
import type { Sheet, Workbook } from "../../types/aexus";
import { pdfMap, pdfWorkbook, pngMap, pngWorkbook, saveOutput, stripSvgBackground, svgWorkbook } from "./LiveCodeExport";
import { LiveCodeEditor, type CodeLanguage } from "./LiveCodeEditor";
import { liveCodeError } from "./LiveCodeEditorState";
import { useLiveCodeEditor, type CanonicalSheetPublication, type LiveCodeHandle } from "./useLiveCodeEditor";
export type { CanonicalSheetPublication, LiveCodeHandle } from "./useLiveCodeEditor";
import "./LiveCode.css";

type MapFormat = "xmind" | "svg" | "png" | "pdf";
type ExportScope = "sheet" | "branch" | "workbook";
interface Props {
  sheet: Sheet;
  workbook: Workbook;
  selectedTopicId?: string | null;
  studyStorage?: WorkbookSession;
  canonicalSheet?: CanonicalSheetPublication;
  onHistory(redo: boolean): void | Promise<void>;
  onSheetFromCode(next: Sheet, base: Sheet, typingGroup: symbol | null): void | Promise<void>;
  onToggleInspector(): void;
}
type Template = Awaited<ReturnType<typeof api.getLiveCodeTemplates>>["templates"][number];
type Menu = "examples" | "diagnostics" | "copy" | "export";

type ToolbarIcon = "open" | "copy" | "image" | "export" | "down" | "check";

function CodeIcon({name}: {name: ToolbarIcon}) {
  const shape = {
    open: <path d="M2.4 15.9V4.1h5.5L10 6.2h6.8v2.4 M2.4 15.9l2.9-7.3h12.8l-2.7 7.3z"/>,
    copy: <><rect x="5.3" y="2.5" width="11.8" height="12.8" rx="1.6"/><path d="M2.9 5.5v12.1H14"/></>,
    image: <><rect x="5.2" y="2.8" width="12.2" height="11.6" rx="1.8"/><circle cx="9" cy="6.4" r="1.15"/><path d="m6 12.8 3.6-3.4 2.4 2 2.6-2.6 2.2 2.2 M2.8 6.2v11h11"/></>,
    export: <path d="M5.8 8.6h-2v8.6h12.4V8.6h-2 M10 12.2V2.3L6.4 5.9 M10 2.3l3.6 3.6"/>,
    down: <path d="m5.3 7.4 4.7 4.7 4.7-4.7"/>,
    check: <path d="m5.6 10.1 3 3 6.2-6.2"/>
  }[name];
  const size = name === "down" ? 9 : 13;
  return <svg className="lc-code-icon" aria-hidden="true" width={size} height={size} viewBox="0 0 20 20"
    fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">{shape}</svg>;
}

export const LiveCodeSplit = forwardRef<LiveCodeHandle, Props>(function LiveCodeSplit(props, ref) {
  const { sheet } = props;
  const owner = useContext(StandaloneOwnerContext);
  const [templates, setTemplates] = useState<Template[] | null>(null);
  const [templateError, setTemplateError] = useState("");
  const [menu, setMenu] = useState<Menu | null>(null);
  const [copied, setCopied] = useState(false);
  const [exportScope, setExportScope] = useState<ExportScope>("sheet");
  const [pngScale, setPngScale] = useState<1 | 2 | 3>(2);
  const [pngTransparent, setPngTransparent] = useState(false);
  const [fraction, setFraction] = useState(42);
  const panel = useRef<HTMLElement>(null);
  const [width, setWidth] = useState(326);
  const topicCount = useMemo(() => entries(sheet).length, [sheet]);
  useLayoutEffect(() => {
    const el = panel.current;
    if (!el) return;
    const measure = () => setWidth(el.getBoundingClientRect().width);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const file = useRef<HTMLInputElement>(null);
  const drag = useRef<{x: number; width: number; parent: number} | null>(null);
  const copyTimer = useRef<number | undefined>(undefined);
  const t = useText();
  const editor = useLiveCodeEditor({
    studyStorage: props.studyStorage, sheet, workbook: props.workbook, canonicalSheet: props.canonicalSheet, onSheetFromCode: props.onSheetFromCode, owner, panel,
    onDiagnosticsChange: open => setMenu(open ? "diagnostics" : null),
  });
  const {
    text, language, status, issues, conflict, hasDraft, ownsInput, isMounted, tracked,
    snapshot, readSource, setChoosingFile, reportIssue, edit, flush, changeLanguage,
    onComposition, discardTextDraft, retry, loadFile, applyExplicitSource,
  } = editor;
  useImperativeHandle(ref, () => editor.handle);
  useLayoutEffect(() => () => window.clearTimeout(copyTimer.current), []);

  function loadTemplates() {
    setTemplates(null);
    setTemplateError("");
    tracked(() => api.getLiveCodeTemplates()).then(result => {
      if (ownsInput()) setTemplates(result.templates);
    }).catch(error => { if (ownsInput()) setTemplateError(liveCodeError(error)); });
  }
  useEffect(() => { loadTemplates(); }, []);
  useEffect(() => {
    if (!menu) return;
    const dismiss = (event: PointerEvent) => {
      if (!ownsInput()) return;
      if (!(event.target instanceof Element) || !panel.current?.contains(event.target) || !event.target.closest(".lc-menu-anchor")) setMenu(null);
    };
    const escape = (event: globalThis.KeyboardEvent) => {
      if (!ownsInput() || event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") { event.stopPropagation(); setMenu(null); }
    };
    document.addEventListener("pointerdown", dismiss, true);
    document.addEventListener("keydown", escape, true);
    return () => {
      document.removeEventListener("pointerdown", dismiss, true);
      document.removeEventListener("keydown", escape, true);
    };
  }, [menu,owner]);

  function action(fn: () => void | Promise<unknown>) {
    if (!ownsInput()) return;
    setMenu(null);
    void tracked(fn).catch(error => {
      if (isMounted() && ownsInput()) { reportIssue(error); setMenu("diagnostics"); }
    });
  }
  function branchSheet(base: Sheet): Sheet | null {
    const targetId = props.selectedTopicId;
    if (!targetId || targetId === base.root.id) return null;
    try { return graphBranchExportSheet(base, targetId); } catch { return null; }
  }
  async function encode(format: "svg" | "xmind", workbook: Workbook, sheetId: string) {
    return api.encodeMindmapFile(workbook, sheetId, format, false);
  }
  function requireImageClipboard() {
    if (typeof ClipboardItem === "undefined" || !navigator.clipboard?.write) {
      throw new Error(t("当前窗口无法写入图像剪贴板。请使用导出菜单保存文件。","Image clipboard access is unavailable. Save a file from the Export menu."));
    }
  }
  function copyImage(transparent: boolean) {
    // WebKit requires that write() itself begins in the click gesture. The image may resolve later.
    requireImageClipboard();
    const blob = snapshot().then(s => pngMap(s.sheet, s.host, transparent, s.workbook.resources, pngScale));
    return navigator.clipboard.write([new ClipboardItem({"image/png":blob})]);
  }
  function copySvg() {
    requireImageClipboard();
    const svg = snapshot().then(s => encode("svg", s.workbook, s.sheet.id));
    const content: Record<string,Promise<Blob>> = {"text/plain":svg.then(text => new Blob([text],{type:"text/plain"}))};
    if (typeof ClipboardItem.supports === "function" && ClipboardItem.supports("image/svg+xml")) {
      content["image/svg+xml"] = svg.then(text => new Blob([text],{type:"image/svg+xml"}));
    }
    return navigator.clipboard.write([new ClipboardItem(content)]);
  }
  async function exportMap(kind: MapFormat) {
    const state = await snapshot();
    const effectiveScope: ExportScope = exportScope === "branch" && !branchSheet(state.sheet) ? "sheet" : exportScope;
    if (kind === "xmind") {
      const targetSheet = effectiveScope === "branch" ? branchSheet(state.sheet)! : state.sheet;
      const targetBook: Workbook = effectiveScope === "workbook"
        ? state.workbook
        : { ...state.workbook, sheets: [targetSheet] };
      const workbookTitle = typeof state.workbook.metadata.title === "string" && state.workbook.metadata.title.trim() ? state.workbook.metadata.title : state.sheet.title;
      await saveOutput(effectiveScope === "workbook" ? workbookTitle : targetSheet.title, "xmind", async () => {
        const binary = atob(await encode("xmind", targetBook, targetSheet.id));
        const bytes = Uint8Array.from(binary, ch => ch.charCodeAt(0));
        return new Blob([bytes], { type: "application/vnd.xmind.workbook" });
      });
      return;
    }
    const targets = effectiveScope === "workbook"
      ? state.workbook.sheets
      : [effectiveScope === "branch" ? branchSheet(state.sheet)! : state.sheet];
    const workbookTitle = typeof state.workbook.metadata.title === "string" && state.workbook.metadata.title.trim() ? state.workbook.metadata.title : state.sheet.title;
    const filename = effectiveScope === "workbook" ? workbookTitle : targets[0].title;
    await saveOutput(filename, kind, async () => {
      switch (kind) {
        case "pdf":
          return targets.length > 1
            ? pdfWorkbook(targets, state.host, state.workbook.resources)
            : pdfMap(targets[0], state.host, state.workbook.resources);
        case "png":
          return targets.length > 1
            ? pngWorkbook(targets, state.host, pngTransparent, state.workbook.resources, pngScale)
            : pngMap(targets[0], state.host, pngTransparent, state.workbook.resources, pngScale);
        case "svg": {
          if (targets.length <= 1) {
            const targetBook: Workbook = effectiveScope === "branch" ? { ...state.workbook, sheets: [targets[0]] } : state.workbook;
            const raw = await encode("svg", targetBook, targets[0].id);
            return pngTransparent ? stripSvgBackground(raw) : raw;
          }
          const svgs = await Promise.all(targets.map(s => encode("svg", state.workbook, s.id)));
          return svgWorkbook(svgs, pngTransparent);
        }
      }
    });
  }
  async function copy(lang: CodeLanguage = readSource().language) {
    const current = readSource();
    if (lang === current.language) await navigator.clipboard.writeText(current.text);
    else {
      const converted = snapshot().then(s => api.serializeMindmapCode(s.sheet, lang));
      if (typeof ClipboardItem === "undefined" || !navigator.clipboard?.write) {
        const value = await converted;
        if (ownsInput()) await navigator.clipboard.writeText(value);
      }
      else await navigator.clipboard.write([new ClipboardItem({"text/plain": converted.then(value => new Blob([value],{type:"text/plain"}))})]);
    }
    if (!isMounted() || !ownsInput()) return;
    setCopied(true);
    window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopied(false), 1600);
  }
  useLayoutEffect(() => {
    const el = file.current;
    if (!el) return;
    const cancel = () => { setChoosingFile(false); };
    el.addEventListener("cancel", cancel);
    return () => el.removeEventListener("cancel", cancel);
  }, []);

  function chooseFile() {
    const el = file.current;
    if (!el || !ownsInput()) return;
    setChoosingFile(true);
    try { el.click(); } catch (error) { setChoosingFile(false); throw error; }
  }
  const toggle = (target: Menu) => setMenu(old => old === target ? null : target);
  const compactHeader = width < 470, narrowHeader = width < 370, ultraNarrowHeader = width < 315;
  const compactFooter = width < 420, narrowFooter = width < 330, ultraNarrowFooter = width < 295;
  const syncWord = {ok:t("已同步","Synced"), loading:t("读取中…","Loading…"),
    dirty:t("同步中…","Syncing…"), error:t("未同步","Unsynced")}[status];
  const topicsLabel = topicCount + t(" 个主题", topicCount === 1 ? " topic" : " topics");
  const fullStatus = issues.length ? String(issues.length) + t(" 项提示",issues.length === 1 ? " issue" : " issues") : topicsLabel + " · " + syncWord;
  const displayedStatus = issues.length ? (narrowHeader ? String(issues.length) : fullStatus)
    : ultraNarrowHeader ? "" : t(syncWord, narrowHeader ? String(topicCount) : compactHeader ? topicsLabel : fullStatus);
  const resize = (width: number, parent: number) => {
    if (parent > 0) setFraction(Math.max(Math.min(48, 28000 / parent), Math.min(65, width * 100 / parent)));
  };
  const extension = readSource().language === "markdown" ? "md" : "mmd";
  async function saveRawDraft() {
    const source = readSource();
    const ext = source.language === "markdown" ? "md" : "mmd";
    return saveOutput(sheet.title, ext, async () => source.text);
  }
  async function saveCode() {
    const source = readSource();
    const ext = source.language === "markdown" ? "md" : "mmd";
    if (exportScope === "workbook" && props.workbook.sheets.length > 1) {
      const state = await snapshot();
      const parts = await Promise.all(state.workbook.sheets.map(s => api.serializeMindmapCode(s, source.language)));
      const workbookTitle = typeof state.workbook.metadata.title === "string" && state.workbook.metadata.title.trim() ? state.workbook.metadata.title : sheet.title;
      return saveOutput(workbookTitle, ext, async () => parts.join("\n\n---\n\n"));
    }
    if (exportScope === "branch") {
      const state = await snapshot();
      const branch = branchSheet(state.sheet);
      if (branch) {
        const text = await api.serializeMindmapCode(branch, source.language);
        return saveOutput(branch.title, ext, async () => text);
      }
    }
    return saveOutput(sheet.title, ext, async () => source.text);
  }
  return <section className="lc-pane" ref={panel} data-map-language={language} data-map-code-state={status === "ok" ? "ready" : status} style={{"--lc-pane-width": fraction + "%"} as CSSProperties} aria-label={t("脑图实时代码", "Live mind map code")}>
    <header className="lc-toolbar">
      <div className="lc-segment" role="group" aria-label={t("代码语言", "Code language")}>
        {(["markdown","mermaid"] as const).map(lang => <button key={lang} type="button" aria-pressed={lang === language}
          title={lang === "markdown" ? "Markdown" : "Mermaid"} onClick={() => action(() => changeLanguage(lang))}>
          {lang === "markdown" ? (compactHeader ? "MD" : "Markdown") : (narrowHeader ? "MMD" : "Mermaid")}</button>)}
      </div>
      <div className="lc-menu-anchor"><button type="button" aria-expanded={menu === "examples"} onClick={() => toggle("examples")}>{t("示例", "Examples")}<CodeIcon name="down"/></button>
        {menu === "examples" && <div className="lc-menu">
          {templateError ? <><span>{templateError}</span><button onClick={loadTemplates}>{t("重试", "Retry")}</button></> : templates === null ?
            <span>{t("正在读取示例…", "Loading examples…")}</span> : templates.length === 0 ?
            <span>{t("暂无可用示例", "No examples available")}</span> : templates.map(t => <button key={t.id} onClick={() => action(async () => {
              await applyExplicitSource(t.code,t.format);
            })}>{t.name}</button>)}
        </div>}
      </div>
      <button type="button" title={t("打开 Markdown 或 Mermaid 文件", "Open a Markdown or Mermaid file")} aria-label={t("打开代码文件", "Open code file")} onClick={chooseFile}><CodeIcon name="open"/>{!narrowHeader && <span>{compactHeader ? t("打开","Open") : t("打开…","Open…")}</span>}</button>
      <input ref={file} hidden type="file" accept=".md,.markdown,.mmd,.mermaid,.txt" onChange={e => {
        setChoosingFile(false);
        const entry = e.currentTarget.files?.[0]; e.currentTarget.value = ""; if (entry) action(() => loadFile(entry));
      }}/>
      <div className="lc-spacer"/>
      <div className="lc-menu-anchor">
        <button className={"lc-status " + (issues.length || status === "error" ? "lc-alert" : status === "ok" ? "lc-ok" : "")}
          type="button" disabled={!issues.length} title={fullStatus} aria-label={fullStatus} aria-live="polite"
          onClick={() => { if (issues.length) toggle("diagnostics"); }}>
          <i/>{displayedStatus && <span>{displayedStatus}</span>}</button>
        {menu === "diagnostics" && <div className="lc-menu lc-right lc-diagnostics" role="status">
          <strong>{t("实时代码诊断", "Live code diagnostics")}</strong>{issues.map((message, i) => {
            const match = message.match(/^(?:line\s*|L|第\s*)(\d+)(?:\s*行)?[:：\s]+(.*)$/i);
            return <p key={i} className="lc-diag-row">{match ? <><kbd className="lc-diag-line">L{match[1]}</kbd><span>{match[2]}</span></> : message}</p>;
          })}
          {conflict && <><button onClick={() => action(() => flush(true))}>{t("使用代码草稿", "Keep code draft")}</button><button onClick={() => action(() => discardTextDraft(true))}>{t("使用当前画布", "Use current canvas")}</button></>}
          {!conflict && status === "error" && hasDraft && <>
            <button onClick={() => action(saveRawDraft)}>{t("另存完整草稿…","Save entire draft…")}</button>
            <button onClick={() => action(() => discardTextDraft(true))}>{t("放弃草稿并还原画布代码","Discard draft and restore canvas code")}</button>
          </>}
          {!conflict && <button onClick={() => action(retry)}>{t("重新同步", "Retry sync")}</button>}
        </div>}
      </div>
    </header>
    <LiveCodeEditor value={text} language={language} disabled={status === "loading"} onEdit={edit}
      onHistory={redo => action(() => props.onHistory(redo))}
      onComposition={onComposition} onCommit={() => { void flush(); }}/>
    <footer className="lc-toolbar lc-footer">
      <button type="button" className={copied ? "lc-copied" : undefined} title={t("复制当前代码", "Copy code")} onClick={() => action(() => copy())}><CodeIcon name={copied ? "check" : "copy"}/>{!ultraNarrowFooter && <span>{copied ? t("已复制", "Copied") : compactFooter ? t("复制", "Copy") : t("复制代码","Copy Code")}</span>}</button>
      <button type="button" className="lc-png" title={t("复制 PNG 图片", "Copy PNG image")} onClick={() => action(() => copyImage(false))}><CodeIcon name="image"/>{narrowFooter ? "PNG" : compactFooter ? t("图片","Image") : t("复制图片","Copy Image")}</button>
      <div className="lc-menu-anchor"><button type="button" aria-expanded={menu === "copy"} onClick={() => toggle("copy")}>{narrowFooter ? t("格式","As") : compactFooter ? t("更多","More") : t("复制为","Copy As")}<CodeIcon name="down"/></button>
        {menu === "copy" && <div className="lc-menu lc-up">
          <button onClick={() => action(() => copy("markdown"))}>{t("复制 Markdown", "Copy Markdown")}</button>
          <button onClick={() => action(() => copy("mermaid"))}>{t("复制 Mermaid", "Copy Mermaid")}</button>
          <hr/>
          <button onClick={() => action(() => copyImage(false))}>{t("复制 PNG 图片", "Copy PNG image")}</button>
          <button onClick={() => action(() => copyImage(true))}>{t("复制透明 PNG", "Copy transparent PNG")}</button>
          <button onClick={() => action(copySvg)}>{t("复制 SVG", "Copy SVG")}</button>
        </div>}
      </div>
      <div className="lc-spacer"/>
      <div className="lc-menu-anchor"><button title={t("保存代码或导出脑图", "Save code or export map")} type="button" aria-expanded={menu === "export"} onClick={() => toggle("export")}><CodeIcon name="export"/>{!ultraNarrowFooter && <span>{t("导出", "Export")}</span>}<CodeIcon name="down"/></button>
        {menu === "export" && <div className="lc-menu lc-right lc-up lc-export-menu">
          <span className="lc-menu-heading">{t("导出范围", "Export scope")}</span>
          <div className="lc-menu-row" role="group" aria-label={t("导出范围", "Export scope")}>
            {(() => {
              const canBranch = Boolean(props.selectedTopicId && props.selectedTopicId !== sheet.root.id);
              const effectiveScope = exportScope === "branch" && !canBranch ? "sheet" : exportScope;
              return <>
                <button type="button" aria-pressed={effectiveScope === "sheet"} onClick={() => setExportScope("sheet")}>{t("当前画布", "Sheet")}</button>
                <button type="button" disabled={!canBranch} aria-pressed={effectiveScope === "branch"} onClick={() => setExportScope("branch")}>{t("选中分支", "Branch")}</button>
                <button type="button" aria-pressed={effectiveScope === "workbook"} onClick={() => setExportScope("workbook")}>{t("全部工作表", "All sheets")}</button>
              </>;
            })()}
          </div>
          <span className="lc-menu-heading">{t("PNG 清晰度与背景", "PNG clarity & background")}</span>
          <div className="lc-menu-row" role="group" aria-label={t("PNG 清晰度", "PNG scale")}>
            {([1, 2, 3] as const).map(s => (
              <button key={s} type="button" aria-pressed={pngScale === s} onClick={() => setPngScale(s)}>{s}×</button>
            ))}
            <button type="button" aria-pressed={pngTransparent} onClick={() => setPngTransparent(v => !v)}>{t("透明背景", "Transparent")}</button>
          </div>
          <hr/>
          <button onClick={() => action(saveCode)}>{t("保存当前代码", "Save code")} (.{extension})…</button>
          <hr/>
          {(["xmind","svg","png","pdf"] as const).map(fmt =>
            <button key={fmt} onClick={() => action(() => exportMap(fmt))}>
              {t("导出", "Export")} {fmt.toUpperCase()}{fmt === "png" ? ` (${pngScale}×${pngTransparent ? t(" · 透明", " · transparent") : ""})` : ""}…
            </button>)}
        </div>}
      </div>
    </footer>
    <div role="separator" aria-orientation="vertical" tabIndex={0} aria-label={t("调整代码栏宽度", "Resize code panel")}
      aria-valuenow={Math.round(fraction)} className="lc-divider" onDoubleClick={() => setFraction(42)}
      onPointerDown={e => {
        if (e.button !== 0) return;
        const self = panel.current; if (!self?.parentElement) return;
        e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = {x:e.clientX, width:self.getBoundingClientRect().width, parent:self.parentElement.getBoundingClientRect().width};
      }} onPointerMove={e => {if (drag.current) resize(drag.current.width + e.clientX - drag.current.x, drag.current.parent);}}
      onPointerUp={() => {drag.current = null;}} onPointerCancel={() => {drag.current = null;}} onLostPointerCapture={() => {drag.current = null;}} onKeyDown={e => {
        if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
        const self = panel.current; if (!self?.parentElement) return;
        e.preventDefault(); e.stopPropagation();
        resize(self.getBoundingClientRect().width + (e.key === "ArrowRight" ? 12 : -12), self.parentElement.getBoundingClientRect().width);
      }}/>
  </section>;
});
