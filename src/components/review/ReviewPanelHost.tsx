import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { CopyPlus, Pencil, SquarePlus, X } from "lucide-react";
import type { Translate } from "./ReviewContent";
import "./ReviewPanelHost.css";

export interface ReviewPanelAnchor {
  resolve: () => HTMLElement | null;
  /** Native popover arrow preference; the opposite side may have more room. */
  edge?: "bottom" | "leading";
}
interface Props {
  surface: string; title: string; children: ReactNode; close: () => void; t: Translate;
  anchor?: ReviewPanelAnchor; fallbackFocus?: () => HTMLElement | null; blocking?: boolean;
}
const inset = 8, gap = 8, arrowSize = 10;
const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(value, Math.max(low, high)));
const visible = (element: HTMLElement | null): element is HTMLElement =>
  !!element?.isConnected && element.getClientRects().length > 0 && getComputedStyle(element).visibility !== "hidden";

export function Panel({ title, children, close, t, surface, anchor, fallbackFocus, blocking }: Props) {
  const pane = useRef<HTMLDivElement>(null), shade = useRef<HTMLDivElement>(null), arrow = useRef<HTMLSpanElement>(null);
  const latest = useRef({ close, anchor, fallbackFocus, t, blocking });
  latest.current = { close, anchor, fallbackFocus, t, blocking };
  const [placementError, setPlacementError] = useState("");
  const popover = !!anchor;

  useLayoutEffect(() => {
    const panel = pane.current, layer = shade.current;
    if (!panel || !layer) return;
    if (!anchor) {
      // A filtered-out card keeps its editor but no longer has a popover target.
      panel.style.left = panel.style.top = panel.style.maxWidth = panel.style.maxHeight = "";
      delete panel.dataset.reviewPlacementError;
      delete panel.dataset.reviewArrowEdge;
      setPlacementError("");
      return;
    }
    const workspace = layer.closest(".rv-workspace");
    let observed: HTMLElement | null = null, frame = 0;
    const schedule = () => { if (!frame) frame = requestAnimationFrame(() => { frame = 0; place(); }); };
    const observer = new ResizeObserver(schedule);
    const place = () => {
      const target = anchor.resolve(), bounds = layer.getBoundingClientRect();
      if (target !== observed) {
        if (observed) observer.unobserve(observed);
        observed = target;
        if (observed) observer.observe(observed);
      }
      const left = Math.max(0, -bounds.left) + inset, top = Math.max(0, -bounds.top) + inset;
      const right = Math.min(bounds.width, innerWidth - bounds.left) - inset;
      const bottom = Math.min(bounds.height, innerHeight - bounds.top) - inset;
      panel.style.maxWidth = Math.max(0, right - left) + "px";
      panel.style.maxHeight = Math.max(0, bottom - top) + "px";
      const fail = () => {
        const message = latest.current.t("当前弹出窗口的入口已不可见，请关闭后重新打开。", "This popover's anchor is no longer available. Close it and try again.");
        panel.dataset.reviewPlacementError = message;
        panel.dataset.reviewPlacement = layer.dataset.reviewPlacement = "error";
        panel.style.left = clamp((left + right - panel.offsetWidth) / 2, left, right - panel.offsetWidth) + "px";
        panel.style.top = top + "px";
        setPlacementError(message);
      };
      if (!visible(target) || !workspace?.contains(target) || right <= left || bottom <= top) { fail(); return; }
      const r = target.getBoundingClientRect();
      const x1 = r.left - bounds.left, x2 = r.right - bounds.left, y1 = r.top - bounds.top, y2 = r.bottom - bounds.top;
      if (x2 <= left || x1 >= right || y2 <= top || y1 >= bottom) { fail(); return; }
      const width = panel.offsetWidth, height = panel.offsetHeight;
      const spaces = { above: y1 - top - gap, below: bottom - y2 - gap, left: x1 - left - gap, right: right - x2 - gap };
      let x: number, y: number, side: "above" | "below" | "left" | "right";
      if (anchor.edge === "leading" && Math.max(spaces.right, spaces.left) >= width) {
        side = spaces.right >= width ? "right" : "left";
        x = side === "right" ? x2 + gap : x1 - gap - width;
        y = clamp((y1 + y2 - height) / 2, top, bottom - height);
      } else {
        const preferred = anchor.edge === "bottom" ? "above" : "below";
        const other = preferred === "above" ? "below" : "above";
        side = spaces[preferred] >= height ? preferred : spaces[other] >= height ? other : spaces[preferred] >= spaces[other] ? preferred : other;
        panel.style.maxHeight = Math.max(0, spaces[side]) + "px";
        const actualHeight = panel.offsetHeight;
        x = clamp((x1 + x2 - width) / 2, left, right - width);
        y = clamp(side === "below" ? y2 + gap : y1 - gap - actualHeight, top, bottom - actualHeight);
      }
      panel.style.left = x + "px"; panel.style.top = y + "px";
      panel.dataset.reviewPlacement = layer.dataset.reviewPlacement = "ready";
      panel.dataset.reviewArrowEdge = side === "below" ? "top" : side === "above" ? "bottom" : side === "right" ? "leading" : "trailing";
      delete panel.dataset.reviewPlacementError;
      if (arrow.current) {
        const w = panel.offsetWidth, h = panel.offsetHeight, half = arrowSize / 2;
        const vertical = side === "above" || side === "below";
        arrow.current.style.left = (vertical ? clamp((x1 + x2) / 2, x + 14, x + w - 14) - half : side === "right" ? x - half : x + w - half) + "px";
        arrow.current.style.top = (vertical ? side === "below" ? y - half : y + h - half : clamp((y1 + y2) / 2, y + 14, y + h - 14) - half) + "px";
      }
      setPlacementError("");
    };
    observer.observe(layer); observer.observe(panel); place();
    window.addEventListener("resize", schedule);
    document.addEventListener("scroll", schedule, true);
    return () => { observer.disconnect(); cancelAnimationFrame(frame); window.removeEventListener("resize", schedule); document.removeEventListener("scroll", schedule, true); };
  }, [anchor]);

  useLayoutEffect(() => {
    const panel = pane.current;
    if (!panel) return;
    const previous = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null;
    panel.focus({ preventScroll: true });
    const keyboard = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || document.querySelector("dialog[open],[role=menu],[role=alertdialog]")) return;
      if (event.key === "Escape") {
        if (panel.querySelector("[data-review-export-deck-list]")) return;
        event.preventDefault(); event.stopPropagation(); latest.current.close(); return;
      }
      if (event.key !== "Tab") return;
      const nodes = Array.from(panel.querySelectorAll<HTMLElement>("button:not(:disabled),input:not(:disabled),textarea:not(:disabled),select:not(:disabled),a[href],[tabindex='0']")).filter(visible);
      const first = nodes[0], last = nodes.at(-1), active = document.activeElement;
      if (!first) { event.preventDefault(); panel.focus(); }
      else if (event.shiftKey && (active === panel || active === first)) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && (active === panel || active === last)) { event.preventDefault(); first.focus(); }
    };
    const outsidePointer = (event: PointerEvent) => {
      if (!latest.current.anchor || latest.current.blocking || document.querySelector("dialog[open],[role=menu],[role=alertdialog]")) return;
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (panel.contains(target)) return;
      const trigger = latest.current.anchor.resolve();
      if (trigger?.contains(target)) return;
      latest.current.close();
    };
    document.addEventListener("keydown", keyboard, true);
    document.addEventListener("pointerdown", outsidePointer, true);
    return () => {
      document.removeEventListener("keydown", keyboard, true);
      document.removeEventListener("pointerdown", outsidePointer, true);
      const active = document.activeElement;
      if (active instanceof HTMLElement && active !== document.body && !panel.contains(active)) return;
      if (document.querySelector("dialog[open],[role=alertdialog]")) return;
      const target = [previous, latest.current.anchor?.resolve(), latest.current.fallbackFocus?.()]
        .find((candidate): candidate is HTMLElement => visible(candidate ?? null) && !panel.contains(candidate ?? null));
      target?.focus({ preventScroll: true });
    };
  }, []);

  const HeaderIcon = surface === "newCard" ? SquarePlus : surface === "generate" ? CopyPlus : surface === "edit" ? Pencil : null;
  const hasFormFooter = ["newCard", "edit", "generate", "rename", "stats"].includes(surface);
  return <div ref={shade} className="rv-shade rv-panel-host" data-presentation={popover ? "popover" : "sheet"} data-blocking={blocking ? "true" : undefined}
    onPointerDown={event => {
      if (event.target !== event.currentTarget || document.querySelector("dialog[open],[role=alertdialog]")) return;
      event.preventDefault(); event.stopPropagation(); close();
    }}>
    {popover && <span ref={arrow} className="rv-panel-arrow" aria-hidden="true"/>}
    <div data-review-surface={surface} data-review-placement={popover ? "pending" : "ready"} ref={pane} tabIndex={-1}
      className="rv-panel" role="dialog" aria-modal={!popover} aria-label={title}>
      {surface !== "stats" && surface !== "export" && <header>{HeaderIcon && <HeaderIcon aria-hidden="true" size={14}/>}<strong>{title}</strong>
        {!hasFormFooter && <button type="button" className={surface==="filter" ? "rv-filter-close" : undefined} onClick={close}
          aria-label={surface==="filter" ? t("关闭复习筛选","Close review filters") : t("关闭", "Close")}>{surface==="filter" ?
            <svg width={12} height={12} viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth={1.38} strokeLinecap="round" aria-hidden="true" focusable="false">
              <path d="M2.76 2.76L9.24 9.24M9.24 2.76L2.76 9.24"/></svg> : <X size={16}/>}</button>}</header>}
      {placementError && <div className="rv-panel-placement-error" role="alert"><span>{placementError}</span>
        <button type="button" onClick={close}>{t("关闭", "Close")}</button></div>}
      {children}
    </div>
  </div>;
}
