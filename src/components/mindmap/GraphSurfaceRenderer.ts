import type { LayoutNode, Sheet, SheetLayout, Topic } from "../../types/aexus";
import { screen, resizedWidth, type buildIndex, type Box, type Camera, type Point } from "./GraphSurfaceGeometry";
import type { GraphSurfaceMotion } from "./GraphSurfaceMotion";
import { paintScene, type PaintOptions } from "./GraphSurfacePaint";
import { dropCue, type DropTarget } from "./GraphSurfaceTransient";
import type { CanvasPaintRecord } from "./MapCanvasLive";
import { previewCalloutLayout, previewRelationshipLayout, type GraphRelationshipDragPreview } from "./GraphAnnotationNavigation";
import type { GraphCalloutDragPreview } from "./useGraphCalloutDrag";

export interface GraphSurfacePaintRecord extends CanvasPaintRecord {
  sceneKey: object;
  targetLayout: SheetLayout;
  targetCamera: Camera;
  drawAtScale(ctx: CanvasRenderingContext2D, scale: number): void;
}

type ScenePaint = Omit<PaintOptions,
  "width" | "height" | "camera" | "viewport" | "searchOpacity" | "ghostAlpha" | "dropCue" | "drop" | "images"
> & { images: ReadonlyMap<string, HTMLImageElement> };

export interface GraphSurfaceScene {
  sceneKey: object;
  sheet: Sheet;
  layout: SheetLayout | null;
  relationshipPreview?:GraphRelationshipDragPreview|null;
  calloutPreview?:GraphCalloutDragPreview|null;
  topics: Map<string, Topic>;
  index: ReturnType<typeof buildIndex>;
  view: Camera;
  viewport: { width: number; height: number; dpr: number; usable: number };
  paint: ScenePaint;
  mediaReady: boolean;
  feedback: {
    dimmed: ReadonlySet<string> | null;
    drop: DropTarget | null;
  };
  resizing: { nodeId: string; start: Point; at: Point; leftEdge: boolean } | null;
}

interface CurrentValue<T> { current: T }

export interface GraphSurfaceRenderState {
  canvas: HTMLCanvasElement;
  frames: ReturnType<typeof createGraphFrame>;
  motion: GraphSurfaceMotion;
  animateTo: Readonly<CurrentValue<{ camera: Camera; duration: number } | null>>;
  lastPaint: CurrentValue<GraphSurfacePaintRecord | null>;
  renderedScene: CurrentValue<object | null>;
  hoverRequests: CurrentValue<{ full: boolean; rects: Map<string,Box> }>;
  zoomHUD: HTMLSpanElement | null;
  editor: {
    input: Readonly<CurrentValue<HTMLTextAreaElement | null>>;
    topic: Readonly<CurrentValue<{ id: string } | null>>;
    positionAnnotation?(layout:SheetLayout|null,view:Camera):void;
  };
  renderNow: CurrentValue<(() => void) | null>;
}

const FRAME_FALLBACK_MS = 64;

// Scene changes replace the callback, never the pending frame's deadline.
// The timer also covers hidden windows where rAF can be suspended.
export function createGraphFrame() {
  let frame = 0, timer = 0, pending: (() => void) | null = null;
  function cancel() {
    if (!pending) return;
    cancelAnimationFrame(frame);
    window.clearTimeout(timer);
    pending = null;
  }
  function flush() {
    const next = pending;
    cancel();
    next?.();
  }
  function schedule(next: () => void) {
    if (!pending) {
      frame = requestAnimationFrame(flush);
      timer = window.setTimeout(flush, FRAME_FALLBACK_MS);
    }
    pending = next;
  }
  return {schedule, cancel};
}
const VIEWPORT_OVERSCAN = 48;
const RESIZE_OUTLINE_WIDTH = 1.5;
const RESIZE_OUTLINE_DASH = [4, 3];
const EDITOR_LIMITS = { width: 44, height: 25, minFont: 10, maxFont: 100 };

function worldViewport(camera: Camera, width: number, height: number, left = 0, top = 0): Box {
  return {
    x: (left - camera.x - VIEWPORT_OVERSCAN) / camera.scale,
    y: (top - camera.y - VIEWPORT_OVERSCAN) / camera.scale,
    width: (width + VIEWPORT_OVERSCAN * 2) / camera.scale,
    height: (height + VIEWPORT_OVERSCAN * 2) / camera.scale,
  };
}

function paintWidthPreview(ctx: CanvasRenderingContext2D, scene: GraphSurfaceScene, view: Camera): void {
  const resizing = scene.resizing;
  if (!resizing) return;
  const node = scene.index.byId.get(resizing.nodeId);
  if (!node) return;
  const width = resizedWidth(node.width, resizing.at.x - resizing.start.x, view.scale, resizing.leftEdge);
  const at = screen({ x: node.x + (node.width - width) / 2, y: node.y }, view);
  ctx.strokeStyle = scene.paint.accent;
  ctx.lineWidth = RESIZE_OUTLINE_WIDTH;
  ctx.setLineDash(RESIZE_OUTLINE_DASH);
  ctx.beginPath();
  ctx.roundRect(at.x, at.y, width * view.scale, node.height * view.scale, 8 * view.scale);
  ctx.stroke();
  ctx.setLineDash([]);
}

function positionEditor(input: HTMLTextAreaElement, topicId: string, layout: SheetLayout | null, view: Camera): void {
  const node = layout?.nodes.find(item => item.id === topicId);
  if (!node) return;
  const at = screen(node, view), scale = view.scale;
  input.style.left = at.x + "px";
  input.style.top = at.y + "px";
  input.style.width = Math.max(EDITOR_LIMITS.width, node.width * scale) + "px";
  input.style.height = Math.max(EDITOR_LIMITS.height, node.height * scale) + "px";
  input.style.fontSize = Math.min(EDITOR_LIMITS.maxFont, Math.max(EDITOR_LIMITS.minFont, node.fontSize * scale)) + "px";
}

/**
 * Own the scheduled paints for one committed React scene. The returned cleanup
 * revokes only this driver; immutable paint receipts keep their sampled frame.
 */
export function startGraphSurfaceRenderer(scene: GraphSurfaceScene, state: GraphSurfaceRenderState): () => void {
  const { canvas, motion } = state;
  const { sheet, layout, topics, view, paint, sceneKey } = scene;
  const { width, height, dpr, usable } = scene.viewport;
  let stopped = false;
  const { frames } = state;

  function render(): void {
    if (stopped) return;
    frames.cancel();
    const transition = state.animateTo.current;
    motion.targets(layout, view, transition?.camera === view ? transition.duration : 0);
    const presentation = previewCalloutLayout(previewRelationshipLayout(motion.layout,scene.relationshipPreview??null),scene.calloutPreview??null);
    const presentedCamera = motion.camera;
    const { drop, dimmed } = scene.feedback;
    const target = drop ? scene.index.byId.get(drop.target) : undefined;
    const dragged = paint.drag;
    const cue = target && drop && dragged ? dropCue(target, drop, layout?.nodes[0], dragged.at, presentedCamera.scale) : null;
    const now=motion.now(),reduced=matchMedia("(prefers-reduced-motion: reduce)").matches;
    motion.feedback.targets(now, reduced, dimmed, dragged?.id ?? null, cue);
    const hoverProgress=motion.feedback.sampleHover(now,reduced,paint.hover,paint.hoverBadge);
    if(state.zoomHUD && state.lastPaint.current?.view.scale!==presentedCamera.scale){
      const percent=presentedCamera.scale*100;
      state.zoomHUD.textContent=percent.toFixed(percent<10?1:0)+"%";
    }
    const { opacity: searchOpacity, ghost: ghostAlpha, cue: presentedCue } = motion.feedback;

    const pixelWidth = Math.max(1, Math.round(width * dpr));
    const pixelHeight = Math.max(1, Math.round(height * dpr));
    if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
    if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
    const context = canvas.getContext("2d");
    if (!context) return;

    function draw(ctx: CanvasRenderingContext2D, camera: Camera, logicalWidth = width, logicalHeight = height, backing = dpr, branchViewport?: Box, screenClip?: Box): void {
      ctx.setTransform(backing, 0, 0, backing, 0, 0);
      const padX = branchViewport ? Math.max(260, 48 / Math.max(0.1, camera.scale)) : 0;
      const padY = branchViewport ? Math.max(64, 48 / Math.max(0.1, camera.scale)) : 0;
      const viewport = branchViewport
        ? { x: branchViewport.x - padX, y: branchViewport.y - padY, width: branchViewport.width + padX * 2, height: branchViewport.height + padY * 2 }
        : worldViewport(camera, logicalWidth, logicalHeight);
      paintScene(ctx, sheet, presentation, topics, {
        ...paint, width: logicalWidth, height: logicalHeight, camera, viewport,
        index: presentation?.nodes === layout?.nodes ? scene.index : undefined,
        searchOpacity, ghostAlpha, hoverProgress, dropCue: presentedCue,
        drop: drop?.side === "child" ? drop.target : null,
      }, branchViewport, screenClip);
      paintWidthPreview(ctx, scene, camera);
    }

    const requested = state.hoverRequests.current;

    if (!motion.running && state.renderedScene.current === sceneKey && !requested.full && requested.rects.size) {
      context.save();
      context.setTransform(dpr, 0, 0, dpr, 0, 0);
      context.beginPath();
      let left = width, top = height, right = 0, bottom = 0;
      for (const rect of requested.rects.values()) {
        context.rect(rect.x, rect.y, rect.width, rect.height);
        left = Math.min(left, rect.x);
        top = Math.min(top, rect.y);
        right = Math.max(right, rect.x + rect.width);
        bottom = Math.max(bottom, rect.y + rect.height);
      }
      context.clip();
      // Only branch bounds enclose every painted stroke. Task labels can extend beyond their node.
      const branches = worldViewport(presentedCamera, right - left, bottom - top, left, top);
      draw(context, presentedCamera, width, height, dpr, branches, { x: left, y: top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) });
      context.restore();
    } else draw(context, presentedCamera);
    // Reuse the same clipped damage until the 110 ms hover fade completes.
    if(!motion.feedback.fading||state.renderedScene.current!==sceneKey||motion.running){
      requested.full=false;
      requested.rects.clear();
    }else for(const id of requested.rects.keys())if(!hoverProgress.has(id))requested.rects.delete(id);
    state.renderedScene.current = sceneKey;

    const input = state.editor.input.current, editing = state.editor.topic.current;
    if (input && editing) positionEditor(input, editing.id, presentation, presentedCamera);
    state.editor.positionAnnotation?.(presentation,presentedCamera);

    state.lastPaint.current = layout && presentation && scene.mediaReady && document.fonts.status !== "loading" ? {
      sceneKey, layout: presentation, targetLayout: layout, sheet,
      view: presentedCamera, targetCamera: view, selected: paint.selected, images: paint.images,
      searchMatches: paint.searchMatches,
      imagePreview: paint.imagePreview, usable, height, width, pixelWidth, pixelHeight, dpr,
      totalTopicCount: topics.size, draw,
      drawAtScale: (ctx, scale) => draw(ctx, presentedCamera, width, height, scale),
    } : null;
    if (motion.realtime || (!motion.manual && motion.feedback.fading)) frames.schedule(render);
  }

  state.renderNow.current = render;
  if (state.lastPaint.current) frames.schedule(render);
  else render();
  return () => {
    // A replacement scene inherits the pending deadline. Unmount cancels it.
    stopped = true;
    if (state.renderNow.current === render) state.renderNow.current = null;
  };
}
