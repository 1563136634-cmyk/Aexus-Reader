import { installReaderWheelZoom } from "./readerWheelZoom";
import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { persistSetting, useAexusStore } from "../../store/useAexusStore";
import type { AexusDocument } from "../../types/aexus";

export const READER_ZOOM_LIMITS = { minimum: .25, maximum: 5 } as const;
export const clampReaderZoom = (value: number) => Math.min(READER_ZOOM_LIMITS.maximum, Math.max(READER_ZOOM_LIMITS.minimum, value));
export function readerZoomPreference(settings: Record<string, string>): number {
  const value = Number(settings["reader.zoom"] ?? settings["reader.zoom_scale"] ?? 1);
  return Number.isFinite(value) && value >= READER_ZOOM_LIMITS.minimum && value <= READER_ZOOM_LIMITS.maximum ? value : 1;
}
interface Geometry { doc: Pick<AexusDocument, "format">; port: HTMLElement | null; page: number; paperWidth: number; zoom: number }
function pdfScale(view: Geometry): number | null {
  const sheet = view.port?.querySelector<HTMLElement>('[data-reader-sheet="' + view.page + '"]');
  if (!sheet) return null;
  const surface = sheet.querySelector<HTMLElement>(".ar-reader-page");
  if (surface) {
    const width = surface.getBoundingClientRect().width, physical = Number(surface.dataset.paperWidth);
    return width > 0 && physical > 0 && Number.isFinite(width / physical) ? width / physical : null;
  }
  const physical = Number(sheet.dataset.readerSourceWidthPt);
  if (!(physical > 0)) return null;
  const source = sheet.querySelector<HTMLElement>(".ar-extended-source")
    ?? sheet.querySelector<HTMLElement>(":scope > .ar-page-margin-expansion") ?? sheet;
  const style = getComputedStyle(source), width = parseFloat(style.width);
  const padding = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
  const border = parseFloat(style.borderLeftWidth) + parseFloat(style.borderRightWidth);
  const content = style.boxSizing === "border-box" ? width - padding - border : width;
  const borderBox = style.boxSizing === "border-box" ? width : width + padding + border;
  const actual = source.getBoundingClientRect().width * content / borderBox / physical;
  return content > 0 && borderBox > 0 && actual > 0 && Number.isFinite(actual) ? actual : null;
}
export const readerPhysicalZoomReady = (view: Geometry) => view.doc.format !== "pdf" || pdfScale(view) !== null;
/** The actual source rectangle includes crop, margin and note-column layout; the fit multiplier does not. */
export function readerPhysicalZoom(view: Geometry): number {
  return view.doc.format === "pdf" ? pdfScale(view) ?? view.zoom : view.zoom;
}
interface Options {
  document: AexusDocument; studySetID: string; scopeKey: string; primary: boolean;
  allowWheel: () => boolean;
  port: RefObject<HTMLDivElement | null>; page: number; paperWidth: number;
}
interface ZoomState { owner: object; multiplier: number; target: number | null }
interface Controller { owner: object; apply: (value: number) => void; sync: () => void; cancelWheel: () => void }
const SAME_SCALE = .0005;

// One real preference write at a time, including manual zoom and a reader that just left.
// A late write can reach storage even if its owner left. The next settled value must then be sent.
let publications = Promise.resolve();
let unpublished = false;
function publishZoom(scale: number, valid: () => boolean, manual?: (scale: number) => void) {
  const write = publications.then(async () => {
    if (!valid()) throw new DOMException("Reader zoom owner changed", "AbortError");
    const previous = readerZoomPreference(useAexusStore.getState().settings);
    if (!manual && !unpublished && Math.abs(scale-previous) <= .01) return;
    unpublished = true;
    const saved = await persistSetting("reader.zoom", String(scale), () => {
      if (!valid()) throw new DOMException("Reader zoom owner changed", "AbortError");
    });
    const acknowledged = Number(saved);
    if (!Number.isFinite(acknowledged) || Math.abs(acknowledged-scale) > .000001)
      throw new Error("The saved reader zoom did not match the requested scale");
    if (!valid()) throw new Error("The zoom preference was saved, but its reader is no longer active");
    manual?.(acknowledged);
    useAexusStore.setState(state => ({ settings: { ...state.settings, "reader.zoom": saved,
      ...(Object.hasOwn(state.settings, "reader.zoom_scale") && { "reader.zoom_scale": saved }) } }));
    unpublished = false;
  });
  publications = write.catch(() => {});
  return write;
}

/** PDF auto fit stays local. A manual intent preserves an absolute source scale across subsequent layout changes. */
export function useReaderZoom({ document: doc, studySetID, scopeKey, primary: requestedPrimary, port, page, paperWidth, allowWheel }: Options) {
  const settings = useAexusStore(state => state.settings), dbPath = useAexusStore(state => state.dbPath), route = useAexusStore(state => state.route);
  const primary = requestedPrimary && (route.kind === "document" ? route.documentId === doc.id : route.kind === "study" && route.studySetId === studySetID);
  const preference = readerZoomPreference(settings), owner = useMemo(() => ({}), [scopeKey, dbPath, route, requestedPrimary]);
  const initial = (): ZoomState => ({ owner, multiplier: doc.format === "pdf" ? 1 : preference, target: doc.format === "pdf" ? null : preference });
  const [state, setState] = useState<ZoomState>(initial), value = state.owner === owner ? state : initial();
  const current = useRef({ owner, doc, primary, page, paperWidth, zoom: value.multiplier, preference, allowWheel });
  const controller = useRef<Controller | null>(null);
  useLayoutEffect(() => {
    current.current = { owner, doc, primary, page, paperWidth, zoom: value.multiplier, preference, allowWheel };
    controller.current?.sync();
  });
  useLayoutEffect(() => {
    const host = port.current;
    if (!host) return;
    let wheel: ReturnType<typeof installReaderWheelZoom> | undefined;
    let live = true, frame = 0, target = doc.format === "pdf" ? null : preference, lastPreference = preference;
    setState(previous => previous.owner === owner ? previous : initial());
    const valid = () => live && current.current.owner === owner && host.isConnected && port.current === host
      && useAexusStore.getState().dbPath === dbPath && useAexusStore.getState().route === route;
    function align() {
      if (!valid() || target === null) return;
      const latest = current.current, actual = latest.doc.format === "pdf" ? pdfScale({ ...latest, port: host }) : latest.zoom;
      if (actual === null || !(actual > 0)) return;
      const multiplier = latest.zoom * target / actual, desired = target;
      if (!Number.isFinite(multiplier) || multiplier <= 0) return;
      setState(previous => {
        if (!valid()) return previous;
        return previous.owner === owner && previous.target === desired && Math.abs(previous.multiplier - multiplier) <= SAME_SCALE
          ? previous : { owner, multiplier, target: desired };
      });
    }
    function sync() {
      if (!valid()) return;
      const latest = current.current;
      if (latest.preference !== lastPreference) {
        lastPreference = latest.preference;
        if (latest.primary) { wheel?.cancel(); target = latest.preference; }
      }
      if (!wheel?.active()) align();
    }
    function schedule() {
      if (!live || frame) return;
      frame = requestAnimationFrame(() => { frame = 0; sync(); });
    }
    const owned: Controller = { owner, sync, cancelWheel: () => wheel?.cancel(), apply: requested => { target = requested; align(); } };
    if (doc.format === "pdf") wheel = installReaderWheelZoom(host, {
      available: () => valid() && current.current.allowWheel(),
      scale: () => pdfScale({ ...current.current, port: host }),
      clamp: clampReaderZoom,
      multiplier: () => current.current.zoom,
      apply: (scale,fit) => {
        if (!fit) return owned.apply(scale);
        target = null;
        setState({owner,multiplier:1,target:null});
      },
      publish: async (scale, owns) => {
        if (current.current.primary) await publishZoom(scale, () => valid() && owns() && current.current.primary);
      },
      report: error => useAexusStore.getState().showToast(error instanceof Error ? error.message : String(error)),
    });
    controller.current = owned;
    const ignoredOverlay = ".ar-ink, .ar-ink-textboxes, .ar-find-highlights, .ar-excerpt-fills, .ar-jump-marker";
    const resize = new ResizeObserver(schedule), changes = new MutationObserver(records => {
      const relevant = records.some(record => {
        const el = record.target instanceof Element ? record.target : record.target.parentElement;
        if (el?.closest(ignoredOverlay)) return false;
        if (record.type === "childList") {
          const allIgnored = [...record.addedNodes, ...record.removedNodes].every(
            node => node instanceof Element && (node.matches(ignoredOverlay) || Boolean(node.closest(ignoredOverlay)))
          );
          if (allIgnored) return false;
        }
        return true;
      });
      if (relevant) schedule();
    });
    resize.observe(host);
    changes.observe(host, { subtree: true, childList: true, attributes: true,
      attributeFilter: ["style", "class", "data-paper-width", "data-reader-source-crop", "data-reader-source-width-pt"] });
    sync();
    return () => {
      live = false; wheel?.dispose(); cancelAnimationFrame(frame); resize.disconnect(); changes.disconnect();
      if (controller.current === owned) controller.current = null;
    };
  }, [owner, port]);

  async function setZoom(scale: number, ownsSource: () => boolean = () => true): Promise<void> {
    if (!Number.isFinite(scale) || scale < READER_ZOOM_LIMITS.minimum || scale > READER_ZOOM_LIMITS.maximum)
      throw new Error("Reader zoom must be between 0.25 and 5");
    const owned = controller.current;
    const valid = () => !!owned && controller.current === owned && owned.owner === owner && current.current.owner === owner && !!port.current?.isConnected
      && useAexusStore.getState().dbPath === dbPath && useAexusStore.getState().route === route && ownsSource();
    if (!owned || !valid()) throw new DOMException("Reader zoom owner changed", "AbortError");
    if (doc.format === "media") throw new Error("Zoom is not supported for media");
    owned.cancelWheel();
    if (doc.format === "pdf" && pdfScale({ ...current.current, port: port.current }) === null)
      throw new Error("The PDF source geometry is not ready for zoom");
    if (!primary) { owned.apply(scale); return; }
    await publishZoom(scale, valid, owned.apply);
  }
  return { zoom: value.multiplier, preference: primary ? preference : value.target ?? 1, setZoom, cancelWheelZoom: () => controller.current?.cancelWheel() };
}
