import { useLayoutEffect, useRef } from "react";
import type { AexusDocument, TocItem } from "../../types/aexus";
import { useText } from "../../store/i18n";
import type { StudyTocImportOptions, StudyTocImportReceipt, StudyTocImportRequest } from "../mindmap/StudyTocImportPlan";
import type { ReaderTocState } from "./readerToc";
import { flattenReaderToc } from "./readerTocTree";

export type ReaderTocImporter = (request: StudyTocImportRequest, options: StudyTocImportOptions) => Promise<StudyTocImportReceipt>;
export interface ReaderTocImport {
  chapter: (id: string, expectedItems: TocItem[]) => Promise<boolean>;
  all: (expectedItems: TocItem[]) => Promise<boolean>;
}
interface Options {
  document: AexusDocument; studySetID: string; scopeKey: string; toc: ReaderTocState; colorIndex: number;
  perform?: ReaderTocImporter;
  exclusive: (action: () => Promise<void>) => Promise<void>;
  toast: (message: string) => void;
}
interface Current { owner: object; source: string; signature: string | null; options: Options }

/** Capture a reader intent without coupling its lifetime to ordinary page navigation. */
export function useReaderTocImport(options: Options): ReaderTocImport {
  const t = useText(), alive = useRef(false), current = useRef<Current | null>(null);
  useLayoutEffect(() => {
    alive.current = true;
    return () => { alive.current = false; current.current = null; };
  }, []);
  const optionsRef = useRef(options);
  optionsRef.current = options;
  useLayoutEffect(() => {
    const latest = optionsRef.current;
    const { document, studySetID, scopeKey, toc } = latest;
    const source = JSON.stringify([scopeKey, studySetID, document.id, document.format, document.filePath,
      document.fileSize, document.pageCount, document.virtualPDF ?? null, document.customToc ?? null]);
    // Progress writes may reload the same TOC. Only a new resolved tree or source invalidates this intent.
    const previous = current.current;
    const signature = toc.status === "ready"
      ? (previous?.options.toc.status === "ready" && previous.options.toc.items === toc.items ? previous.signature : JSON.stringify(toc.items))
      : previous?.source === source ? previous.signature : null;
    const owner = previous?.source === source && previous.signature === signature
      && previous.options.toc.status !== "error" && toc.status !== "error" ? previous.owner : {};
    current.current = { owner, source, signature, options: latest };
  }, [options.scopeKey, options.studySetID, options.document.id, options.document.format, options.document.filePath,
    options.document.fileSize, options.document.pageCount, options.document.virtualPDF, options.document.customToc,
    options.toc]);
  useLayoutEffect(() => {
    if (current.current) current.current.options = optionsRef.current;
  }, [options.colorIndex, options.perform, options.exclusive, options.toast]);

  async function run(expectedItems: TocItem[], chapterID?: string): Promise<boolean> {
    const initial = current.current;
    if (!initial || !alive.current) return false;
    const { document, studySetID, toc, perform, exclusive, toast, colorIndex } = initial.options;
    if (!studySetID || !perform || toc.status !== "ready") return false;
    const signature = JSON.stringify(expectedItems);
    if (signature !== initial.signature) throw new Error(t("目录已改变，请核对后重新执行入图。", "Contents changed. Review the tree before importing."));
    const source = { studySetID, documentID: document.id, pageCount: document.pageCount };
    let request: StudyTocImportRequest;
    if (chapterID !== undefined) {
      const chapter = flattenReaderToc(expectedItems).find(row => row.item.id === chapterID)?.item;
      if (!chapter) throw new Error(t("此目录章节已移除。", "This chapter is no longer available."));
      request = { ...source, mode: "single", item: { id: chapter.id, title: chapter.title, pageIndex: chapter.pageIndex }, colorIndex };
    } else request = { ...source, mode: "all", items: expectedItems };
    const ownsSource = () => alive.current && current.current?.owner === initial.owner && current.current.source === initial.source
      && current.current.signature === signature && current.current.options.toc.status !== "error"
      && !!current.current.options.perform;
    const result: { receipt?: StudyTocImportReceipt; failed: boolean; failure?: unknown } = { failed: false };
    await exclusive(async () => {
      if (!ownsSource()) return;
      try { result.receipt = await perform(request, { ownsSource }); }
      catch (reason) { if (ownsSource()) { result.failed = true; result.failure = reason; } }
    });
    if (result.failed) throw result.failure;
    // A successful transaction remains successful after source loss; only optional UI publication stops.
    const receipt = result.receipt;
    if (receipt && ownsSource() && request.mode === "all" && receipt.createdCount > 0) {
      toast(t("已将 " + receipt.createdCount + " 个目录章节导入脑图", "Imported " + receipt.createdCount + " chapters into the mind map"));
    }
    return receipt !== undefined;
  }
  return { chapter: (id, items) => run(items, id), all: items => run(items) };
}
