import { useEffect, useRef, type KeyboardEvent, type ReactNode } from "react";
import "./common.css";

interface DialogProps {
  title: string;
  variant: "search" | "shortcuts" | "theme-left" | "theme-right" | "reader-translation" | "updater";
  appearanceExpanded?: boolean;
  position?: {left:number;top:number;maxHeight?:number};
  onDismiss: () => void;
  onKeyDown?: (event: KeyboardEvent<HTMLDialogElement>) => void;
  children: ReactNode;
}

export function CommonDialog({ title, variant, appearanceExpanded, position, onDismiss, onKeyDown, children }: DialogProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const pointerOutside = useRef(false);
  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    const opener = document.activeElement;
    element.showModal();
    return () => {
      element.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);
  const isOutside = (clientX: number, clientY: number) => {
    const rect = dialog.current?.getBoundingClientRect();
    return !!rect && (clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom);
  };
  return <dialog ref={dialog} style={position} aria-modal="true" aria-label={title} data-appearance-expanded={appearanceExpanded} className={`ax-dialog ax-${variant}`}
    onCancel={event => { event.preventDefault(); onDismiss(); }}
    onPointerDown={event => { pointerOutside.current = event.target === event.currentTarget && isOutside(event.clientX, event.clientY); }}
    onClick={event => {
      const outside = pointerOutside.current;
      pointerOutside.current = false;
      if (outside && event.target === event.currentTarget && isOutside(event.clientX, event.clientY)) onDismiss();
    }}
    onKeyDown={event => {
      event.stopPropagation();
      if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      onKeyDown?.(event);
      if (event.defaultPrevented || event.key !== "Tab" || event.ctrlKey || event.metaKey || event.altKey) return;
      const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(
        'button,input,select,textarea,a[href],[tabindex]'
      )).filter(element => !element.matches(':disabled,[type="hidden"],[tabindex="-1"]') && element.getClientRects().length > 0);
      const first = controls[0], last = controls.at(-1), active = document.activeElement;
      if (first && last && (!event.currentTarget.contains(active) ||
          event.shiftKey && active === first || !event.shiftKey && active === last)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }
    }}>
    <div className="ax-dialog-inner">{children}</div>
  </dialog>;
}
