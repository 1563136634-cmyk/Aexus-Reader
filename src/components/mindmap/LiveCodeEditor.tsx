import { useLayoutEffect, useRef } from "react";
import type { ClipboardEvent, DragEvent, KeyboardEvent } from "react";
import "./LiveCode.css";
import { useText } from "../../store/i18n";
import { useAexusStore } from "../../store/useAexusStore";
import { hasPrimaryModifier } from "../common/ShortcutCatalog";
import {
  indexCodeDocument, readCodeSelection, replaceCodeSelection, restoreRenderedSelection,
} from "./LiveCodeDocument";
import type { CodeSelection } from "./LiveCodeDocument";
import { measureOpticalAdvances, renderCodeDocument } from "./LiveCodeTypography";
import type { CodeLanguage } from "./LiveCodeTypography";

export type { CodeLanguage } from "./LiveCodeTypography";
interface Props {
  value: string;
  language: CodeLanguage;
  disabled: boolean;
  onEdit(value: string): void;
  onComposition(active: boolean): void;
  onCommit(): void;
  onHistory(redo: boolean): void;
}
const normalized = (value: string) => value.replace(/\r\n?/g,"\n");
function rangeAtPoint(doc: Document, x: number, y: number): {node:Node;offset:number}|null {
  const hit = doc as Document & {
    caretPositionFromPoint?(x:number,y:number):{offsetNode:Node;offset:number}|null;
    caretRangeFromPoint?(x:number,y:number):Range|null;
  };
  const point = hit.caretPositionFromPoint?.(x,y);
  if (point) return {node:point.offsetNode,offset:point.offset};
  const range = hit.caretRangeFromPoint?.(x,y);
  return range ? {node:range.startContainer,offset:range.startOffset} : null;
}
const activeLines = new WeakMap<HTMLElement,HTMLElement>();
function activeLine(editor: HTMLElement) {
  const focus = editor.ownerDocument.getSelection()?.focusNode;
  const element = focus?.nodeType === Node.ELEMENT_NODE ? focus as Element : focus?.parentElement;
  const line = element?.closest<HTMLElement>(".lc-line");
  const current = activeLines.get(editor);
  const next = line?.parentElement === editor ? line : current?.parentElement === editor ? current : editor.firstElementChild as HTMLElement|null;
  if (!next || next === current) return;
  current?.classList.remove("lc-current");
  next.classList.add("lc-current");
  activeLines.set(editor,next);
}
function revealCaret(editor: HTMLElement, viewport: HTMLElement) {
  if (editor.ownerDocument.activeElement !== editor) return;
  const selection = editor.ownerDocument.getSelection();
  if (!selection?.focusNode || !editor.contains(selection.focusNode)) return;
  const range = editor.ownerDocument.createRange();
  range.setStart(selection.focusNode,selection.focusOffset);
  range.collapse(true);
  const box = range.getBoundingClientRect(), visible = viewport.getBoundingClientRect();
  if (!box.height) return;
  if (box.top < visible.top) viewport.scrollTop += box.top-visible.top;
  else if (box.bottom > visible.bottom) viewport.scrollTop += box.bottom-visible.bottom;
}

export function LiveCodeEditor(props: Props) {
  const t = useText();
  const editor = useRef<HTMLDivElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const metricProbe = useRef<HTMLDivElement|null>(null);
  const current = useRef(props);
  current.current = props;
  const composed = useRef(false);
  const finishing = useRef(false);
  const settleTimer = useRef<number|undefined>(undefined);
  const latest = useRef(props.value);
  const internalDrag = useRef<{text:string;selection:CodeSelection}|null>(null);
  const painted = useRef<{text:string;language:CodeLanguage}|null>(null);
  const firstReveal = useRef(true);

  function paint(text: string, selection: CodeSelection|null, reveal = false) {
    const el = editor.current, view = viewport.current;
    if (!el || !view || composed.current) return;
    const count = renderCodeDocument(el,text,current.current.language);
    if (metricProbe.current) measureOpticalAdvances(el,metricProbe.current);
    view.style.setProperty("--lc-gutter",count >= 1000 ? "48px" : count >= 100 ? "42px" : "36px");
    painted.current = {text,language:current.current.language};
    if (selection && el.ownerDocument.activeElement === el) {
      restoreRenderedSelection(el,text,selection);
      if (reveal) revealCaret(el,view);
    }
    activeLine(el);
  }
  function publish(text: string) {
    if (text === latest.current) return;
    latest.current = text;
    current.current.onEdit(text);
  }
  function apply(text: string, selection: CodeSelection) {
    if (current.current.disabled || composed.current) return;
    publish(text);
    paint(text,selection,true);
  }
  function fromDOM(isMarked: boolean) {
    const el = editor.current;
    if (!el || current.current.disabled) return;
    if (finishing.current && !isMarked) { finishComposition(); return; }
    // Marked DOM belongs to the platform. A cancelled composition must not
    // publish a dirty draft or invalidate the workbook redo stack.
    if (composed.current || isMarked) return;
    const index = indexCodeDocument(el);
    const selection = readCodeSelection(el,index);
    publish(index.text);
    paint(index.text,selection);
  }
  function finishComposition() {
    const el = editor.current;
    if (!el || !finishing.current) return;
    finishing.current = false;
    window.clearTimeout(settleTimer.current);
    const index = indexCodeDocument(el), selection = readCodeSelection(el,index);
    // Publish once under the parse lock, then allow a flush of the final text.
    composed.current = false;
    publish(index.text);
    current.current.onComposition(false);
    el.dataset.composing = "false";
    paint(index.text,selection);
    if (el.ownerDocument.activeElement !== el) current.current.onCommit();
  }
  function compositionStart() {
    const el = editor.current;
    if (!el || current.current.disabled) return;
    if (finishing.current) finishComposition();
    composed.current = true;
    el.dataset.composing = "true";
    current.current.onComposition(true);
  }
  function compositionEnd() {
    if (!composed.current) return;
    finishing.current = true;
    // WebKit and Chromium can send the final non-marked input on opposite
    // sides of compositionend. Keep the live node until that input, or the
    // end of the native editing turn if the final input already arrived.
    settleTimer.current = window.setTimeout(finishComposition,24);
  }
  function selected() {
    const el = editor.current;
    if (!el) return null;
    const index = indexCodeDocument(el), selection = readCodeSelection(el,index);
    if (!selection) return null;
    return {text:index.text,selection};
  }
  function replaceSelection(insert: string) {
    const value = selected();
    if (!value) return;
    const next = replaceCodeSelection(value.text,value.selection,insert);
    apply(next.text,next.selection);
  }
  function indentOrBreak(tab: boolean, reverse = false) {
    const value = selected();
    if (!value) return;
    const {text,selection} = value;
    const start = Math.min(selection.anchor,selection.focus), end = Math.max(selection.anchor,selection.focus);
    const first = start === 0 ? 0 : text.lastIndexOf("\n",start-1)+1;
    const lineEnd = text.indexOf("\n",Math.max(start,end-1)), last = lineEnd < 0 ? text.length : lineEnd;
    if (tab) {
      const lines = text.slice(first,last).split("\n");
      const changed = lines.map(line => reverse ? line.replace(/^( {1,2}|\t)/,"") : "  "+line);
      const inserted = changed.join("\n"), oldLength = last-first;
      if (inserted === text.slice(first,last)) return;
      const a = Math.max(first,start+changed[0].length-lines[0].length);
      const b = end === start ? a : Math.max(a,end+inserted.length-oldLength);
      apply(text.slice(0,first)+inserted+text.slice(last),selection.anchor <= selection.focus ? {anchor:a,focus:b} : {anchor:b,focus:a});
      return;
    }
    const prefix = text.slice(first,start), indent = /^[\t ]*/.exec(prefix)![0];
    const bullet = current.current.language === "markdown" && /^([-*+] )(\[[ xX]\] )?/.exec(prefix.slice(indent.length));
    const empty = bullet && prefix === indent+bullet[0] && !text.slice(end,last).trim();
    const insert = empty ? indent : "\n"+indent+(bullet ? bullet[1]+(bullet[2] ? "[ ] " : "") : "");
    const from = empty ? first : start, caret = from + insert.length;
    apply(text.slice(0,from)+insert+text.slice(end),{anchor:caret,focus:caret});
  }
  function keydown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (finishing.current) finishComposition();
    if (composed.current) return;
    if (event.key === "Escape") { event.stopPropagation();event.currentTarget.blur();return; }
    const key = event.key.toLowerCase();
    const platform = useAexusStore.getState().platform;
    const isPrimary = hasPrimaryModifier(event, platform);
    const isRedoY = platform !== "macos" && isPrimary && key === "y" && !event.shiftKey;
    if (isPrimary && !event.altKey && (key === "z" || isRedoY)) {
      // The focused editor retains workbook history while its sheet is loading.
      event.preventDefault();event.stopPropagation();current.current.onHistory(isRedoY || event.shiftKey);return;
    }
    if (isPrimary && !event.altKey && !event.shiftKey && key === "a") {
      event.preventDefault();
      event.stopPropagation();
      const el = editor.current;
      if (el) {
        const index = indexCodeDocument(el);
        restoreRenderedSelection(el, index.text, { anchor: 0, focus: index.text.length });
        activeLine(el);
      }
      return;
    }
    if (current.current.disabled || event.ctrlKey || event.metaKey || event.altKey || (event.key !== "Enter" && event.key !== "Tab")) return;
    event.preventDefault();event.stopPropagation();
    indentOrBreak(event.key === "Tab",event.shiftKey);
  }
  function copy(event: ClipboardEvent<HTMLDivElement>, cut: boolean) {
    if (finishing.current) finishComposition();
    const value = selected();
    if (!value || value.selection.anchor === value.selection.focus || composed.current) return;
    const {anchor,focus} = value.selection;
    event.preventDefault();
    const source = value.text.slice(Math.min(anchor,focus),Math.max(anchor,focus));
    try {
      event.clipboardData.setData("text/plain",source);
      if (cut && !current.current.disabled) replaceSelection("");
    } catch {
      // Sandboxed or read-only clipboards must never turn Cut into Delete.
    }
  }
  function drop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    if (current.current.disabled || composed.current || !event.dataTransfer.types.includes("text/plain")) return;
    const dropped = event.dataTransfer.getData("text/plain");
    if (!dropped.length) return;
    const el = event.currentTarget, position = rangeAtPoint(el.ownerDocument,event.clientX,event.clientY);
    const index = indexCodeDocument(el);
    const insertion = position && index.offsetOf(position.node,position.offset);
    if (insertion == null) return;
    let text = index.text, start = insertion;
    const drag = internalDrag.current;
    if (drag && drag.text === text && !event.altKey && !event.ctrlKey) {
      const from = Math.min(drag.selection.anchor,drag.selection.focus), to = Math.max(drag.selection.anchor,drag.selection.focus);
      if (start >= from && start <= to) return;
      text = text.slice(0,from)+text.slice(to);
      if (start > to) start -= to-from;
    }
    el.focus({preventScroll:true});
    const next = replaceCodeSelection(text,{anchor:start,focus:start},dropped);
    internalDrag.current = null;
    apply(next.text,next.selection);
  }

  useLayoutEffect(() => {
    const el = editor.current, view = viewport.current;
    if (!el || !view) return;
    const doc = el.ownerDocument, probe = doc.createElement("div");
    probe.className = "lc-metrics-probe";
    probe.setAttribute("aria-hidden","true");
    view.append(probe);
    metricProbe.current = probe;
    function metrics() {
      if (!el || !view || !probe.isConnected) return;
      probe.style.lineHeight = "21.75px";
      const top = doc.createElement("span"), bottom = doc.createElement("span");
      top.textContent="M";bottom.textContent="M";
      probe.replaceChildren(top,"\n",bottom);
      const pitch = () => bottom.getBoundingClientRect().top-top.getBoundingClientRect().top;
      const needsScale = Math.abs(pitch()-21.75) > .15;
      if (needsScale) {
        probe.style.lineHeight="22px";
        const step=pitch();
        if (step>0) { view.dataset.integralPitch="true";view.style.setProperty("--lc-pitch-scale",String(21.75/step)); }
      } else { delete view.dataset.integralPitch;view.style.removeProperty("--lc-pitch-scale"); }
      probe.replaceChildren();
    }
    const measureHeight = () => {
      const track = (view.offsetWidth-view.clientWidth)+"px";
      if (view.style.getPropertyValue("--lc-track-width") !== track) view.style.setProperty("--lc-track-width",track);
      const last = el.lastElementChild;
      if (!last || !view.clientHeight) return;
      const scale = Number(view.style.getPropertyValue("--lc-pitch-scale")) || 1;
      if (view.dataset.integralPitch) {
        // The last line excludes the minimum height of the scroll spacer.
        const bottomInset = parseFloat(getComputedStyle(el).paddingBottom) || 0;
        const used = Math.ceil((last.getBoundingClientRect().bottom-el.getBoundingClientRect().top+bottomInset*scale)*100)/100 + "px";
        if (view.style.getPropertyValue("--lc-paper-height") !== used) view.style.setProperty("--lc-paper-height",used);
      }
      // TextKit initially reveals the first line in a scrollable document.
      // CSS centers the glyphs, so retain half the extra leading above them.
      if (firstReveal.current && painted.current?.text) {
        firstReveal.current = false;
        if (!view.scrollTop && doc.activeElement !== el && !composed.current && view.scrollHeight > view.clientHeight) {
          const style = getComputedStyle(el);
          const leading = parseFloat(style.lineHeight) - parseFloat(style.fontSize);
          view.scrollTop = Math.max(0,(parseFloat(style.paddingTop)-leading/2)*scale);
        }
      }
    };
    const fontReady = (event: FontFaceSetLoadEvent) => {
      if (!Array.from(event.fontfaces ?? []).some(font => font.family.includes("Live Code"))) return;
      metrics();measureOpticalAdvances(el,probe,true);measureHeight();
    };
    const changeSelection = () => activeLine(el);
    const before = (event: InputEvent) => {
      if (!event.cancelable || event.isComposing || current.current.disabled) return;
      if (finishing.current && /^(historyUndo|historyRedo|insertParagraph|insertLineBreak)$/.test(event.inputType)) finishComposition();
      if (composed.current) return;
      if (event.inputType === "historyUndo" || event.inputType === "historyRedo") {
        event.preventDefault(); current.current.onHistory(event.inputType === "historyRedo");
      } else if (event.inputType === "insertParagraph" || event.inputType === "insertLineBreak") {
        event.preventDefault();indentOrBreak(false);
      } else if (event.inputType.startsWith("format") || event.inputType === "insertOrderedList" || event.inputType === "insertUnorderedList") {
        event.preventDefault();
      }
    };
    metrics();measureHeight();doc.fonts.addEventListener("loadingdone",fontReady);
    const observer = new ResizeObserver(measureHeight);
    observer.observe(el);observer.observe(view);
    doc.addEventListener("selectionchange",changeSelection);
    el.addEventListener("beforeinput",before);
    return () => {
      window.clearTimeout(settleTimer.current);
      observer.disconnect();probe.remove();el.removeEventListener("beforeinput",before);
      metricProbe.current=null;
      doc.fonts.removeEventListener("loadingdone",fontReady);doc.removeEventListener("selectionchange",changeSelection);
      if (composed.current) { composed.current=false;finishing.current=false;current.current.onComposition(false); }
    };
  }, []);
  useLayoutEffect(() => {
    const el = editor.current;
    if (!el || composed.current || finishing.current) return;
    const next = normalized(props.value);
    latest.current = next;
    if (painted.current?.text === next && painted.current.language === props.language) return;
    const selection = el.ownerDocument.activeElement === el ? readCodeSelection(el) : null;
    paint(next,selection);
  }, [props.value,props.language]);

  return <div ref={viewport} className="lc-scroll">
    <div className="lc-sheet-height"><div className="lc-paper">
      <div ref={editor} className="lc-source-editor" data-livecode-editor="true" data-live-code-input="true"
        data-composing="false" role="textbox" aria-multiline="true" aria-readonly={props.disabled}
        aria-label={(props.language === "markdown" ? "Markdown" : "Mermaid")+t(" 实时代码"," live code")}
        contentEditable={!props.disabled} suppressContentEditableWarning spellCheck={false}
        autoCapitalize="off" autoCorrect="off" tabIndex={0}
        onCompositionStart={compositionStart} onCompositionEnd={compositionEnd} onInput={e=>fromDOM((e.nativeEvent as InputEvent).isComposing)}
        onKeyDown={keydown} onBlur={() => { if (!composed.current) current.current.onCommit(); }}
        onCopy={e=>copy(e,false)} onCut={e=>copy(e,true)}
        onPaste={e=>{
          e.preventDefault();
          if (finishing.current) finishComposition();
          if (composed.current || props.disabled || !e.clipboardData.types.includes("text/plain")) return;
          const pasted = e.clipboardData.getData("text/plain");
          if (pasted.length) replaceSelection(pasted);
        }}
        onDragStart={e=>{
          const value=selected();
          if (!value || value.selection.anchor===value.selection.focus || composed.current) return;
          internalDrag.current=value;
          e.dataTransfer.clearData();
          e.dataTransfer.setData("text/plain",value.text.slice(Math.min(value.selection.anchor,value.selection.focus),Math.max(value.selection.anchor,value.selection.focus)));
          e.dataTransfer.effectAllowed=props.disabled ? "copy" : "copyMove";
        }}
        onDragOver={e=>{ if (!props.disabled && e.dataTransfer.types.includes("text/plain")) e.preventDefault(); }}
        onDragEnd={()=>{internalDrag.current=null;}} onDrop={drop}/>
    </div></div>
  </div>;
}
