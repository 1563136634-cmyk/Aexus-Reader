import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { ArrowUpRight, ChevronDown, ChevronLeft, ChevronRight, Dock, Ellipsis, EyeOff, FilePlus, Hand, Link2, Network, ScanText, SlidersHorizontal, Square, SquareDashed, Workflow } from "lucide-react";
import type { AexusDocument, ReaderToolMode, StudySet } from "../../types/aexus";
import { useReaderOcr } from "./useReaderOcr";
import { selectPenSettings } from "./readerSettings";
import { HIGHLIGHT_PALETTE } from "../../types/aexus";
import { useText } from "../../store/i18n";
import { useAexusStore } from "../../store/useAexusStore";
import { ReaderGlyph, type ReaderGlyphKind } from "../common/ReaderGlyph";
import "./ReaderPenBox.css";

type Panel = "brush" | "tools" | "lasso" | "rules" | "dock" | "overview" | "penWidth" | "highlighterWidth" | null;
type DockEdge = "top" | "leading" | "trailing" | "bottom";
const labels: Partial<Record<ReaderToolMode, [string, string]>> = {
  hand: ["抓手", "Hand"], selectText: ["文本划选", "Select text"], extendNote: ["扩展笔记", "Extended note"], pen: ["钢笔", "Pen"],
  highlighter: ["荧光笔", "Highlighter"], eraser: ["橡皮", "Eraser"], ocrBox: ["文字识别摘录", "OCR excerpt"],
  rectExcerpt: ["矩形摘录", "Rectangle excerpt"], lassoExcerpt: ["自由套索摘录", "Lasso excerpt"],
  shapeRect: ["矩形批注框", "Rectangle annotation"], shapeArrow: ["指示箭头", "Arrow annotation"], textbox: ["文本框批注", "Text annotation"]
};
const primaryTools = ["pen", "highlighter", "eraser", "lassoExcerpt", "hand"] as const;
const glyphs: Partial<Record<ReaderToolMode, ReaderGlyphKind>> = { pen: "pen", highlighter: "highlighter", eraser: "eraser", lassoExcerpt: "lasso", hand: "hand" };
const quickColors = [0, 1, 2, 3, 15];
interface Props {
  tool: ReaderToolMode; tools: ReaderToolMode[]; color: number;
  onTool?: (tool: ReaderToolMode) => void; onColor?: (color: number) => void;
  close: () => void; layers: ReactNode;
  doc: AexusDocument; page: number;
  studyRules?: StudySet; bindInk: boolean;
  toggleRule: (key:"autoAddToMindMap"|"autoInsertAsChild"|"autoOcr")=>void;
  canUndo: boolean; undo: () => void;
}

export function ReaderPenBox({ tool, tools, color, onTool, onColor, close, layers, studyRules, canUndo, undo, doc, page, bindInk, toggleRule }: Props) {
  const ocr=useReaderOcr(doc,page);
  const mac=useAexusStore(s=>s.platform==="macos");
  const t = useText(), settings = useAexusStore(selectPenSettings), save = useAexusStore(s => s.setSetting);
  const [panel, setPanel] = useState<Panel>(null), [mini, setMini] = useState(false);
  const [compact, setCompact] = useState(false), [offset, setOffset] = useState({ x: 0, y: 0 });
  const root = useRef<HTMLElement>(null), panelTrigger = useRef<HTMLElement | null>(null);
  const drag = useRef<{ pointer: number; startX: number; startY: number; x: number; y: number; box: DOMRect; container: DOMRect; moved: boolean } | null>(null);
  const suppressGripClick = useRef(false);
  const rawDock = settings["reader.pen-dock"];
  const dock: DockEdge = rawDock === "leading" || rawDock === "trailing" || rawDock === "bottom" ? rawDock : "top";
  const isSide = dock === "leading" || dock === "trailing";
  const miniBox = () => { setPanel(null); setMini(true); };
  const change = (key: string, value: string) => { void save(key, value); };
  const openPanel = (next: Panel) => {
    panelTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setPanel(previous => previous === next ? null : next);
  };
  const clampOffsetToContainer = () => {
    const boxEl = root.current, containerEl = boxEl?.closest(".ar-reader");
    if (!boxEl || !containerEl) return;
    const cRect = containerEl.getBoundingClientRect(), bRect = boxEl.getBoundingClientRect();
    if (!cRect.width || !cRect.height || !bRect.width || !bRect.height) return;
    let dx = 0, dy = 0;
    if (bRect.left < cRect.left + 4) dx = cRect.left + 4 - bRect.left;
    else if (bRect.right > cRect.right - 4) dx = cRect.right - 4 - bRect.right;
    if (bRect.top < cRect.top + 4) dy = cRect.top + 4 - bRect.top;
    else if (bRect.bottom > cRect.bottom - 4) dy = cRect.bottom - 4 - bRect.bottom;
    if (Math.abs(dx) >= 1 || Math.abs(dy) >= 1) {
      setOffset(prev => ({ x: prev.x + dx, y: prev.y + dy }));
    }
  };
  useLayoutEffect(() => {
    const container = root.current?.closest(".ar-reader");
    if (!container) return;
    const measure = () => {
      setCompact(container.getBoundingClientRect().width < 552);
      clampOffsetToContainer();
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    clampOffsetToContainer();
  }, [compact, mini]);
  useEffect(() => { setOffset({ x: 0, y: 0 }); }, [dock]);
  useEffect(() => {
    if (!panel) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setPanel(null);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.keyCode === 229
        || event.repeat || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      const owner = root.current, target = event.target, active = document.activeElement;
      const reader = owner?.closest(".ar-reader");
      if (!owner?.isConnected || !owner.offsetWidth || !reader?.isConnected
        || !(target instanceof Element) || !(active instanceof Element)
        || !owner.contains(target) || !owner.contains(active)
        || target.closest(".ar-reader") !== reader || active.closest(".ar-reader") !== reader) return;
      const textEditable = 'input:not([type=checkbox]):not([type=radio]):not([type=range]):not([type=button]),textarea,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"]';
      if (target.closest(textEditable) || active.closest(textEditable)) return;
      event.preventDefault(); event.stopPropagation(); setPanel(null);
      const trigger = panelTrigger.current;
      if (trigger?.isConnected && owner.contains(trigger) && trigger.closest(".ar-reader") === reader
        && trigger.getClientRects().length > 0 && !trigger.matches(':disabled,[aria-disabled="true"]')
        && !trigger.closest('[inert],[hidden],[aria-hidden="true"]')) trigger.focus({ preventScroll: true });
    };
    window.addEventListener("pointerdown", outside, true); window.addEventListener("keydown", escape, true);
    return () => { window.removeEventListener("pointerdown", outside, true); window.removeEventListener("keydown", escape, true); };
  }, [panel]);
  function beginDrag(event: ReactPointerEvent<HTMLButtonElement>) {
    if (event.button !== 0 || !root.current) return;
    const container = root.current.closest(".ar-reader")?.getBoundingClientRect();
    if (!container) return;
    drag.current = { pointer: event.pointerId, startX: event.clientX, startY: event.clientY, ...offset,
      box: root.current.getBoundingClientRect(), container, moved: false };
    suppressGripClick.current = false;
    event.currentTarget.setPointerCapture(event.pointerId);
  }
  function moveDrag(event: ReactPointerEvent<HTMLButtonElement>) {
    const state = drag.current;
    if (!state || state.pointer !== event.pointerId) return;
    const dx = event.clientX - state.startX, dy = event.clientY - state.startY;
    state.moved ||= Math.hypot(dx, dy) >= 3;
    if (!state.moved) return;
    const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
    setOffset({ x: state.x + clamp(dx, state.container.left + 4 - state.box.left, state.container.right - 4 - state.box.right),
      y: state.y + clamp(dy, state.container.top + 4 - state.box.top, state.container.bottom - 4 - state.box.bottom) });
  }
  function endDrag(event: ReactPointerEvent<HTMLButtonElement>) {
    const state = drag.current;
    if (!state || state.pointer !== event.pointerId) return;
    drag.current = null;
    if (!state.moved || event.type !== "pointerup") {
      suppressGripClick.current = false;
      return;
    }
    suppressGripClick.current = true;
    const x = state.box.x + state.box.width / 2 + event.clientX - state.startX - state.container.x;
    const y = state.box.y + state.box.height / 2 + event.clientY - state.startY - state.container.y;
    const edge = x <= 78 ? "leading" : x >= state.container.width - 78 ? "trailing"
      : y <= 82 ? "top" : y >= state.container.height - 82 ? "bottom" : null;
    if (edge) { setOffset({ x: 0, y: 0 }); change("reader.pen-dock", edge); setPanel(null); }
  }
  const widthPanel = panel === "highlighterWidth";
  const widthKey = widthPanel ? "reader.highlighter-width" : "reader.pen-width";
  const widthValue = Number(settings[widthKey] ?? (widthPanel ? 14 : 2.6));
  const presets = widthPanel ? [10, 16, 24] : [1.5, 3, 6], dots = widthPanel ? [4.5, 6.8, 9.5] : [4.2, 6.5, 9.2];
  const nearest = presets.reduce((best, n, i) => Math.abs(n - widthValue) < Math.abs(presets[best] - widthValue) ? i : best, 0);
  const highlighter = tool === "highlighter", inlineWidths = highlighter ? [10, 16, 24] : [1.5, 3, 6];
  const inlineDots = highlighter ? [4, 6.5, 9.5] : [3.8, 6.2, 9];
  const activeWidth = Number(settings[highlighter ? "reader.highlighter-width" : "reader.pen-width"] ?? (highlighter ? 14 : 2.6));
  const nearestInline = inlineWidths.reduce((best, n, i) => Math.abs(n - activeWidth) < Math.abs(inlineWidths[best] - activeWidth) ? i : best, 0);
  const currentSwatch = HIGHLIGHT_PALETTE[color] ?? HIGHLIGHT_PALETTE[0];
  const text = (p: Panel) => p === "brush" ? t("画笔与色板", "Brush and colors") : p === "tools" ? t("标注与浏览工具", "Annotation and navigation tools")
    : p === "lasso" ? t("套索摘录模式", "Lasso excerpt mode")
    : p === "rules" ? t("摘录与阅读辅助", "Excerpt and reading options") : p === "dock" ? t("笔盒停靠", "Pen box docking")
    : p === "penWidth" ? t("钢笔线宽", "Pen width") : p === "highlighterWidth" ? t("荧光笔粗细", "Highlighter width") : t("笔盒选项", "Pen box options");
  const icon = (label: string, item: ReactNode, act: () => void, selected?: boolean, button?: string, disabled?: boolean) =>
    <button type="button" data-pen-action={button} title={label} aria-label={label} aria-pressed={selected} disabled={disabled} onClick={act}>{item}</button>;
  const swatch = (index: number, selected: boolean, size = 14.5) => {
    const value = HIGHLIGHT_PALETTE[index] ?? HIGHLIGHT_PALETTE[0];
    return <span className="ar-pen-swatch" style={{ width: size, height: size, background: value.base, borderColor: selected ? "#FF80FF" : value.cardHeader + "40", borderWidth: selected ? size * .1 : .5 }}/>;
  };
  const separator = <span className="ar-pen-separator" aria-hidden="true"/>;
  function rule(icon: ReactNode, title: string, enabled: boolean, action: () => void) {
    return <label className="ar-pen-rule">{icon}<span>{title}</span>
      <input type="checkbox" role="switch" checked={enabled} onChange={action}/></label>;
  }
  function toggle(icon: ReactNode, key: keyof typeof settings, zh: string, en: string) {
    const enabled = settings[key] === "true";
    return rule(icon,t(zh,en),enabled,()=>change(key,String(!enabled)));
  }
  return <section ref={root} className="ar-reader-pop ar-pen-box" role="dialog" aria-label={t("画笔", "Pen box")} data-reader-pen-box="true"
    data-dock={dock} data-mini={mini} data-compact={compact} style={{ transform: (isSide ? "translateY(-50%)" : "translateX(-50%)") + " translate(" + offset.x + "px," + offset.y + "px)" }}>
    <div className="ar-pen-capsule" role="toolbar" aria-label={t("摘录与手写工具", "Excerpt and ink tools")} aria-orientation={isSide ? "vertical" : "horizontal"}>
      {mini ? icon(t("展开笔盒", "Expand pen box"), <><ReaderGlyph kind={glyphs[tool] ?? "pen"} size={18}/>{swatch(color, false, 9.5)}</>, () => setMini(false), undefined, "expand") : <>
        <button type="button" data-pen-action="dock" aria-label={text("dock")} title={t("拖动或选择笔盒停靠位置", "Drag or choose the pen box dock")}
          onPointerDown={beginDrag} onPointerMove={moveDrag} onPointerUp={endDrag} onPointerCancel={endDrag} onLostPointerCapture={endDrag}
          onClick={() => { if (suppressGripClick.current) { suppressGripClick.current = false; return; } openPanel("dock"); }}>
          <Ellipsis size={15}/>
        </button>
        {separator}
        {onTool && primaryTools.filter(k => tools.includes(k)).map(k => <button key={k} type="button" data-pen-tool={k}
          aria-label={t(...labels[k]!)}
          title={k === "lassoExcerpt" ? t("套索摘录（点击选择自由套索或矩形套索）", "Lasso excerpt (click to choose freehand or rectangle)") : t(...labels[k]!)}
          aria-pressed={k === "lassoExcerpt" ? (tool === "lassoExcerpt" || tool === "rectExcerpt") : tool === k}
          aria-haspopup={k === "lassoExcerpt" ? "dialog" : undefined}
          aria-expanded={k === "lassoExcerpt" ? panel === "lasso" : undefined}
          onClick={() => {
            if (k === "lassoExcerpt") {
              if (tool !== "lassoExcerpt" && tool !== "rectExcerpt") onTool("lassoExcerpt");
              openPanel("lasso");
              return;
            }
            onTool(k);
            setPanel(null);
          }}>
          <span className="ar-pen-tool-icon">
            {k === "lassoExcerpt" && tool === "rectExcerpt"
              ? <SquareDashed size={18}/>
              : <ReaderGlyph kind={glyphs[k]!} size={19}/>}
            {(k === "pen" || k === "highlighter") && <i style={{ background: currentSwatch.base }}/>}</span>
        </button>)}
        {!isSide && <>
          {icon(text("tools"), <><SquareDashed size={16}/><ChevronDown size={8}/></>, () => openPanel("tools"), panel === "tools" || !primaryTools.includes(tool as typeof primaryTools[number]), "tools")}
          {separator}
          {compact ? icon(text(highlighter ? "highlighterWidth" : "penWidth"), <SlidersHorizontal size={16}/>, () => openPanel(highlighter ? "highlighterWidth" : "penWidth"), undefined, "width")
            : <div className="ar-pen-inline-widths" aria-label={text(highlighter ? "highlighterWidth" : "penWidth")}>
              {inlineWidths.map((value, i) => <button type="button" key={value} data-pen-width={value}
                aria-label={t((highlighter ? ["细荧光", "中荧光", "粗荧光"] : ["细笔", "中笔", "粗笔"])[i], ["Fine", "Medium", "Bold"][i]) + " (" + value.toFixed(1) + "pt)"}
                title={value.toFixed(1) + "pt"} aria-pressed={nearestInline === i && Math.abs(value - activeWidth) <= (highlighter ? 2.8 : .9)}
                onClick={() => change(highlighter ? "reader.highlighter-width" : "reader.pen-width", String(value))}
                onContextMenu={event => { event.preventDefault(); openPanel(highlighter ? "highlighterWidth" : "penWidth"); }}>
                <span style={{ width: inlineDots[i], height: inlineDots[i] }}/>
              </button>)}
            </div>}
          {separator}
          {onColor && quickColors.slice(0, compact ? 4 : 5).map(index => <button type="button" key={index} data-pen-color={index}
            title={t(HIGHLIGHT_PALETTE[index].name, "Color " + (index + 1))} aria-label={t(HIGHLIGHT_PALETTE[index].name, "Color " + (index + 1))}
            aria-pressed={color === index} onClick={() => onColor(index)}>{swatch(index, color === index)}</button>)}
        </>}
        {isSide && separator}
        {onColor && icon(text("brush"), <>{swatch(color, false, 16)}{!isSide && <ChevronDown size={8}/>}</>, () => openPanel("brush"), panel === "brush", "brush")}
        {!isSide && <>
          {separator}
          {icon(t("撤销批注", "Undo annotation"), <svg width="16.5" height="16.5" viewBox="0 0 100 100" fill="none" stroke="currentColor" strokeWidth={1.58 * 100 / 16.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M22 42H58A18 18 0 0 1 58 78H34 M38 25L20 42L38 59"/></svg>, undo, undefined, "undo", !canUndo)}
        </>}
        {icon(text("overview"), <Ellipsis size={18}/>, () => openPanel("overview"), panel === "overview", "overview")}
        {!isSide && !compact && icon(t("收起笔盒", "Collapse pen box"), <ReaderGlyph kind="immersive" size={15.5}/>, miniBox, undefined, "collapse")}
        {icon(t("关闭笔盒", "Close pen box"), <ReaderGlyph kind="close" size={14}/>, close, undefined, "close")}
      </>}
    </div>
    {panel && !mini && <div className="ar-pen-panel" data-pen-panel={panel} data-side={isSide}>
      <header><button type="button" title={t("返回","Back")} onClick={()=>setPanel(panel==="overview"?null:"overview")}><ChevronLeft size={13}/></button><strong>{panel==="rules" ? (studyRules?t("摘录联动与阅读辅助","Excerpt and reading options"):t("高亮与阅读辅助","Highlight and reading options")) : text(panel)}</strong>
        <button type="button" title={t("收起","Dismiss")} onClick={()=>setPanel(null)}><ChevronDown size={13}/></button></header>
      {panel==="overview"&&<>{(["brush","tools","rules","dock"] as const).map(p=><button type="button" key={p} disabled={p==="brush"&&!onColor} data-pen-link={p} onClick={()=>setPanel(p)}>{text(p)}<ChevronRight size={12}/></button>)}{layers}<button type="button" onClick={miniBox}>{t("收起为迷你笔盒","Collapse to a mini pen box")}</button></>}
      {panel==="brush"&&<><strong>{t("标注颜色","Annotation color")}</strong><div className="ar-swatches">{HIGHLIGHT_PALETTE.map(sw=><button key={sw.index} type="button" title={t(sw.name,"Color "+(sw.index+1))}
        aria-pressed={sw.index===color} style={{background:sw.base}} onClick={()=>onColor?.(sw.index)}/>)}</div>
        <strong>{t("填充样式","Fill style")}</strong><div className="ar-fill-styles">{(["borderAndFill","fillOnly","borderOnly"] as const).map((k,i)=><button type="button" key={k} aria-pressed={(settings["excerpt.fill-style"]??"borderAndFill")===k} onClick={()=>change("excerpt.fill-style",k)}>{t(["边框与填充","仅填充","仅边框"][i],["Border and fill","Fill","Border"][i])}</button>)}</div>
        <label>{t("钢笔线宽","Pen width")}<input type="range" min="1" max="12" step=".5" value={Number(settings["reader.pen-width"])||2.6} onChange={e=>change("reader.pen-width",e.target.value)}/></label>
        <label>{t("荧光笔宽","Highlighter width")}<input type="range" min="8" max="28" step="1" value={Number(settings["reader.highlighter-width"])||14} onChange={e=>change("reader.highlighter-width",e.target.value)}/></label>
        <label>{t("笔迹不透明度","Ink opacity")}<input type="range" min=".25" max="1" step=".05" value={Number(settings["reader.stroke-opacity"]??.92)}
          onChange={e=>change("reader.stroke-opacity",e.target.value)}/></label></>}
      {(panel==="penWidth"||panel==="highlighterWidth")&&<div className="ar-pen-presets">{presets.map((w,i)=>
        <button type="button" key={w} title={w+" pt"} aria-pressed={i===nearest&&Math.abs(w-widthValue)<=(panel==="highlighterWidth"?2.8:.9)} onClick={()=>{change(widthKey,String(w));setPanel(null);}}><span style={{height:dots[i],width:dots[i]}}/>{t((panel==="highlighterWidth"?["细荧光","中荧光","粗荧光"]:["细笔","中笔","粗笔"])[i],["Fine","Medium","Bold"][i])}</button>)}</div>}
      {panel==="lasso"&&<>
        <button type="button" data-extra-tool="lassoExcerpt" aria-pressed={tool==="lassoExcerpt"} onClick={()=>{onTool?.("lassoExcerpt");setPanel(null);}}>
          <ReaderGlyph kind="lasso" size={15}/>{t("自由套索摘录（保留自由形状）","Freehand lasso (keep freehand shape)")}
        </button>
        <button type="button" data-extra-tool="rectExcerpt" aria-pressed={tool==="rectExcerpt"} onClick={()=>{onTool?.("rectExcerpt");setPanel(null);}}>
          <SquareDashed size={15}/>{t("矩形套索摘录","Rectangle lasso")}
        </button>
      </>}
      {panel==="tools"&&<>{onTool&&tools.filter(k=>!["pen","highlighter","eraser","lassoExcerpt","rectExcerpt"].includes(k)).map(k=><button type="button" key={k} data-extra-tool={k} aria-pressed={tool===k} onClick={()=>{onTool(k);setPanel(null);}}>{labels[k]?t(...labels[k]!):k}</button>)}{layers}</>}
      {panel==="rules"&&<>
        <div className="ar-pen-rules">
          {studyRules&&<>
            {rule(<Network/>,t("新摘录自动加入脑图","Add new excerpts to map"),studyRules.autoAddToMindMap,()=>toggleRule("autoAddToMindMap"))}
            {rule(<Workflow/>,t("挂为焦点卡片的子节点","Add under focused card"),studyRules.autoInsertAsChild,()=>toggleRule("autoInsertAsChild"))}
            {rule(<ScanText/>,t("框选自动执行离线 OCR","Recognize regions offline"),studyRules.autoOcr,()=>toggleRule("autoOcr"))}
          </>}
          {toggle(<FilePlus/>,"excerpt.continuous",studyRules?"连续框选自动加入脑图":"连续框选保存摘录","Save regions continuously")}
          {toggle(<SquareDashed/>,"excerpt.auto-horizontal-expand","自动横向贴合版心行宽","Fit selection to line width")}
          {studyRules&&bindInk&&toggle(<Link2/>,"excerpt.bind-ink-to-card","手写笔迹绑定焦点卡片","Link ink to focused card")}
          {toggle(<EyeOff/>,"excerpt.recall-mask","遮挡文档上的荧光笔","Mask highlights for recall")}
        </div>
        <div className="ar-pen-rule-tools">
          {onTool&&(["hand","shapeRect","shapeArrow"] as const).filter(k=>tools.includes(k)).map(k=>
            <button type="button" key={k} aria-pressed={tool===k} onClick={()=>{onTool(k);setPanel(null);}}>
              {k==="hand"?<Hand/>:k==="shapeRect"?<Square/>:<ArrowUpRight/>}
              {k==="hand"?t("拖动页面","Pan page"):t(...labels[k]!)}
            </button>)}
        </div>
        {ocr.available&&<div className="ar-pen-ocr">
          <strong><ScanText size={14}/>{mac?t("Apple Vision 离线全文 OCR","Apple Vision offline OCR"):t("Windows 离线全文 OCR","Windows offline OCR")}
            <span role="status">{ocr.progress}</span></strong>
          <div>
            <button type="button" disabled={!!ocr.progress} onClick={()=>void ocr.start(false)}>{t("识别当前页","Scan page")+" (P."+(page+1)+")"}</button>
            {ocr.progress?<button type="button" onClick={ocr.cancel}>{t("停止后续页","Stop after page")}</button>:
              <button type="button" onClick={()=>void ocr.start(true)}>{t("识别整本书","Scan book")}</button>}
          </div>
        </div>}
      </>}
      {panel==="dock"&&(["top","leading","trailing","bottom"] as const).map((v,i)=><button type="button" key={v} data-dock-edge={v} aria-pressed={dock===v}
        onClick={()=>{change("reader.pen-dock",v);setPanel(null);}}><Dock size={14}/>{t(["顶部","左侧","右侧","底部"][i],["Top","Left","Right","Bottom"][i])}</button>)}
      {panel==="dock"&&!isSide&&<button type="button" onClick={miniBox}>{t("收起为迷你笔盒","Collapse to a mini pen box")}</button>}
    </div>}
  </section>;
}
