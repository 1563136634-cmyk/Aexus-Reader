import { flushSync } from "react-dom";
import { useAexusStore } from "../../store/useAexusStore";
import { hasPrimaryModifier } from "../common/ShortcutCatalog";
import { beginZoomHold } from "./readerContinuousViewport";
import { readReaderFoldViewport, type ReaderFoldRect } from "./readerFoldViewport";

interface WheelHost {
  available(): boolean;
  scale(): number | null;
  clamp(value: number): number;
  multiplier(): number;
  apply(value: number, fit?: boolean): void;
  publish(value: number, owns: () => boolean): Promise<void>;
  report(error: unknown): void;
}

const ZOOM_EASE_MS = 220;
const SETTLE_MS = 100;
const LOG_SCALE_PER_PIXEL = .0045;
const PIXELS_PER_LINE = 6;
const controls = 'input,textarea,select,[role="textbox"],[contenteditable]:not([contenteditable=false])';
const covers = 'dialog[open],[aria-modal=true],[role=menu],.ar-reader-pop:not(.ar-pen-box),.ar-pen-panel,.study-popup,.study-card-popover';
const contains = (rect: ReaderFoldRect,x: number,y: number) => x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;

function capture(port: HTMLElement, x: number, y: number, center: boolean) {
  const view = readReaderFoldViewport(port);
  if (!center && view.blocked.some(rect => contains(rect,x,y))) return;
  const source = view.windows.find(window => contains(window.visible,x,y)) ??
    (center ? view.windows.find(window => window.visible.top <= y && y <= window.visible.bottom) ?? view.windows[0] : undefined);
  const paper = source?.element, stack = paper?.closest<HTMLElement>(".ar-page-stack");
  const sheet = paper?.closest<HTMLElement>("[data-reader-sheet]");
  if (!source || !paper || !stack || !sheet || stack.parentElement !== port) return;
  const page = source.pageIndex, crop = sheet.dataset.readerSourceCrop, layout = stack.className;
  const width = stack.getBoundingClientRect().width;
  if (!(width > 0)) return;
  const u = (x-source.full.left)/source.full.width, v = (y-source.full.top)/source.full.height;
  return {
    stack, width,
    valid: () => paper.isConnected && port.contains(stack) && stack.contains(sheet) && sheet.contains(paper) &&
      stack.className === layout && sheet.dataset.readerSourceCrop === crop && paper.dataset.pageIndex === String(page) &&
      !paper.dataset.tileError && !port.dataset.pdfTransition && paper.getClientRects().length > 0,
    correct() {
      // The translated full page may briefly be outside the port after a large change in width.
      const rect = paper.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      port.scrollBy({left: rect.left+u*rect.width-x, top: rect.top+v*rect.height-y, behavior:"instant"});
    },
  };
}

type Anchor = NonNullable<ReturnType<typeof capture>>;
interface Preview {
  anchor: Anchor;
  initial: number;
  requested: number;
  release: () => void;
  animation?: { start: number; from: number; target: number; fit: boolean };
}

export function installReaderWheelZoom(port: HTMLElement, owner: WheelHost) {
  let preview: Preview | undefined, frame = 0, timer = 0;
  let disposed = false, composing = false, generation = 0;
  function visible() {
    return !disposed && port.isConnected && port.clientWidth > 0 && port.clientHeight > 0 &&
      !document.hidden && !port.closest('[inert],[hidden],[data-reader-pending-edit=true]') && owner.available();
  }
  function clear(restore = false) {
    const entry = preview;
    preview = undefined;
    cancelAnimationFrame(frame); frame = 0;
    clearTimeout(timer); timer = 0;
    if (!entry) return;
    entry.anchor.stack.style.removeProperty("--ar-wheel-width");
    delete port.dataset.readerWheelZoom;
    port.dispatchEvent(new Event("aexus-zoom-settled"));
    if (restore && !disposed && entry.anchor.valid()) entry.anchor.correct();
    entry.release();
  }
  function cancel() {
    generation++;
    clear(true);
  }
  function begin(x: number, y: number, center=false) {
    if (preview && !preview.anchor.valid()) cancel();
    if (!preview) {
      const anchor = capture(port,x,y,center), initial = owner.scale();
      if (!anchor || initial === null || !Number.isFinite(initial) || initial <= 0) return;
      preview = {anchor, initial, requested:initial, release:beginZoomHold(port)};
      port.dataset.readerWheelZoom = "preview";
      generation++;
    }
    return preview;
  }
  function draw(now: number) {
    frame = 0;
    if (!preview) return;
    if (!visible() || !preview.anchor.valid()) return cancel();
    const {animation} = preview;
    if (animation) {
      const t = Math.min(1, Math.max(0, (now-animation.start)/ZOOM_EASE_MS));
      preview.requested = animation.target + (animation.from-animation.target)*(1-t)**3;
      if (Math.abs(animation.target-preview.requested) <= .0005) return settle();
      frame = requestAnimationFrame(draw);
    }
    const {anchor, requested, initial} = preview;
    anchor.stack.style.setProperty("--ar-wheel-width", anchor.width*requested/initial+"px");
    anchor.correct();
  }
  function settle() {
    if (!preview) return;
    if (!visible() || !preview.anchor.valid()) return cancel();
    const {anchor, animation} = preview, token = generation;
    const requested = animation?.target ?? preview.requested;
    const owns = () => generation === token && visible();
    // Remove the preview width before deriving the new fit multiplier from the committed layout.
    anchor.stack.style.removeProperty("--ar-wheel-width");
    try {
      flushSync(() => owner.apply(requested, animation?.fit));
      if (!owns() || !anchor.valid()) return;
      anchor.correct();
      if (animation?.fit) return;
      const scale = owner.scale();
      if (scale === null || Math.abs(scale-requested) > .01) return;
      void owner.publish(requested,owns).catch(error => { if (owns()) owner.report(error); });
    } finally {
      clear();
    }
  }
  function wheel(event: WheelEvent) {
    if (!event.ctrlKey && !event.metaKey) {
      if (preview) settle();
      return;
    }
    if (event.ctrlKey === event.metaKey || event.altKey || event.shiftKey || event.buttons ||
        !event.cancelable || event.defaultPrevented || composing || !visible() ||
        !Number.isFinite(event.deltaY) || !event.deltaY || event.deltaMode === WheelEvent.DOM_DELTA_PAGE ||
        !(event.target instanceof Element) || event.target.closest(".ar-reader-scroll") !== port ||
        event.target.closest("button:not(.ar-highlight)") || event.target.closest(controls) || document.activeElement?.closest(controls) || [...document.querySelectorAll(covers)].some(el => el.getClientRects().length && !el.closest("[hidden],[inert]"))) return;
    const entry = begin(event.clientX,event.clientY);
    if (!entry) return;
    entry.animation = undefined;
    event.preventDefault();
    const isMac = useAexusStore.getState().platform === "macos";
    const isDiscreteNotch = event.deltaMode === WheelEvent.DOM_DELTA_LINE
      || (!isMac && event.deltaX === 0 && Math.abs(event.deltaY) >= 48);
    const stepDelta = isDiscreteNotch
      ? Math.sign(event.deltaY) * Math.min(30, Math.abs(event.deltaMode === WheelEvent.DOM_DELTA_LINE ? event.deltaY * PIXELS_PER_LINE : event.deltaY))
      : event.deltaY;
    entry.requested = owner.clamp(entry.requested * Math.exp(-stepDelta * LOG_SCALE_PER_PIXEL));
    if (!frame) frame = requestAnimationFrame(draw);
    clearTimeout(timer);
    timer = window.setTimeout(settle, SETTLE_MS);
  }
  function key(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing || event.altKey ||
        !hasPrimaryModifier(event, useAexusStore.getState().platform) || !visible()) return;
    const target = event.target;
    if (!(target instanceof Element) || target.closest(controls) || document.activeElement?.closest(controls) ||
        target.closest('dialog[open],[role="dialog"],[aria-modal="true"]')) return;
    const isFit = (event.key === "0" || event.code === "Digit0") && event.shiftKey;
    const isZoomKey = ["+", "=", "-", "_", "9"].includes(event.key) || isFit;
    if (!isZoomKey) return;
    const bounds = port.getBoundingClientRect();
    const entry = begin(bounds.left+port.clientWidth/2, bounds.top+port.clientHeight/2, true);
    if (!entry) return;
    event.preventDefault();
    const base = entry.animation?.target ?? entry.requested;
    const targetScale = isFit ? entry.initial/owner.multiplier() : event.key === "9" ? 1 :
      owner.clamp(event.key === "+" || event.key === "=" ? base*1.2 : base/1.2);
    entry.animation = { start: performance.now(), from: entry.requested, target: targetScale, fit: isFit };
    clearTimeout(timer);
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return settle();
    if (!frame) frame = requestAnimationFrame(draw);
  }
  function startComposition() { composing = true; cancel(); }
  function endComposition() { composing = false; }
  function onVisibility() { if (document.hidden) cancel(); }
  function interrupt() { if (preview) settle(); }
  const keyScope = port.closest<HTMLElement>(".ar-reader") ?? port;
  keyScope.addEventListener("keydown",key);
  port.addEventListener("wheel",wheel,{passive:false});
  port.addEventListener("pointerdown",interrupt,true);
  document.addEventListener("compositionstart",startComposition,true);
  document.addEventListener("compositionend",endComposition,true);
  document.addEventListener("visibilitychange",onVisibility);
  window.addEventListener("blur",cancel);
  return {
    cancel,
    active: () => !!preview,
    dispose() {
      disposed = true;
      cancel();
      keyScope.removeEventListener("keydown",key);
      port.removeEventListener("wheel",wheel);
      port.removeEventListener("pointerdown",interrupt,true);
      document.removeEventListener("compositionstart",startComposition,true);
      document.removeEventListener("compositionend",endComposition,true);
      document.removeEventListener("visibilitychange",onVisibility);
      window.removeEventListener("blur",cancel);
    },
  };
}
