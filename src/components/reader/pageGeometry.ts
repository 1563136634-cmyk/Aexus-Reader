import type { CodablePoint, CodableRect, Excerpt, PdfTextSpan } from "../../types/aexus";
import { captureQuoteStart, quoteStart } from "./epubTextAnchor";

export const unit = (value: number) => Math.max(0, Math.min(1, value));
export function atPointer(x: number, y: number, box: DOMRect): CodablePoint {
  return { x: unit((x - box.left) / box.width), y: unit((y - box.top) / box.height) };
}
export function bounds(points: CodablePoint[]): CodableRect {
  let left = 1, right = 0, top = 1, bottom = 0;
  for (const p of points) {
    left = Math.min(left, p.x); right = Math.max(right, p.x);
    top = Math.min(top, p.y); bottom = Math.max(bottom, p.y);
  }
  return { x: left, y: top, width: Math.max(0, right - left), height: Math.max(0, bottom - top), isNormalized: true };
}

// Inverse of PDFium's displayed-bitmap-to-PDF transform, including the CropBox origin and page rotation.
export function rasterPoint(p:CodablePoint,w:number,h:number,matrix?:readonly number[]):CodablePoint{
  if(matrix?.length===6){const [a,b,c,d,e,f]=matrix,det=a*d-b*c;
    if(Number.isFinite(det)&&Math.abs(det)>1e-9){const x=p.x-e,y=p.y-f;return {x:(d*x-c*y)/det,y:(a*y-b*x)/det};}}
  return {x:p.x/w,y:1-p.y/h};
}
export function pageRect(r: CodableRect, w: number, h: number,matrix?:readonly number[]): CodableRect {
  if (r.isNormalized || (r.isNormalized === undefined && Math.max(r.x, r.y, r.width, r.height) <= 1)) return r;
  const pts=[{x:r.x,y:r.y},{x:r.x+r.width,y:r.y},{x:r.x+r.width,y:r.y+r.height},{x:r.x,y:r.y+r.height}].map(p=>rasterPoint(p,w,h,matrix));
  const xs=pts.map(p=>p.x),ys=pts.map(p=>p.y),x=Math.min(...xs),y=Math.min(...ys);return {x,y,width:Math.max(...xs)-x,height:Math.max(...ys)-y,isNormalized:true};
}
export function selectionIn(surface: HTMLElement) {
  const selection = window.getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  if (!surface.contains(range.startContainer) || !surface.contains(range.endContainer)) return null;
  const rects = rangeGeometry(surface,range);
  const text = selection.toString().trim();
  return text && rects.length ? { text, rects, textGeometryAnchor:captureQuoteStart(surface,range) } : null;
}
export function hasUsableOutline(outline?: readonly CodablePoint[]): outline is readonly CodablePoint[] {
  if (!outline || outline.length < 3) return false;
  let twiceArea = 0;
  for (let i = 0; i < outline.length; i++) {
    const a = outline[i];
    const b = outline[(i + 1) % outline.length];
    twiceArea += a.x * b.y - b.x * a.y;
  }
  return Math.abs(twiceArea) * 0.5 > 1e-6;
}

function applySmoothOutlineClip(
  ctx: CanvasRenderingContext2D,
  rect: CodableRect,
  outline: readonly CodablePoint[],
  canvasWidth: number,
  canvasHeight: number,
) {
  if (!hasUsableOutline(outline)) return;
  const pts = outline.map(p => ({
    x: ((p.x - rect.x) / Math.max(1e-6, rect.width)) * canvasWidth,
    y: ((p.y - rect.y) / Math.max(1e-6, rect.height)) * canvasHeight,
  }));
  ctx.beginPath();
  const firstMidX = (pts[pts.length - 1].x + pts[0].x) / 2;
  const firstMidY = (pts[pts.length - 1].y + pts[0].y) / 2;
  ctx.moveTo(firstMidX, firstMidY);
  for (let i = 0; i < pts.length; i++) {
    const curr = pts[i];
    const next = pts[(i + 1) % pts.length];
    const midX = (curr.x + next.x) / 2;
    const midY = (curr.y + next.y) / 2;
    ctx.quadraticCurveTo(curr.x, curr.y, midX, midY);
  }
  ctx.closePath();
  ctx.clip();
}

export function cropPage(img: HTMLImageElement, rect: CodableRect, outline?: CodablePoint[]) {
  const width = rect.width * img.naturalWidth, height = rect.height * img.naturalHeight;
  const scale = Math.min(1, 2048 / Math.max(width, height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("图像画布不可用");
  if (outline?.length) {
    applySmoothOutlineClip(ctx, rect, outline, canvas.width, canvas.height);
  }
  ctx.drawImage(img, rect.x * img.naturalWidth, rect.y * img.naturalHeight, width, height, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/png").split(",")[1];
}

function isOpaqueColor(value: string | null | undefined): value is string {
  if (!value) return false;
  const v = value.trim().toLowerCase();
  return Boolean(v) && v !== "transparent" && v !== "rgba(0, 0, 0, 0)" && v !== "rgba(0,0,0,0)";
}

function resolvePaperBackground(surface: HTMLElement): string {
  const candidates: (HTMLElement | null)[] = [
    surface.querySelector<HTMLElement>(".ar-epub-leaf"),
    surface,
    surface.closest<HTMLElement>(".ar-page-stack"),
    surface.closest<HTMLElement>(".ar-reader-scroll"),
  ];
  for (const el of candidates) {
    if (!el) continue;
    const style = getComputedStyle(el);
    if (isOpaqueColor(style.backgroundColor)) return style.backgroundColor;
  }
  const cssVar = getComputedStyle(surface).getPropertyValue("--reader-paper-bg").trim();
  return cssVar || "#ffffff";
}

function alignCodePoint(text: string, index: number): number {
  if (index <= 0) return 0;
  if (index >= text.length) return text.length;
  const code = text.charCodeAt(index);
  if (code >= 0xdc00 && code <= 0xdfff && index > 0) {
    const prev = text.charCodeAt(index - 1);
    if (prev >= 0xd800 && prev <= 0xdbff) return index - 1;
  }
  return index;
}

function stepCodePoint(text: string, index: number): number {
  if (index >= text.length) return text.length;
  const code = text.charCodeAt(index);
  if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
    const next = text.charCodeAt(index + 1);
    if (next >= 0xdc00 && next <= 0xdfff) return index + 2;
  }
  return index + 1;
}

function singleGlyphRect(range: Range): DOMRect {
  const list = range.getClientRects();
  let best: DOMRect | null = null;
  for (let k = 0; k < list.length; k++) {
    const q = list[k];
    if (q.width > 0 && q.height > 0) best = q;
  }
  return best ?? range.getBoundingClientRect();
}

function charRectAt(range: Range, node: Text, text: string, rawIndex: number): { start: number; end: number; rect: DOMRect } {
  const start = alignCodePoint(text, rawIndex);
  const end = stepCodePoint(text, start);
  range.setStart(node, start);
  range.setEnd(node, end);
  return { start, end, rect: singleGlyphRect(range) };
}

function listMarkerText(li: HTMLLIElement, style: CSSStyleDeclaration): string | null {
  if (style.display !== "list-item") return null;
  const kind = (style.listStyleType || "").trim().toLowerCase();
  if (!kind || kind === "none") return null;
  if (kind === "disc") return "•";
  if (kind === "circle") return "◦";
  if (kind === "square") return "▪";
  const parent = li.parentElement;
  let index = 1;
  if (parent && parent.tagName === "OL") {
    const startAttr = parseInt(parent.getAttribute("start") || "1", 10);
    index = Number.isFinite(startAttr) ? startAttr : 1;
    for (let sib = parent.firstElementChild; sib; sib = sib.nextElementSibling) {
      if (sib.tagName !== "LI") continue;
      const valAttr = sib.getAttribute("value");
      if (valAttr !== null && Number.isFinite(parseInt(valAttr, 10))) {
        index = parseInt(valAttr, 10);
      }
      if (sib === li) break;
      index++;
    }
  } else if (parent) {
    for (let sib = parent.firstElementChild; sib && sib !== li; sib = sib.nextElementSibling) {
      if (sib.tagName === "LI") index++;
    }
  }
  if (kind === "lower-alpha" || kind === "lower-latin") {
    const ch = index >= 1 && index <= 26 ? String.fromCharCode(96 + index) : String(index);
    return ch + ".";
  }
  if (kind === "upper-alpha" || kind === "upper-latin") {
    const ch = index >= 1 && index <= 26 ? String.fromCharCode(64 + index) : String(index);
    return ch + ".";
  }
  return index + ".";
}

async function drawInlineSvg(ctx: CanvasRenderingContext2D, svg: SVGSVGElement, x: number, y: number, w: number, h: number) {
  const clone = svg.cloneNode(true) as SVGSVGElement;
  const color = getComputedStyle(svg).color || "#111111";
  clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  if (!clone.getAttribute("width")) clone.setAttribute("width", String(w));
  if (!clone.getAttribute("height")) clone.setAttribute("height", String(h));
  clone.style.color = color;
  const raw = new XMLSerializer().serializeToString(clone).replaceAll("currentColor", color);
  const img = new Image();
  img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(raw);
  try {
    await img.decode();
    ctx.drawImage(img, x, y, w, h);
  } catch { /* ignore unrenderable inline SVG */ }
}

export async function cropDomPage(surface: HTMLElement, rect: CodableRect, outline?: CodablePoint[]) {
  const box = surface.getBoundingClientRect();
  if (!box.width || !box.height) throw new Error("页面尺寸不可用");
  const cropLeft = box.left + rect.x * box.width;
  const cropTop = box.top + rect.y * box.height;
  const cropW = Math.max(1, rect.width * box.width);
  const cropH = Math.max(1, rect.height * box.height);
  const cropRight = cropLeft + cropW;
  const cropBottom = cropTop + cropH;
  const dpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
  const scale = Math.min(dpr, 2048 / Math.max(cropW, cropH));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(cropW * scale));
  canvas.height = Math.max(1, Math.round(cropH * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("图像画布不可用");
  if (outline?.length) {
    applySmoothOutlineClip(ctx, rect, outline, canvas.width, canvas.height);
  }
  ctx.scale(scale, scale);
  ctx.fillStyle = resolvePaperBackground(surface);
  ctx.fillRect(0, 0, canvas.width / scale, canvas.height / scale);

  const intersects = (r: { left: number; right: number; top: number; bottom: number; width?: number; height?: number }) =>
    (r.width ?? (r.right - r.left)) > 0
    && (r.height ?? (r.bottom - r.top)) > 0
    && r.right > cropLeft && r.left < cropRight && r.bottom > cropTop && r.top < cropBottom;

  // Draw block backgrounds, 4-sided borders, KaTeX rules, inline images, and inline SVGs.
  const root = surface.querySelector<HTMLElement>(".ar-reader-article") ?? surface;
  const svgs: { el: SVGSVGElement; x: number; y: number; w: number; h: number }[] = [];
  for (const el of Array.from(root.querySelectorAll<Element>("pre,code,blockquote,table,th,td,hr,img,svg,.frac-line,.overline-line,.underline-line,.sqrt-line"))) {
    if (el.closest(".katex-mathml")) continue;
    const r = el.getBoundingClientRect();
    if (!intersects(r)) continue;
    const x = r.left - cropLeft, y = r.top - cropTop;
    if (el instanceof SVGSVGElement) {
      svgs.push({ el, x, y, w: r.width, h: r.height });
      continue;
    }
    const style = getComputedStyle(el);
    if (el.tagName === "IMG") {
      const img = el as HTMLImageElement;
      if (img.complete && img.naturalWidth > 0) {
        try { ctx.drawImage(img, x, y, r.width, r.height); } catch { /* ignore cross-origin image */ }
      }
      continue;
    }
    if (isOpaqueColor(style.backgroundColor)) {
      ctx.fillStyle = style.backgroundColor;
      ctx.fillRect(x, y, r.width, r.height);
    }
    const bt = parseFloat(style.borderTopWidth) || 0;
    if (bt > 0 && style.borderTopStyle !== "none") {
      ctx.fillStyle = style.borderTopColor;
      ctx.fillRect(x, y, r.width, bt);
    }
    const bb = parseFloat(style.borderBottomWidth) || 0;
    if (bb > 0 && style.borderBottomStyle !== "none") {
      ctx.fillStyle = style.borderBottomColor;
      ctx.fillRect(x, y + r.height - bb, r.width, bb);
    }
    const bl = parseFloat(style.borderLeftWidth) || 0;
    if (bl > 0 && style.borderLeftStyle !== "none") {
      ctx.fillStyle = style.borderLeftColor;
      ctx.fillRect(x, y, bl, r.height);
    }
    const br = parseFloat(style.borderRightWidth) || 0;
    if (br > 0 && style.borderRightStyle !== "none") {
      ctx.fillStyle = style.borderRightColor;
      ctx.fillRect(x + r.width - br, y, br, r.height);
    }
    if (el.tagName === "HR" && bt === 0 && bb === 0) {
      ctx.fillStyle = style.borderTopColor || "#cccccc";
      ctx.fillRect(x, y, r.width, Math.max(1, r.height));
    }
  }
  for (const item of svgs) {
    await drawInlineSvg(ctx, item.el, item.x, item.y, item.w, item.h);
  }

  // Draw CSS ::marker bullets and ordered list ordinals (TreeWalker skips pseudo-elements).
  const markerRange = document.createRange();
  ctx.textBaseline = "top";
  for (const li of Array.from(root.querySelectorAll<HTMLLIElement>("li"))) {
    if (li.closest(".katex-mathml")) continue;
    const liRect = li.getBoundingClientRect();
    const expanded = { left: liRect.left - 36, right: liRect.right, top: liRect.top, bottom: liRect.bottom };
    if (!intersects(expanded)) continue;
    const style = getComputedStyle(li);
    if (style.visibility === "hidden" || style.opacity === "0") continue;
    const marker = listMarkerText(li, style);
    if (!marker) continue;
    let markerTop = liRect.top + (parseFloat(style.paddingTop) || 0);
    const firstWalker = document.createTreeWalker(li, NodeFilter.SHOW_TEXT);
    while (firstWalker.nextNode()) {
      const t = firstWalker.currentNode as Text;
      if (!t.data.trim() || t.parentElement?.closest("svg,annotation,button,.katex-mathml")) continue;
      markerRange.selectNodeContents(t);
      const firstBox = Array.from(markerRange.getClientRects()).find(q => q.width > 0 && q.height > 0);
      if (firstBox) { markerTop = firstBox.top; break; }
    }
    const fontWeight = style.fontWeight || "400";
    const fontSize = style.fontSize || "15px";
    const fontFamily = style.fontFamily || "sans-serif";
    ctx.font = `${fontWeight} ${fontSize} ${fontFamily}`;
    ctx.fillStyle = style.color || "#111111";
    ctx.textAlign = "right";
    ctx.fillText(marker, liRect.left - cropLeft - 7, markerTop - cropTop);
  }
  ctx.textAlign = "left";

  // Draw visible text runs faithfully at their exact layout coordinates without O(N) layout thrashing.
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  ctx.textBaseline = "top";
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    const parent = node.parentElement;
    if (!node.data.trim() || !parent || parent.closest("svg,annotation,button,.katex-mathml")) continue;
    range.selectNodeContents(node);
    const fullRect = range.getBoundingClientRect();
    if (!intersects(fullRect)) continue;
    const style = getComputedStyle(parent);
    if (style.visibility === "hidden" || style.opacity === "0") continue;
    const fontStyle = style.fontStyle && style.fontStyle !== "normal" ? style.fontStyle + " " : "";
    const fontWeight = style.fontWeight || "400";
    const fontSize = style.fontSize || "15px";
    const fontFamily = style.fontFamily || "sans-serif";
    ctx.font = `${fontStyle}${fontWeight} ${fontSize} ${fontFamily}`;
    ctx.fillStyle = style.color || "#111111";

    const preserveWs = style.whiteSpace === "pre" || style.whiteSpace === "pre-wrap" || style.whiteSpace === "break-spaces";
    const formatChunk = (raw: string) => {
      if (preserveWs) return raw.replace(/\r?\n/g, "").replace(/\t/g, "    ");
      return raw.replace(/\s+/g, " ");
    };

    const text = node.data;
    const clientRects = Array.from(range.getClientRects()).filter(r => r.width > 0 && r.height > 0);
    if (clientRects.length === 1) {
      const only = clientRects[0];
      if (intersects(only)) {
        const chunk = formatChunk(text);
        if (chunk.trim()) ctx.fillText(chunk, only.left - cropLeft, only.top - cropTop);
      }
      continue;
    }

    // Binary-search the first codepoint whose bounding box reaches cropTop so huge plain-text
    // or multi-paragraph nodes stay O(visibleChars + log N) instead of O(N).
    let scanStart = 0;
    if (text.length > 96) {
      const probeAtOrAfter = (from: number, boundEnd: number) => {
        let idx = alignCodePoint(text, from);
        while (idx < boundEnd && (text[idx] === "\n" || text[idx] === "\r")) {
          idx = stepCodePoint(text, idx);
        }
        let steps = 0;
        while (idx < boundEnd && steps < 64) {
          const hit = charRectAt(range, node, text, idx);
          if (hit.rect.height > 0) return hit;
          idx = hit.end;
          steps++;
        }
        return null;
      };
      let lo = 0, hi = text.length;
      while (lo < hi) {
        const mid = alignCodePoint(text, (lo + hi) >>> 1);
        if (mid >= hi) break;
        const hit = probeAtOrAfter(mid, hi);
        if (!hit) {
          // Only zero-height / newline characters remain in [mid, hi); narrow upper bound.
          hi = mid;
        } else if (hit.rect.bottom <= cropTop) {
          lo = hit.end;
        } else {
          hi = mid;
        }
      }
      // Step back to the beginning of that visual line so leading characters on the same line are kept.
      scanStart = alignCodePoint(text, lo);
      while (scanStart > 0) {
        const prevStart = alignCodePoint(text, scanStart - 1);
        if (preserveWs && (text[prevStart] === "\n" || text[prevStart] === "\r")) break;
        const { rect: prevRect } = charRectAt(range, node, text, prevStart);
        if (prevRect.height > 0 && prevRect.bottom <= cropTop) break;
        scanStart = prevStart;
      }
    }

    // Walk hard lines using a single getClientRects() call per hard line (which returns all
    // visual line boxes for that paragraph), then split multi-line paragraphs using word-aware
    // canvas measureText + minimal DOM refinement — zero redundant lineSpanBox calls.
    type VisualLine = { left: number; right: number; top: number; bottom: number; height: number; width: number };
    const visualLinesOf = (start: number, end: number): VisualLine[] => {
      range.setStart(node, start);
      range.setEnd(node, end);
      const rects = Array.from(range.getClientRects()).filter(q => q.width > 0 && q.height > 0);
      if (!rects.length) return [];
      const lines: VisualLine[] = [];
      for (const q of rects) {
        const last = lines[lines.length - 1];
        if (last && Math.abs(q.top - last.top) <= Math.max(4, last.height * 0.45)) {
          if (q.left < last.left) last.left = q.left;
          if (q.right > last.right) last.right = q.right;
          if (q.top < last.top) last.top = q.top;
          if (q.bottom > last.bottom) last.bottom = q.bottom;
          last.height = last.bottom - last.top;
          last.width = last.right - last.left;
        } else {
          lines.push({ left: q.left, right: q.right, top: q.top, bottom: q.bottom, height: q.height, width: q.width });
        }
      }
      return lines;
    };

    const estimateBreak = (lineStart: number, hardEnd: number, targetWidth: number): number => {
      let mLo = stepCodePoint(text, lineStart);
      let mHi = hardEnd;
      while (mLo < mHi) {
        const mMid = alignCodePoint(text, (mLo + mHi) >>> 1);
        if (mMid >= mHi) break;
        const w = ctx.measureText(formatChunk(text.slice(lineStart, mMid))).width;
        if (w <= targetWidth + 1.5) mLo = stepCodePoint(text, mMid);
        else mHi = mMid;
      }
      let guess = Math.max(stepCodePoint(text, lineStart), Math.min(hardEnd, alignCodePoint(text, mLo)));
      // Prefer word boundary when canvas width lands mid-ASCII word.
      if (guess < hardEnd && /[A-Za-z0-9]/.test(text[guess - 1] || "") && /[A-Za-z0-9]/.test(text[guess] || "")) {
        let back = guess - 1;
        while (back > lineStart && /[A-Za-z0-9]/.test(text[back - 1] || "")) back--;
        if (back > lineStart) guess = back;
      }
      return guess;
    };

    for (let i = scanStart; i < text.length; ) {
      if (text[i] === "\n" || text[i] === "\r") {
        i = stepCodePoint(text, i);
        continue;
      }
      const nextNewline = text.indexOf("\n", i);
      const nextCR = text.indexOf("\r", i);
      let hardEnd = text.length;
      if (nextNewline >= 0 && nextNewline < hardEnd) hardEnd = nextNewline;
      if (nextCR >= 0 && nextCR < hardEnd) hardEnd = nextCR;

      const vLines = visualLinesOf(i, hardEnd);
      if (!vLines.length) {
        i = hardEnd < text.length ? stepCodePoint(text, hardEnd) : text.length;
        continue;
      }
      if (vLines[0].top >= cropBottom) break;

      if (vLines.length === 1) {
        if (intersects(vLines[0])) {
          const chunk = formatChunk(text.slice(i, hardEnd));
          if (chunk.trim()) {
            ctx.fillText(chunk, vLines[0].left - cropLeft, vLines[0].top - cropTop);
          }
        }
        i = hardEnd < text.length ? stepCodePoint(text, hardEnd) : text.length;
        continue;
      }

      // Soft-wrapped hard line: distribute [i, hardEnd) across vLines without re-querying visualLinesOf.
      let segStart = i;
      for (let li = 0; li < vLines.length && segStart < hardEnd; li++) {
        const vLine = vLines[li];
        if (vLine.top >= cropBottom) { segStart = hardEnd; break; }
        let segEnd = hardEnd;
        if (li < vLines.length - 1) {
          const tol = Math.max(4, vLine.height * 0.45);
          const isOnLine = (idx: number): boolean => {
            let p = alignCodePoint(text, idx);
            let h = charRectAt(range, node, text, p);
            while (!h.rect.height && p > segStart) {
              p = alignCodePoint(text, p - 1);
              h = charRectAt(range, node, text, p);
            }
            return !h.rect.height || Math.abs(h.rect.top - vLine.top) <= tol;
          };
          let guess = estimateBreak(segStart, hardEnd, vLine.width);
          const lastCharStart = alignCodePoint(text, hardEnd - 1);
          if (guess >= hardEnd && lastCharStart > segStart) guess = lastCharStart;
          if (guess > segStart && guess < hardEnd) {
            const gOnLine = isOnLine(guess);
            if (gOnLine) {
              // Advance until wrap (usually 0-2 chars)
              let cur = stepCodePoint(text, guess), steps = 0;
              while (cur < hardEnd && steps < 6) {
                if (!isOnLine(cur)) { guess = cur; break; }
                cur = stepCodePoint(text, cur); steps++;
              }
              if (steps === 6 && cur < hardEnd) {
                let lo = cur, hi = hardEnd;
                while (lo < hi) {
                  const mid = alignCodePoint(text, (lo + hi) >>> 1);
                  if (mid >= hi) break;
                  if (isOnLine(mid)) lo = stepCodePoint(text, mid);
                  else hi = mid;
                }
                guess = alignCodePoint(text, lo);
              } else if (cur >= hardEnd) {
                guess = hardEnd;
              }
            } else {
              // Step back until on vLine (usually 1-2 chars)
              let cur = guess, steps = 0;
              while (cur > segStart && steps < 6) {
                const prev = alignCodePoint(text, cur - 1);
                if (isOnLine(prev)) { guess = cur; break; }
                cur = prev; steps++;
              }
              if (steps === 6 && cur > segStart) {
                let lo = stepCodePoint(text, segStart), hi = cur;
                while (lo < hi) {
                  const mid = alignCodePoint(text, (lo + hi) >>> 1);
                  if (mid >= hi) break;
                  if (isOnLine(mid)) lo = stepCodePoint(text, mid);
                  else hi = mid;
                }
                guess = alignCodePoint(text, lo);
              } else if (cur <= segStart) {
                guess = stepCodePoint(text, segStart);
              }
            }
          }
          segEnd = Math.max(stepCodePoint(text, segStart), guess);
        }
        if (intersects(vLine)) {
          const chunk = formatChunk(text.slice(segStart, segEnd));
          if (chunk.trim()) {
            ctx.fillText(chunk, vLine.left - cropLeft, vLine.top - cropTop);
          }
        }
        segStart = segEnd;
      }
      if (vLines[vLines.length - 1].top >= cropBottom) break;
      i = hardEnd < text.length ? stepCodePoint(text, hardEnd) : text.length;
    }
  }
  return canvas.toDataURL("image/png").split(",")[1];
}

function rangeGeometry(surface:HTMLElement,range:Range){
  const box=surface.getBoundingClientRect(),rects:CodableRect[]=[];
  if(!box.width||!box.height)return rects;
  const walker=document.createTreeWalker(surface,NodeFilter.SHOW_TEXT);
  while(walker.nextNode()){
    const node=walker.currentNode as Text;
    if(!node.data.trim() || !range.intersectsNode(node) || node.parentElement?.closest("button,svg,annotation"))continue;
    const fragment=document.createRange();fragment.selectNodeContents(node);
    if(node===range.startContainer)fragment.setStart(node,range.startOffset);
    if(node===range.endContainer)fragment.setEnd(node,range.endOffset);
    for(const r of Array.from(fragment.getClientRects())){
      if(r.width<.25 || r.height<.25)continue;
      const p=bounds([atPointer(r.left,r.top,box),atPointer(r.right,r.bottom,box)]);
      const last=rects.at(-1);
      if(last && Math.abs(p.y-last.y)*box.height<1.2 && Math.abs(p.height-last.height)*box.height<1.5 &&
        p.x>=last.x && Math.abs(p.x-last.x-last.width)*box.width<2){
        last.width=p.x+p.width-last.x;
      }else rects.push(p);
    }
  }
  return rects;
}

// Remember the matched text offset while this excerpt is mounted. A later reflow
// can place another occurrence closer to its original coordinates.
const quoteOffsets=new WeakMap<object,number>();
export function projectQuotes(surface:HTMLElement, quotes:Pick<Excerpt,"id"|"text"|"rects"|"textGeometryAnchor">[]){
  const article=surface.querySelector<HTMLElement>("article,.ar-pdf-text");
  const result=new Map<string,CodableRect[]>();
  if(!article || !quotes.length)return result;
  const walker=document.createTreeWalker(article,NodeFilter.SHOW_TEXT);
  const segments:{node:Text;start:number;end:number;offsets:number[]}[]=[];
  let text="";
  while(walker.nextNode()){
    const node=walker.currentNode as Text;
    if(node.parentElement?.closest("annotation,svg"))continue;
    const start=text.length,offsets:number[]=[];
    for(let i=0;i<node.length;i++)if(!/\s/.test(node.data[i])){text+=node.data[i];offsets.push(i);}
    if(offsets.length)segments.push({node,start,end:text.length,offsets});
  }
  const box=surface.getBoundingClientRect();
  if(!box.width||!box.height)return result;
  for(const quote of quotes){
    const needle=quote.text.replace(/\s/g,"");
    if(!needle)continue;
    const marker=quoteStart(article,quote.textGeometryAnchor);
    const segment=marker&&segments.find(s=>s.node===marker.node);
    const character=marker&&segment?segment.offsets.indexOf(marker.offset):-1;
    const known=segment&&character>=0?segment.start+character:quoteOffsets.get(quote);
    const pinned=known!==undefined&&text.startsWith(needle,known)?known:undefined;
    const saved=quote.rects[0];
    let closest=Infinity,best:Range|undefined;
    for(let i=pinned??text.indexOf(needle);i>=0;i=text.indexOf(needle,i+needle.length)){
      const first=segments.find(s=>i>=s.start && i<s.end);
      const end=i+needle.length-1,last=segments.find(s=>end>=s.start && end<s.end);
      if(!first||!last)continue;
      const range=document.createRange();range.setStart(first.node,first.offsets[i-first.start]);range.setEnd(last.node,last.offsets[end-last.start]+1);
      const rect=range.getClientRects()[0];if(!rect)continue;
      // Facing pages share baselines. Compare both axes before committing a match.
      const distance=saved?Math.hypot(rect.left-box.left-saved.x*box.width,rect.top-box.top-saved.y*box.height):0;
      if(distance<closest){closest=distance;best=range;quoteOffsets.set(quote,i);}
      if(pinned!==undefined||distance<.5)break;
    }
    if(best){const rects=rangeGeometry(surface,best);if(rects.length)result.set(quote.id,rects);}
  }
  return result;
}

type TextBox=Pick<CodableRect,"x"|"y"|"width"|"height">;
type Slice={start:number;end:number;near:number;far:number};
interface RowFragment extends Slice {center:number;lineHeight:number;hasLineBox:boolean;vertical:boolean}
function axes(rect:TextBox,vertical:boolean):Slice {
  return vertical ? {start:rect.y,end:rect.y+rect.height,near:rect.x,far:rect.x+rect.width}
    : {start:rect.x,end:rect.x+rect.width,near:rect.y,far:rect.y+rect.height};
}
function usableBox(rect:TextBox|null|undefined):rect is TextBox {
  return !!rect && [rect.x,rect.y,rect.width,rect.height].every(Number.isFinite) && rect.width>0 && rect.height>0;
}

/** PDFKit stores both individual selection lines and paragraph envelopes. Word ink locates
 *  the selected characters; font layout sets line height even where adjoining lines overlap. */
export function pdfHighlightRuns(rectangles:CodableRect[],spans:PdfTextSpan[],w:number,h:number,matrix?:readonly number[],newSelection=false) {
  if(!spans.length)return rectangles;
  const output:CodableRect[]=[];
  const rotated=!!matrix && Math.abs(matrix[1])>Math.abs(matrix[0]);
  for(const stored of rectangles) {
    const selection=pageRect(stored,w,h,matrix);
    const pieces:RowFragment[]=[];
    for(const span of spans) {
      if(!usableBox(span))continue;
      const vertical=span.writingDirection ? span.writingDirection==="vertical" : rotated;
      const mask=axes(selection,vertical),ink=axes(span,vertical);
      const start=Math.max(mask.start,ink.start),end=Math.min(mask.end,ink.end);
      const inkHeight=ink.far-ink.near,center=(ink.far+ink.near)/2;
      const intersection=Math.min(mask.far,ink.far)-Math.max(mask.near,ink.near);
      if(end<=start || intersection<=0 || (center<mask.near || center>mask.far) && intersection<inkHeight*.5)continue;
      const lineBox=span.lineBounds,hasLineBox=usableBox(lineBox);
      const layout=hasLineBox ? axes(lineBox,vertical) : ink;
      pieces.push({start,end,near:layout.near,far:layout.far,center:(layout.far+layout.near)/2,lineHeight:layout.far-layout.near,hasLineBox,vertical});
    }
    if(!pieces.length){output.push(selection);continue;}
    // Group by the centres of the line boxes. Intersecting font boxes can belong to different baselines.
    pieces.sort((a,b)=>Number(a.vertical)-Number(b.vertical) || a.center-b.center || a.start-b.start);
    const rows:RowFragment[][]=[];
    for(const piece of pieces) {
      const row=rows.at(-1),first=row?.[0];
      if(row && first && first.vertical===piece.vertical && Math.abs(piece.center-first.center)<Math.min(piece.lineHeight,first.lineHeight)*.55)row.push(piece);
      else rows.push([piece]);
    }
    for(const row of rows) {
      const vertical=row[0].vertical,mask=axes(selection,vertical);
      const tolerance=2/Math.max(1,vertical?w:h); // PDFKit admits line bounds within two page points of a stored selection.
      row.sort((a,b)=>a.start-b.start);
      const gap=Math.max(.006,2/Math.max(1,vertical?h:w));
      let chunk={...row[0]};
      function emit() {
        const keepLine=(!newSelection || !chunk.hasLineBox) && rows.length===1
          && mask.far-mask.near<=chunk.far-chunk.near+2*tolerance;
        const near=keepLine?mask.near:Math.max(0,chunk.near,newSelection?0:mask.near-tolerance);
        const far=keepLine?mask.far:Math.min(1,chunk.far,newSelection?1:mask.far+tolerance);
        if(far<=near)return;
        output.push(vertical ? {x:near,y:chunk.start,width:far-near,height:chunk.end-chunk.start,isNormalized:true}
          : {x:chunk.start,y:near,width:chunk.end-chunk.start,height:far-near,isNormalized:true});
      }
      for(const other of row.slice(1)) {
        if(other.start>chunk.end+gap){emit();chunk={...other};}
        else {
          chunk.end=Math.max(chunk.end,other.end);
          chunk.near=Math.min(chunk.near,other.near);chunk.far=Math.max(chunk.far,other.far);
          chunk.hasLineBox ||= other.hasLineBox;
        }
      }
      emit();
    }
  }
  return output;
}
