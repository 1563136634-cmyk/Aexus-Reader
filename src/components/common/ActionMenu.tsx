import { Fragment, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { canUseNativeContextMenu, showNativeContextMenu, type NativeMenuSpec } from "../../api/nativeContextMenu";
import "./ActionMenu.css";

export type ActionItem = {
  controlId?: string;
  actionKey?: string;
  title: string;
  icon?: React.ReactNode;
  heading?: string;
  shortcut?: string;
  destructive?: boolean;
  disabled?: boolean;
  checked?: boolean;
  toggle?: boolean;
  separatorBefore?: boolean;
  accelerator?: string;
} & ({run:()=>void; children?:never} | {children:ActionItem[]; run?:never});

const VIEWPORT_INSET = 6;
const ANCHOR_GAP = 3;

function toNativeSpecs(items: ActionItem[], handlers: Map<string, () => void>, prefix = "a"): NativeMenuSpec[] {
  const out: NativeMenuSpec[] = [];
  items.forEach((item, index) => {
    if (item.separatorBefore && out.length > 0) {
      out.push({ kind: "separator" });
    }
    const id = `${prefix}_${index}`;
    if (item.children) {
      out.push({
        kind: "submenu",
        label: item.title,
        enabled: !item.disabled,
        items: toNativeSpecs(item.children, handlers, id),
      });
    } else {
      handlers.set(id, item.run);
      out.push({
        kind: "item",
        id,
        label: item.title,
        enabled: !item.disabled,
        checked: item.checked,
        accelerator: item.accelerator,
      });
    }
  });
  return out;
}

export function ActionMenu({ anchor, items, surface, trigger, container, close }: {
  anchor: DOMRect;
  surface?: string;
  items: ActionItem[];
  trigger?: HTMLElement | RefObject<HTMLElement | null> | null;
  container?: Element | null;
  close: () => void;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const dismissMenu = useRef(close);
  const triggerRef = useRef(trigger);
  const itemsRef = useRef(items);
  const restoreFocus = useRef<Element | null>(null);
  const previousPath = useRef<number[]>([]);
  useLayoutEffect(() => {
    dismissMenu.current = close;
    triggerRef.current = trigger;
    itemsRef.current = items;
  }, [close, trigger, items]);
  const isPointerAnchor = anchor.width === 0 && anchor.height === 0;
  const popover = surface === "library-creation" || surface === "library-review-options";
  // Genuine OS native menu (NSMenu / TrackPopupMenu) is used for right-click context menus (0x0 pointer anchor);
  // toolbar dropdowns (non-zero button rect) render as themed in-app popovers matching Swift ReaderCustomPopoverButton.
  const [useDomFallback, setUseDomFallback] = useState(() => !isPointerAnchor || !canUseNativeContextMenu());
  const [submenuPath, setSubmenuPath] = useState<number[]>([]);
  const [position, setPosition] = useState({ top: VIEWPORT_INSET, left: VIEWPORT_INSET });

  useEffect(() => {
    if (useDomFallback) return;
    let cancelled = false;
    // One OS popup per opening. A StrictMode cleanup can cancel before the native call.
    queueMicrotask(() => {
      if (cancelled) return;
      const handlers = new Map<string, () => void>();
      const specs = toNativeSpecs(itemsRef.current, handlers);
      void showNativeContextMenu(specs, null).then(result => {
        if (cancelled) return;
        if (!result.handled) {
          setUseDomFallback(true);
          return;
        }
        dismissMenu.current();
        if (result.selectedId) handlers.get(result.selectedId)?.();
      });
    });
    return () => {
      cancelled = true;
    };
  }, [anchor.left, anchor.top, surface, useDomFallback]);

  useLayoutEffect(() => {
    if (!useDomFallback) return;
    const element = menu.current;
    if (!element) return;
    const place = () => {
      const { width, height } = element.getBoundingClientRect();
      const below = anchor.bottom + (popover ? 16 : ANCHOR_GAP);
      const preferredTop = below + height <= window.innerHeight - VIEWPORT_INSET
        ? below : anchor.top - height - ANCHOR_GAP;
      const top = Math.max(VIEWPORT_INSET, Math.min(preferredTop, window.innerHeight - height - VIEWPORT_INSET));
      const inset = popover ? 16 : VIEWPORT_INSET;
      const x = popover ? anchor.left + (anchor.width-width)/2 : anchor.left;
      const left = Math.max(inset, Math.min(x, window.innerWidth - width - inset));
      setPosition(current => current.top === top && current.left === left ? current : { top, left });
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(element);
    return () => observer.disconnect();
  }, [anchor.left, anchor.top, anchor.bottom, anchor.width, popover, submenuPath, useDomFallback]);

  useLayoutEffect(() => {
    if (useDomFallback && !menu.current?.contains(document.activeElement)) restoreFocus.current = document.activeElement;
  }, [useDomFallback]);

  useEffect(() => {
    if (!useDomFallback) return;
    const previous = restoreFocus.current;
    const element = menu.current;
    function dismiss(event: PointerEvent) {
      const target = event.target as Node | null;
      if (element?.contains(target)) return;
      const trig = triggerRef.current;
      const trigEl = trig && "current" in trig ? trig.current : trig;
      if (trigEl && target && trigEl.contains(target)) return;
      dismissMenu.current();
    }
    const reposition = () => dismissMenu.current();
    document.addEventListener("pointerdown", dismiss, true);
    window.addEventListener("resize", reposition);
    return () => {
      document.removeEventListener("pointerdown", dismiss, true);
      window.removeEventListener("resize", reposition);
      if (previous instanceof HTMLElement && previous.isConnected && document.activeElement === document.body) {
        previous.focus({ preventScroll: true });
      }
    };
  }, [useDomFallback]);

  useLayoutEffect(() => {
    const element = menu.current;
    if (!useDomFallback || !element) return;
    const oldPath = previousPath.current;
    previousPath.current = submenuPath;
    const active = document.activeElement;
    if (oldPath === submenuPath && active !== element && element.contains(active) &&
        !(active instanceof HTMLButtonElement && active.disabled)) return;
    const parentIndex = oldPath.length > submenuPath.length ? oldPath[submenuPath.length] : undefined;
    const parent = parentIndex === undefined ? null :
      element.querySelector<HTMLButtonElement>(`button[data-menu-index="${parentIndex}"]:not(:disabled)`);
    const target = parent ?? element.querySelector<HTMLButtonElement>("button[data-menu-index]:not(:disabled)")
      ?? element.querySelector<HTMLButtonElement>("button:not(:disabled)") ?? element;
    target.focus({ preventScroll: true });
    if (target !== element) target.scrollIntoView({ block: "nearest" });
  }, [items, submenuPath, useDomFallback]);

  if (!useDomFallback) {
    return null;
  }

  let currentItems = items;
  let currentHeader: string | null = null;
  for (const idx of submenuPath) {
    const parent = currentItems[idx];
    if (parent?.children?.length) {
      currentHeader = parent.title;
      currentItems = parent.children;
    } else {
      break;
    }
  }

  const triggerEl = trigger && "current" in trigger ? trigger.current : trigger;
  const portalTarget = container ?? triggerEl?.closest("dialog[open]") ?? document.body;
  return createPortal(<div className="ax-action-menu al-menu" role="menu" tabIndex={-1}
    data-library-menu={surface}
    data-control-id={surface === "library-filter" ? "reader.library.filterPopover" : surface === "library-creation" ? "reader.library.creationPopover" : undefined}
    ref={menu} style={position} onKeyDown={event => {
      if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      if (submenuPath.length && (event.key === "ArrowLeft" || event.key === "Escape")) {
        event.preventDefault();
        event.stopPropagation();
        setSubmenuPath(path => path.slice(0, -1));
        return;
      }
      if (event.key === "Escape" || event.key === "Tab") {
        if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); }
        close();
        return;
      }
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const entries = Array.from(menu.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []);
      if (!entries.length) return;
      const index = entries.indexOf(document.activeElement as HTMLButtonElement);
      const branch = entries[index];
      if (event.key === "ArrowRight" && branch?.getAttribute("aria-haspopup") === "menu") {
        event.preventDefault();
        event.stopPropagation();
        branch.click();
        return;
      }
      const next = event.key === "Home" ? 0 : event.key === "End" ? entries.length - 1
        : event.key === "ArrowDown" ? (index + 1) % entries.length
        : event.key === "ArrowUp" ? (index < 0 ? entries.length - 1 : (index + entries.length - 1) % entries.length)
        : null;
      if (next !== null) {
        event.preventDefault();
        event.stopPropagation();
        entries[next].focus();
      }
    }}>
    {popover && position.top>=anchor.bottom && <i className="ax-menu-arrow" style={{left:anchor.left+anchor.width/2-6,top:position.top-6}}/>}
    {currentHeader && <>
      <button type="button" role="menuitem" onClick={() => setSubmenuPath(p => p.slice(0, -1))}>‹ {currentHeader}</button>
      <hr role="separator"/>
    </>}
    {currentItems.map((item, index) => <Fragment key={item.controlId ?? item.actionKey ?? `${item.title}:${index}`}>
      {item.separatorBefore && <hr role="separator"/>}
      {item.heading && <strong>{item.heading}</strong>}
      <button type="button" data-menu-index={index} aria-haspopup={item.children?.length ? "menu" : undefined}
        data-control-id={item.controlId} data-library-action={item.actionKey}
        role={item.toggle ? "menuitemcheckbox" : item.checked === undefined ? "menuitem" : "menuitemradio"} aria-checked={item.checked}
        disabled={item.disabled} className={item.destructive ? "al-danger" : undefined}
        onClick={() => {
          if (item.children) { setSubmenuPath(p => [...p, index]); return; }
          close();
          item.run();
        }}>
        {item.icon}{item.title}
        {item.shortcut && <kbd>{item.shortcut}</kbd>}
        {item.checked && <span aria-hidden="true" className="ax-menu-check">✓</span>}
        {item.children && <span aria-hidden="true" className="ax-menu-next">›</span>}
      </button>
    </Fragment>)}
  </div>, portalTarget);
}
