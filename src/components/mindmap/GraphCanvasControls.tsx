import { useLayoutEffect, useRef } from "react";
import { clampZoom, MAX_ZOOM, MIN_ZOOM, stops } from "./GraphSurfaceGeometry";
import "./GraphCanvasControls.css";

type Glyph = "focus" | "minimap" | "fit" | "minus" | "plus" | "chevronDown" | "search" | "check";

/** Native MindMapIcons.swift authoring coordinates; all controls share the 20-point grid. */
function CanvasGlyph({ kind }: { kind: Glyph }) {
  return <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth={1.45}
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
    {kind === "focus" && <><circle cx="10" cy="10" r="5.7"/><circle cx="10" cy="10" r="1.6"/><path d="M10 1.7V4.3 M10 15.7V18.3 M1.7 10H4.3 M15.7 10H18.3"/></>}
    {kind === "minimap" && <><rect x="2.1" y="3.3" width="15.8" height="13.4" rx="1.8"/><rect x="9.8" y="9.7" width="5.2" height="4.2" rx=".9"/><path d="M5.2 6.3H8.1V11.8H5.2"/></>}
    {kind === "fit" && <path d="M7 2.8H2.8V7 M13 2.8H17.2V7 M2.8 13V17.2H7 M17.2 13V17.2H13"/>}
    {kind === "minus" && <path d="M4 10H16"/>}
    {kind === "plus" && <path d="M4 10H16 M10 4V16"/>}
    {kind === "chevronDown" && <path d="M5.3 7.4L10 12.1L14.7 7.4"/>}
    {kind === "search" && <><circle cx="8.6" cy="8.6" r="5.4"/><path d="M12.5 12.5L17.6 17.6"/></>}
    {kind === "check" && <path d="M5.6 10.1L8.6 13.1L14.8 6.9"/>}
  </svg>;
}

interface Props {
  scale: number;
  usableWidth: number;
  height: number;
  right: number;
  edgeInset: number;
  minimap: boolean;
  focused: boolean;
  hasSelection: boolean;
  zoomOpen: boolean;
  text: (zh: string, en: string) => string;
  onToggleFocus?: () => void;
  onToggleMinimap: () => void;
  onZoomOpen: (open: boolean) => void;
  onStep: (direction: number) => void;
  onZoom: (scale: number, animate?: boolean) => void;
  onFit: () => void;
}

const COMPACT_WIDTH = 280;
const POPOVER_INSET = 4;
const MIN_ZOOM_POPOVER_HEIGHT = 48;

function zoomText(scale: number) {
  return (scale < .01 ? (scale * 100).toFixed(1) : Math.round(scale * 100)) + "%";
}

export function GraphCanvasControls(props: Props) {
  const { scale, text, zoomOpen } = props;
  const mac = /Mac|iPhone|iPad/.test(navigator.platform);
  const commandKey = mac ? "⌘" : "Ctrl+";
  const compact = props.usableWidth - props.edgeInset * 2 < COMPACT_WIDTH;
  const controls = useRef<HTMLDivElement>(null);
  const zoomButton = useRef<HTMLButtonElement>(null);
  const zoomPopover = useRef<HTMLDivElement>(null);
  const slider = useRef<HTMLInputElement>(null);
  const focusLabel = props.focused ? text("退出聚焦", "Exit Focus") : text("聚焦分支", "Focus Branch");
  useLayoutEffect(() => {
    const menu = zoomPopover.current;
    const surface = controls.current?.offsetParent;
    if (!zoomOpen || !menu || !(surface instanceof HTMLElement)) return;
    function place() {
      if (!menu || !(surface instanceof HTMLElement)) return;
      const frame = surface.getBoundingClientRect();
      menu.style.transform = "";
      const availableHeight = Math.max(1, props.height - POPOVER_INSET * 2);
      const aboveControls = menu.getBoundingClientRect().bottom - frame.top - POPOVER_INSET;
      // Keep the native anchor above the HUD; very short canvases use the full visible area.
      menu.style.maxHeight = Math.min(availableHeight,
        aboveControls >= MIN_ZOOM_POPOVER_HEIGHT ? aboveControls : availableHeight) + "px";
      const box = menu.getBoundingClientRect();
      const left = box.left - frame.left, top = box.top - frame.top;
      const x = Math.max(POPOVER_INSET, Math.min(left, props.usableWidth - box.width - POPOVER_INSET));
      const y = Math.max(POPOVER_INSET, Math.min(top, props.height - box.height - POPOVER_INSET));
      menu.style.transform = `translate(${x - left}px, ${y - top}px)`;
    }
    place();
    const observer = new ResizeObserver(place);
    observer.observe(menu);
    return () => observer.disconnect();
  }, [zoomOpen, props.usableWidth, props.height, props.right]);
  useLayoutEffect(() => {
    if (!zoomOpen) return;
    slider.current?.focus({ preventScroll: true });
    const onOutside = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (zoomPopover.current?.contains(target) || zoomButton.current?.contains(target)) return;
      props.onZoomOpen(false);
    };
    document.addEventListener("pointerdown", onOutside, true);
    return () => document.removeEventListener("pointerdown", onOutside, true);
  }, [zoomOpen, props.onZoomOpen]);
  function closeZoom() {
    props.onZoomOpen(false);
    zoomButton.current?.focus({ preventScroll: true });
  }
  function chooseZoom(next: number) {
    closeZoom();
    props.onZoom(next);
  }
  return <div ref={controls} className="gs-hud" style={{ right: props.right }} role="toolbar"
    aria-label={text("脑图视图", "Map view")} data-compact={compact}>
    {!compact && <>
      <button type="button" aria-pressed={props.focused} aria-label={focusLabel} title={focusLabel}
        disabled={!props.onToggleFocus || (!props.focused && !props.hasSelection)} onClick={props.onToggleFocus}><CanvasGlyph kind="focus"/></button>
      <button type="button" aria-pressed={props.minimap} aria-label={text("导航图", "Minimap")} title={text("导航图", "Minimap")}
        onClick={props.onToggleMinimap}><CanvasGlyph kind="minimap"/></button>
      <i aria-hidden="true"/>
    </>}
    <div className="gs-zoom-group">
      <button type="button" aria-label={text("缩小", "Zoom Out")} title={text("缩小", "Zoom Out")}
        disabled={scale <= MIN_ZOOM} onClick={() => props.onStep(-1)}><CanvasGlyph kind="minus"/></button>
      <button ref={zoomButton} type="button" className="gs-level" aria-label={text("画布缩放", "Canvas zoom")}
        aria-expanded={zoomOpen} aria-haspopup="dialog" title={text("缩放比例", "Zoom level")}
        onClick={() => props.onZoomOpen(!zoomOpen)}><span>{zoomText(scale)}</span><CanvasGlyph kind="chevronDown"/></button>
      <button type="button" aria-label={text("放大", "Zoom In")} title={text("放大", "Zoom In")}
        disabled={scale >= MAX_ZOOM} onClick={() => props.onStep(1)}><CanvasGlyph kind="plus"/></button>
    </div>
    {!compact && <button type="button" aria-label={text("适应窗口", "Fit Map")} title={text("适应窗口", "Fit Map")}
      onClick={props.onFit}><CanvasGlyph kind="fit"/></button>}
    {zoomOpen && <div ref={zoomPopover} className="gs-menu gs-zoom" role="dialog" aria-label={text("缩放", "Zoom")}
      style={{ maxWidth: Math.max(1, props.usableWidth - POPOVER_INSET * 2), maxHeight: Math.max(1, props.height - POPOVER_INSET * 2) }}
      onKeyDown={event => {
        event.stopPropagation();
        if (event.key === "Escape") { event.preventDefault(); closeZoom(); }
      }}>
      <header><strong>{text("缩放", "Zoom")}</strong><span>{zoomText(scale)}</span></header>
      <input ref={slider} type="range" min={Math.log(MIN_ZOOM)} max={Math.log(MAX_ZOOM)} step="any"
        value={Math.log(clampZoom(scale))} aria-label={text("缩放比例", "Zoom level")} aria-valuetext={zoomText(scale)}
        onChange={event => props.onZoom(Math.exp(Number(event.currentTarget.value)), false)}/>
      <hr/>
      <button type="button" aria-pressed={Math.abs(scale - 1) < .005} onClick={() => chooseZoom(1)}>
        <CanvasGlyph kind="focus"/><span>{text("实际大小", "Actual Size")}</span><small>{mac ? "⇧⌘0" : "Ctrl+Shift+0"}</small>
      </button>
      <button type="button" onClick={() => { closeZoom(); props.onFit(); }}>
        <CanvasGlyph kind="fit"/><span>{text("适应窗口", "Fit Map")}</span><small>{commandKey}0</small>
      </button>
      <hr/>
      {stops.filter(stop => stop !== 1).map(stop => <button type="button" key={stop}
        aria-pressed={Math.abs(scale - stop) < .000001} onClick={() => chooseZoom(stop)}>
        <CanvasGlyph kind="search"/><span>{zoomText(stop)}</span>
        {Math.abs(scale - stop) < .000001 && <CanvasGlyph kind="check"/>}
      </button>)}
    </div>}
  </div>;
}
