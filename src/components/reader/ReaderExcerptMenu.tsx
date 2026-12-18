import { useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useText } from "../../store/i18n";
import "./ReaderExcerptMenu.css";

export type ExcerptPageMargin = "none" | "right" | "both";

export interface ExcerptMenuItem {
  id: string;
  title: string;
  run: () => void;
  disabled?: boolean;
  destructive?: boolean;
}

interface Props {
  id: string;
  anchor: RefObject<HTMLButtonElement | null>;
  existing: boolean;
  beforeMargin: ExcerptMenuItem[];
  afterMargin: ExcerptMenuItem[];
  finalActions: ExcerptMenuItem[];
  margin: ExcerptPageMargin;
  onMargin: (value: ExcerptPageMargin) => void;
  busy: boolean;
  onClose: () => void;
}

/** The native excerpt overflow is a separate popover, not an expanded toolbar row. */
export function ReaderExcerptMenu({ id, anchor, existing, beforeMargin, afterMargin, finalActions, margin, onMargin, busy, onClose }: Props) {
  const t = useText();
  const host = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  const focused = useRef(false);
  close.current = onClose;
  const [position, setPosition] = useState<{ left: number; top: number; height: number; arrow: number; below: boolean }>();

  useLayoutEffect(() => {
    const trigger = anchor.current;
    const element = host.current;
    if (!trigger || !element) return;
    const reader = trigger.closest<HTMLElement>(".ar-reader");
    const hud = trigger.closest<HTMLElement>(".ar-excerpt-hud");
    const view = reader?.querySelector<HTMLElement>(".ar-reader-scroll");
    function place() {
      if (!trigger?.isConnected || !element?.isConnected) { close.current(); return; }
      const rect = trigger.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0 || reader?.offsetWidth === 0) { close.current(); return; }
      const hudRect = hud?.isConnected ? hud.getBoundingClientRect() : rect;
      const anchorTop = Math.min(rect.top, hudRect.top);
      const anchorBottom = Math.max(rect.bottom, hudRect.bottom);
      const padding = 8;
      const topSafe = Math.max(padding, (view?.getBoundingClientRect().top ?? 0) + 6);
      const width = Math.min(244, window.innerWidth - padding * 2);
      const scroller = element.querySelector<HTMLElement>(".ar-excerpt-menu-scroll");
      let measured = 0;
      if (scroller) {
        const prevHostHeight = element.style.height;
        const prevScrollHeight = scroller.style.height;
        element.style.height = "auto";
        scroller.style.height = "auto";
        measured = Math.ceil(scroller.scrollHeight) + 2;
        scroller.style.height = prevScrollHeight;
        element.style.height = prevHostHeight;
      }
      const natural = measured > 2 ? measured : (existing ? 480 : 420);
      const preferred = Math.min(Math.max(120, window.innerHeight - topSafe - padding - 16), natural);
      const above = Math.max(0, anchorTop - topSafe - 6);
      const below = Math.max(0, window.innerHeight - anchorBottom - padding - 6);
      const opensBelow = below >= preferred || (above < preferred && below >= above);
      const height = Math.min(preferred, Math.max(0, opensBelow ? below : above));
      const left = Math.max(padding, Math.min(window.innerWidth - width - padding, rect.left + rect.width / 2 - width / 2));
      setPosition({ left, top: opensBelow ? anchorBottom + 6 : Math.max(topSafe, anchorTop - height - 6),
        height, arrow: Math.max(12, Math.min(width - 12, rect.left + rect.width / 2 - left)), below: opensBelow });
    }
    place();
    const raf = requestAnimationFrame(place);
    function dismiss(event: PointerEvent) {
      if (event.target instanceof Node && !element?.contains(event.target) && !trigger?.contains(event.target)) close.current();
    }
    document.addEventListener("pointerdown", dismiss, true);
    window.addEventListener("resize", place);
    view?.addEventListener("scroll", place, { passive: true });
    const observer = new ResizeObserver(place);
    if (reader) observer.observe(reader);
    if (hud) observer.observe(hud);
    const mut = hud ? new MutationObserver(place) : null;
    if (hud && mut) mut.observe(hud, { attributes: true, attributeFilter: ["style", "data-above", "data-anchored"] });
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener("pointerdown", dismiss, true);
      window.removeEventListener("resize", place);
      view?.removeEventListener("scroll", place);
      observer.disconnect();
      mut?.disconnect();
      if (trigger.isConnected && (element.contains(document.activeElement) || document.activeElement === document.body)) trigger.focus({ preventScroll: true });
    };
  }, [anchor, existing]);

  useLayoutEffect(() => {
    if (!position || focused.current) return;
    const element = host.current;
    if (!element) return;
    focused.current = true;
    (element.querySelector<HTMLButtonElement>("button:not(:disabled)") ?? element).focus({ preventScroll: true });
  }, [position]);

  const run = (action: () => void) => { close.current(); action(); };
  const item = (value: ExcerptMenuItem) => <button key={value.id} type="button" role="menuitem"
    data-excerpt-menu-action={value.id} data-destructive={value.destructive || undefined}
    disabled={busy || value.disabled} onClick={() => run(value.run)}>{value.title}</button>;

  return createPortal(<div ref={host} id={id} className="ar-excerpt-menu" data-excerpt-overflow="true"
    data-below={position?.below} data-existing={existing} role="menu" aria-label={t("更多摘录操作", "More excerpt actions")} tabIndex={-1}
    style={position ? { left: position.left, top: position.top, height: position.height, "--excerpt-menu-arrow": position.arrow + "px" } as CSSProperties : { visibility: "hidden" }}
    onPointerDown={event => event.stopPropagation()}
    onKeyDown={event => {
      event.stopPropagation();
      if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      if (event.key === "Escape" || event.key === "Tab") {
        event.preventDefault(); close.current(); anchor.current?.focus({ preventScroll: true }); return;
      }
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
      const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
      if (!buttons.length) return;
      event.preventDefault();
      const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
      const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 :
        event.key === "ArrowDown" ? (index + 1) % buttons.length : (index < 0 ? buttons.length - 1 : (index + buttons.length - 1) % buttons.length);
      buttons[next].focus({ preventScroll: true }); buttons[next].scrollIntoView({ block: "nearest" });
    }}>
    <div className="ar-excerpt-menu-scroll">
      {beforeMargin.map(item)}
      <hr role="separator"/>
      <div className="ar-excerpt-menu-label">{t("页面外边距", "Page margins")}</div>
      <div className="ar-excerpt-menu-margins" role="group" aria-label={t("页面外边距", "Page margins")}>
        {([["right", "右侧", "Right"], ["both", "两侧", "Both"], ["none", "收起", "None"]] as const).map(([value, zh, en]) =>
          <button key={value} type="button" role="menuitemradio" aria-checked={margin === value}
            aria-label={t(value === "both" ? "双侧页边距" : value === "none" ? "还原页边距" : "右侧页边距", en + " page margin")} data-excerpt-margin={value}
            disabled={busy} onClick={() => run(() => onMargin(value))}>{t(zh, en)}</button>)}
      </div>
      <hr role="separator"/>
      {afterMargin.map(item)}
      <hr role="separator"/>
      {finalActions.map(item)}
    </div>
  </div>, anchor.current?.closest("dialog[open]") ?? document.body);
}
