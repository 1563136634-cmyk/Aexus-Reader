import { useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import { TextCursor } from "lucide-react";
import { ReaderGlyph } from "../common/ReaderGlyph";
import { ReviewToolbarGlyph } from "./ReviewToolbarGlyph";
import { useAexusStore } from "../../store/useAexusStore";
import { hasPrimaryModifier } from "../common/ShortcutCatalog";
import type { Translate } from "./ReviewContent";

type Point = { x: number; y: number };
type Stroke = { points: Point[]; minX: number; maxX: number; minY: number; maxY: number };
type Drawing = Stroke[];
type Draft = { text: string; strokes: Drawing; undo: Drawing[]; redo: Drawing[] };
type Gesture = { id: number; erase: boolean; strokes: Drawing; points: Point[]; width: number; height: number };

const count = (drawing: Drawing) => drawing.reduce((size, stroke) => size + stroke.points.length, 0);
const retained = (draft: Draft) => [...draft.undo, draft.strokes, ...draft.redo]
  .reduce((size, drawing) => size + count(drawing), 0);

// Match ReviewScratchSession: one bounded, ephemeral collection per mounted review session.
export type ScratchSession = Map<string, Draft>;

function remember(session: ScratchSession, key: string, draft: Draft) {
  session.delete(key);
  session.set(key, draft);
  let total = 0;
  for (const row of session.values()) total += retained(row);
  for (const [id, row] of session) {
    if (session.size <= 24 && total <= 262144) break;
    if (id !== key) { session.delete(id); total -= retained(row); }
  }
}

function bounded(draft: Draft): Draft {
  const strokes = draft.strokes.slice(-128), undo = draft.undo.slice(-24), redo = draft.redo.slice(-24);
  let size = count(strokes);
  while (size > 65536) size -= strokes.shift()!.points.length;
  const next = { ...draft, strokes, undo, redo };
  while (retained(next) > 131072) {
    if (undo.length) undo.shift();
    else if (redo.length) redo.shift();
    else break;
  }
  return next;
}

function strokeOf(points: Point[]): Stroke {
  let minX = 1, maxX = 0, minY = 1, maxY = 0;
  for (const { x, y } of points) {
    minX = Math.min(minX, x); maxX = Math.max(maxX, x);
    minY = Math.min(minY, y); maxY = Math.max(maxY, y);
  }
  return { points, minX, maxX, minY, maxY };
}

function touched(stroke: Stroke, p: Point, w: number, h: number) {
  if (p.x < stroke.minX - 12/w || p.x > stroke.maxX + 12/w ||
      p.y < stroke.minY - 12/h || p.y > stroke.maxY + 12/h) return false;
  let a = stroke.points[0];
  for (const b of stroke.points) {
    const x = (p.x-a.x)*w, y = (p.y-a.y)*h, dx = (b.x-a.x)*w, dy = (b.y-a.y)*h;
    const length = dx*dx + dy*dy;
    const t = length ? Math.max(0, Math.min(1, (x*dx + y*dy)/length)) : 0;
    if ((x-t*dx)**2 + (y-t*dy)**2 <= 144) return true;
    a = b;
  }
  return false;
}

function paint(c: HTMLCanvasElement, drawing: Drawing, pointRun?: Point[]) {
  const ctx = c.getContext("2d");
  if (!ctx) return;
  const w = c.width, h = c.height;
  const ink = getComputedStyle(c).getPropertyValue("--primary-text").trim();
  ctx.globalCompositeOperation = "source-over";
  ctx.strokeStyle = ctx.fillStyle = ink || "#222";
  ctx.lineWidth = 2.1 * w / Math.max(1, c.clientWidth);
  ctx.lineCap = ctx.lineJoin = "round";
  if (!pointRun) ctx.clearRect(0, 0, w, h);
  for (const {points} of pointRun ? [{points: pointRun}] : drawing) {
    const first = points[0];
    if (!first) continue;
    ctx.beginPath();
    if (points.length === 1) {
      ctx.arc(first.x*w, first.y*h, ctx.lineWidth/2, 0, Math.PI*2);
      ctx.fill();
    } else {
      ctx.moveTo(first.x*w, first.y*h);
      for (let i=1; i<points.length; i++) ctx.lineTo(points[i].x*w, points[i].y*h);
      ctx.stroke();
    }
  }
}

export function Scratch({ session, cardId, t, close }: {
  session: ScratchSession; cardId: string; t: Translate; close: () => void;
}) {
  const [draft, setDraft] = useState<Draft>(() => session.get(cardId) ?? {text:"", strokes:[], undo:[], redo:[]});
  const [tool, setTool] = useState<"pen"|"typing"|"eraser">("pen");
  const typing = tool === "typing";
  const canvas = useRef<HTMLCanvasElement>(null), active = useRef<Gesture | null>(null);
  const theme = useAexusStore(s => s.theme);
  useLayoutEffect(() => { remember(session, cardId, draft); }, [session, cardId, draft]);
  useLayoutEffect(() => {
    const c = canvas.current!;
    const resize = () => {
      const width = Math.round(c.clientWidth * devicePixelRatio), height = Math.round(c.clientHeight * devicePixelRatio);
      if (width !== c.width || height !== c.height) { c.width = width; c.height = height; }
      const g = active.current;
      if (g) {
        g.width = Math.max(1, c.clientWidth);
        g.height = Math.max(1, c.clientHeight);
        paint(c, g.erase ? g.strokes : draft.strokes, g.erase ? undefined : g.points);
      } else {
        paint(c, draft.strokes);
      }
    };
    const observer = new ResizeObserver(resize);
    observer.observe(c);
    resize();
    return () => observer.disconnect();
  }, [draft.strokes, theme]);

  function commit(strokes: Drawing) {
    if (strokes === draft.strokes) return;
    setDraft(bounded({...draft, strokes, undo:[...draft.undo,draft.strokes], redo:[]}));
  }
  function undoStep(forward: boolean) {
    const source = forward ? draft.redo : draft.undo, strokes = source.at(-1);
    if (!strokes || active.current) return;
    setDraft(bounded({...draft, strokes,
      undo: forward ? [...draft.undo,draft.strokes] : draft.undo.slice(0,-1),
      redo: forward ? draft.redo.slice(0,-1) : [...draft.redo,draft.strokes]}));
  }
  useLayoutEffect(() => {
    if (typing) return;
    const keyboard = (e: KeyboardEvent) => {
      const platform = useAexusStore.getState().platform;
      const key = e.key.toLowerCase();
      const isRedoY = platform !== "macos" && key === "y" && !e.shiftKey;
      const isUndoOrRedoZ = key === "z";
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || !hasPrimaryModifier(e, platform) || e.altKey || (!isUndoOrRedoZ && !isRedoY) ||
        document.querySelector('dialog[open],[aria-modal="true"],input:focus,textarea:focus,select:focus,[contenteditable]:not([contenteditable="false"]):focus,[role="textbox"]:focus,[role=dialog],[role=menu]')) return;
      e.preventDefault();
      undoStep(isRedoY || e.shiftKey);
    };
    document.addEventListener("keydown", keyboard);
    return () => document.removeEventListener("keydown", keyboard);
  }, [typing,draft]);
  function sample(event: PointerEvent<HTMLCanvasElement>) {
    const g = active.current;
    if (!g || g.id !== event.pointerId) return;
    const c = event.currentTarget, b = c.getBoundingClientRect();
    const p = {x:Math.min(1,Math.max(0,(event.clientX-b.left)/g.width)),
      y:Math.min(1,Math.max(0,(event.clientY-b.top)/g.height))};
    if (g.erase) {
      const kept = g.strokes.filter(stroke => !touched(stroke, p, g.width, g.height));
      if (kept.length !== g.strokes.length) { g.strokes = kept; paint(c, kept); }
      return;
    }
    const last = g.points.at(-1);
    if (last && Math.hypot((p.x-last.x)*g.width, (p.y-last.y)*g.height) < .35) return;
    if (g.points.length >= 2048) g.points = g.points.filter((_,index)=>index%2===0);
    g.points.push(p);
    paint(c, [], last ? [last,p] : [p]);
  }
  function finish(event: PointerEvent<HTMLCanvasElement>) {
    const g = active.current;
    if (!g || g.id !== event.pointerId) return;
    active.current = null;
    commit(g.erase ? g.strokes : [...g.strokes,strokeOf(g.points)]);
  }
  return <div className="rv-scratch" data-typing={typing}>
    <canvas ref={canvas} aria-label={t("当前复习卡片的手写草稿","Scratch canvas")}
      onPointerDown={e=>{
        if (active.current || e.button !== 0) return;
        e.preventDefault();
        const c = e.currentTarget, b = c.getBoundingClientRect();
        if (!b.width || !b.height) return;
        c.setPointerCapture(e.pointerId);
        active.current = { id:e.pointerId, erase:tool==="eraser", strokes:draft.strokes, points:[], width:b.width, height:b.height };
        sample(e);
      }}
      onPointerMove={sample} onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish}/>
    {typing ? <textarea autoFocus maxLength={16384} aria-label={t("当前复习卡片的文字草稿","Scratch notes")}
      value={draft.text} onChange={e => setDraft({...draft,text:e.target.value})}/> :
      draft.text && <div className="rv-scratch-preview">{draft.text}</div>}
    <div className="rv-scratch-bar">
      <button title={t("画笔","Pen")} aria-pressed={tool==="pen"} onClick={()=>setTool("pen")}><ReviewToolbarGlyph kind="pencil"/></button>
      <button title={t("文字草稿","Type")} aria-pressed={typing} onClick={()=>setTool("typing")}><TextCursor size={15}/></button>
      <button title={t("橡皮","Eraser")} aria-pressed={tool==="eraser"} onClick={()=>setTool("eraser")}><ReaderGlyph kind="eraser" size={15}/></button>
      <button title={t("撤销手写草稿","Undo drawing")} disabled={typing||!draft.undo.length} onClick={()=>undoStep(false)}><ReviewToolbarGlyph kind="undo"/></button>
      <button title={t("重做手写草稿","Redo drawing")} disabled={typing||!draft.redo.length} onClick={()=>undoStep(true)}><ReaderGlyph kind="redo" size={15}/></button>
      <button disabled={typing||!draft.strokes.length} onClick={()=>commit([])}>{t("清空手写","Clear ink")}</button>
      <button title={t("关闭草稿","Close scratchpad")} onClick={close}><ReaderGlyph kind="close" size={12}/></button>
    </div>
  </div>;
}
