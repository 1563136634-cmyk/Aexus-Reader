import { invoke } from "@tauri-apps/api/core";
import { loadBootstrapState } from "./bootstrap";
import { loadPdfSelectionLines } from "./pdfSelection";
import { renderPdfPage } from "./pdfRaster";
import { computeMindmapLayout } from "./mapLayout";
import { readMediaBase64 } from "./mediaPreview";
import type { AnkiStudyExportOptions } from "../types/studyExport";
import { tocApi } from "./toc";
import { readerTranslationApi } from "./readerTranslation";
import { mindmapClipboardApi } from "./mindmapClipboard";
import { topicFileLinkApi } from "./topicFileLink";
import { studyActionsApi } from "./studyActions";
import { studyHistoryApi } from "./studyHistory";
import { omniSearchApi } from "./omniSearch";
import { documentFoldsApi } from "./documentFolds";
import { organizerApi } from "./organizer";
import { foldExportApi } from "./foldExport";
import { systemAccentApi } from "./systemAccent";
import { inspectorColorsApi } from "./inspectorColors";
import type { StudyExcerptCatalog } from "../types/studyExcerptCatalog";
import type { StudyWorkbookEnvelope } from "../types/studyWorkbook";
import type {
  AexusDocument,
  BackupManifest,
  BackupScheduleConfig,
  CategoryFolder,
  CodableRect,
  Excerpt,
  Flashcard,
  LibraryStats,
  LibraryCategory,
  MediaTimeRange,
  MindMapTemplateInfo,
  ImportedNotebookPackage,
  NotebookExportRequest,
  NotebookVersionInfo,
  PageAnnotation,
  ParsedEpub,
  PdfExportRequest,
  PdfExportSummary,
  PdfExtendedNote,
  PdfTextSpan,
  ReviewSchedulePreview,
  ReviewStats,
  SearchHit,
  Sheet,
  SplitOrientation,
  StudySet,
  ThemePreset,
  TocItem,
  Workbook,
} from "../types/aexus";

export interface SkeletonPreviewNode {
  x: number;
  y: number;
  width: number;
  height: number;
  depth: number;
}

export interface SkeletonPreviewEdge {
  kind: string;
  depth: number;
  points: [number, number][];
}

export interface SkeletonPreview {
  key: string;
  minX: number;
  minY: number;
  width: number;
  height: number;
  nodes: SkeletonPreviewNode[];
  edges: SkeletonPreviewEdge[];
}

export interface LibraryPreviewNode {
  id: string;
  parentID: string | null;
  x: number;
  y: number;
  width: number;
  height: number;
  colorIndex: number;
  title: string;
  bodyText: string;
}

export interface LibraryStudyPreview {
  nodeCount: number;
  excerptCount: number;
  flashcardCount: number;
  dueCount: number;
  nodes: LibraryPreviewNode[];
}

const editableFlashcardKeys = ["frontTitle","frontPrompt","backContent","clozeMarkup","tags","isStarred","deckName","questionMode","colorIndex"] as const;
export type FlashcardEditSnapshot = Pick<Flashcard, typeof editableFlashcardKeys[number]>;
export type FlashcardTextPatch = Partial<FlashcardEditSnapshot>;
export function flashcardEditSnapshot(card:Flashcard):FlashcardEditSnapshot {
  return Object.fromEntries(editableFlashcardKeys.map(key=>[key,card[key]])) as FlashcardEditSnapshot;
}
export function flashcardChanges(original:Flashcard,draft:Flashcard) {
  const expected:FlashcardTextPatch={}, changes:FlashcardTextPatch={};
  for(const key of editableFlashcardKeys) {
    if(JSON.stringify(original[key])===JSON.stringify(draft[key])) continue;
    Object.assign(expected,{[key]:original[key]});Object.assign(changes,{[key]:draft[key]});
  }
  const questionKeys = ["frontTitle", "frontPrompt", "questionMode", "clozeMarkup"] as const;
  if (questionKeys.some(key => Object.hasOwn(changes, key))) {
    for (const key of questionKeys) Object.assign(expected, { [key]: original[key] });
  }
  return {expected,changes};
}

export interface WorkbookLifecycleSample {
  processID: number;
  residentBytes: number;
  rssMetric: string;
  windowLabel: string;
  pixelWidth: number;
  pixelHeight: number;
  committed: boolean;
}

export interface ReviewQuestionRefresh {
  updatedCardIDs:string[];
  updatedCount:number;
  unchangedCount:number;
  unlinkedCardCount:number;
  unavailableSourceCount:number;
  unmatchedSplitClozeCount:number;
  missingCardCount:number;
}

export interface MenuContext {
  theme?: ThemePreset;
  preserveImageColors?: boolean;
  route: "library" | "document" | "study" | "review" | "workbook";
  hasMap: boolean;
  hasDocument: boolean;
  editing: boolean;
  modal: boolean;
  globalHud?: boolean;
  hasTargetStudy?: boolean;
  undoTitle?: string | null;
  redoTitle?: string | null;
  hasSelectedTopic?: boolean;
  canUndoRating?: boolean;
  splitOrientation?: SplitOrientation | null;
  reviewAlgorithm?: "fsrs" | "sm2" | null;
}

export interface LibraryReviewSummary {
  studySetId: string;
  total: number;
  due: number;
  fresh: number;
  nextDueAt: number | null;
  preview: Flashcard[];
}

export interface BackupHistorySummary {
  formatVersion: number;
  createdAt: string;
  createdAtMicroseconds: number;
  mode: BackupScheduleConfig["mode"];
  snapshotId: string;
  counts: Record<string, number>;
  fileCount: number;
  totalBytes: number;
}

export const api = {
  ...readerTranslationApi,
  ...mindmapClipboardApi,
  ...omniSearchApi,
  ...documentFoldsApi,
  ...organizerApi,
  ...foldExportApi,
  ...systemAccentApi,
  ...inspectorColorsApi,
  ...topicFileLinkApi,
  ...studyActionsApi,
  ...studyHistoryApi,
  setMenuContext: (context: MenuContext) => invoke<void>("set_menu_context", { ...context }),
  bootstrap: loadBootstrapState,
  hostWindowMode: () => invoke<{ headless: boolean; mindWorkbookPath?: string }>("get_host_window_mode"),
  libraryStats: () => invoke<LibraryStats>("get_library_stats"),
  importQuickstartTutorial: (folderId?: string | null) => invoke<{ documentId: string; studySetId: string }>("import_quickstart_tutorial", { folderId: folderId ?? null }),
  createWorkbookFile: (path: string, workbook: Workbook) => invoke<string>("create_workbook_file", { path, workbook }),
  createWorkbookReplayJson: (workbook: Workbook) => invoke<{ path: string; revision: string }>("create_workbook_replay_json", { workbook }),
  listLibraryCategories: () => invoke<LibraryCategory[]>("list_library_categories"),
  createLibraryCategory: (name: string, parentName?: string | null) =>
    invoke<LibraryCategory>("create_library_category", { name, parentName: parentName ?? null }),
  applyLibraryCategoryAssignments: (kind: "document" | "study", ids: string[], changes: Record<string, boolean>) =>
    invoke<number>("apply_library_category_assignments", { kind, ids, changes }),
  listMindmapTemplates: () => invoke<MindMapTemplateInfo[]>("list_mindmap_templates"),
  makeMindmapTemplate: (id: string) => invoke<Workbook>("make_mindmap_template", { id }),
  makeMindmapShowcase: () => invoke<Workbook>("make_mindmap_showcase"),

  reorganizeDocument: <T = AexusDocument>(action: string, targetId: string | null, options: Record<string, unknown>) =>
    invoke<T>("reorganize_document", { action, targetId, options }),
  listDocuments: (includeTrashed = false) =>
    invoke<AexusDocument[]>("list_documents", { includeTrashed }),
  revealDocumentSource: (documentId: string) => invoke<void>("reveal_document_source", { documentId }),
  startNativeFileDrag: (documentIds: string[]) =>
    invoke<{ started: boolean; stagedPaths: string[]; stageRoot: string }>("start_native_file_drag", { documentIds }),
  importDocument: (path: string, folderId?: string | null) =>
    invoke<AexusDocument>("import_document", { path, folderId: folderId ?? null }),
  takePendingOpenFiles: () => invoke<string[]>("take_pending_open_files"),
  openExternalDocument: (path: string) => invoke<AexusDocument>("open_external_document", { path }),
  createDropStage: () => invoke<string>("create_drop_stage"),
  appendDropStageChunk: (stageDir: string, relativePath: string, chunk: Uint8Array, append: boolean) =>
    invoke<string>("append_drop_stage_chunk", chunk, {
      headers: {
        "x-stage-dir": encodeURIComponent(stageDir),
        "x-relative-path": encodeURIComponent(relativePath),
        "x-append": append ? "1" : "0",
      },
    }),
  cleanupStagedDrop: (path: string) =>
    invoke<void>("cleanup_staged_drop", { path }),
  createBlankNotebook: (title: string, paperStyle: string, pages: number, folderId?: string | null) =>
    invoke<AexusDocument>("create_blank_notebook", {
      title,
      paperStyle,
      pages,
      folderId: folderId ?? null,
    }),
  createAttachedNotebook: (studySetId: string, sourceDocumentId: string) =>
    invoke<StudySet>("create_attached_notebook", { studySetId, sourceDocumentId }),
  bindAttachedNotebook: (studySetId: string, pair: NonNullable<StudySet["attachedNotebooks"]>[number]) =>
    invoke<StudySet>("bind_attached_notebook", { studySetId, pair }),
  unbindAttachedNotebook: (studySetId: string, pair: NonNullable<StudySet["attachedNotebooks"]>[number], trashNotebook: boolean) =>
    invoke<StudySet>("unbind_attached_notebook", { studySetId, pair, trashNotebook }),
  getBookmarkNote: (documentId:string,pageIndex:number) => invoke<string|null>("get_bookmark_note",{documentId,pageIndex}),
  setBookmarkNote: (documentId:string,pageIndex:number,value:string) => invoke<string>("set_bookmark_note",{documentId,pageIndex,value}),
  updateDocument: (doc: AexusDocument) => invoke<AexusDocument>("update_document", { doc }),
  patchDocumentProgress: (
    documentId: string,
    currentPage: number,
    readingProgress: number,
    mediaPositionMilliseconds?: number | null,
    epubCharacterOffset?: number | null
  ) => invoke<AexusDocument>("patch_document_progress", {
    documentId, currentPage, readingProgress,
    mediaPositionMilliseconds: mediaPositionMilliseconds ?? null,
    epubCharacterOffset: epubCharacterOffset ?? null,
  }),
  deleteDocument: (id: string, permanent = false) =>
    invoke<void>("delete_document", { id, permanent }),
  emptyTrash: (selection: {documentIds:string[];studySetIds:string[]}) =>
    invoke<{ deletedDocumentIds: string[]; deletedStudySetIds: string[]; failedCount: number; firstFailure?: string | null }>("empty_trash",{selection}),
  restoreTrash: (selection: {documentIds:string[];studySetIds:string[]}) =>
    invoke<number>("restore_trash",{selection}),

  listFolders: () => invoke<CategoryFolder[]>("list_folders"),
  createFolder: (name: string, parentId?: string | null) =>
    invoke<CategoryFolder>("create_folder", { name, parentId: parentId ?? null }),
  renameFolder: (id: string, name: string) =>
    invoke<CategoryFolder>("rename_folder", { id, name }),
  moveFolder: (id: string, parentId: string | null) =>
    invoke<CategoryFolder>("move_folder", { id, parentId }),
  deleteFolder: (id: string) => invoke<void>("delete_folder", { id }),

  libraryStudyPreviews: (studySetIds: string[], includeNodes = true) =>
    invoke<Record<string, LibraryStudyPreview>>("library_study_previews", { studySetIds, includeNodes }),
  listStudySets: (includeTrashed = false) =>
    invoke<StudySet[]>("list_study_sets", { includeTrashed }),
  createStudySet: (title: string, documentIds: string[], folderId?: string | null) =>
    invoke<StudySet>("create_study_set", {
      title,
      documentIds,
      folderId: folderId ?? null,
    }),
  updateStudySet: (study: StudySet) => invoke<StudySet>("update_study_set", { study }),
  deleteStudySet: (id: string, permanent = false) =>
    invoke<void>("delete_study_set", { id, permanent }),
  appendStudyTopicComment: (studySetId: string, topicId: string, content: string, sourceCardId?: string | null) =>
    invoke<{ status: "added" | "duplicate"; nodeId: string; excerptId?: string | null }>(
      "append_study_topic_comment",
      { studySetId, topicId, content, sourceCardId: sourceCardId ?? null },
    ),

  renderPdfPage,
  getPdfPageText: (documentId: string, pageIndex: number) =>
    invoke<string>("get_pdf_page_text", { documentId, pageIndex }),
  getPdfPagesTextBatch: (documentId: string, pageIndices: number[]) =>
    invoke<[number, string][]>("get_pdf_pages_text_batch", { documentId, pageIndices }),
  getEpubAssetBlob: async (documentId: string, assetPath: string): Promise<Blob> => {
    const raw = await invoke<ArrayBuffer>("get_epub_asset_bytes", { documentId, assetPath });
    const bytes = new Uint8Array(raw);
    const sep = bytes.indexOf(0);
    const mime = sep > 0 ? new TextDecoder().decode(bytes.subarray(0, sep)) : "application/octet-stream";
    return new Blob([bytes.subarray(sep + 1)], { type: mime });
  },
  getPdfTextSpans: (documentId: string, pageIndex: number) =>
    invoke<PdfTextSpan[]>("get_pdf_text_spans", { documentId, pageIndex }),
  getPdfSelectionLines: loadPdfSelectionLines,
  getDocumentSearchIndex: (documentId: string, ocrOnly = false) =>
    invoke<{pageIndex:number;rawText:string;ocrText:string}[]>("get_document_search_index", { documentId, ocrOnly }),
  getEffectiveToc: (documentId: string) => invoke<TocItem[]>("get_effective_toc", { documentId }),
  ...tocApi,
  getEpubContent: (documentId: string) =>
    invoke<ParsedEpub>("get_epub_content", { documentId }),
  getMarkdownContent: (documentId: string) =>
    invoke<string>("get_markdown_content", { documentId }),
  presentReaderDefinition: (term: string) => invoke<void>("present_reader_definition", { term }),
  indexOcrPage: (documentId: string, pageIndex: number) =>
    invoke<void>("index_ocr_page", { documentId, pageIndex }),
  runOcrOnRegion: (documentId: string, pageIndex: number, rect: CodableRect) =>
    invoke<{ text: string; engine: string; confidence: number }>("run_ocr_on_region", {
      documentId,
      pageIndex,
      rect,
    }),

  listExcerpts: (studySetId?: string | null, documentId?: string | null) =>
    invoke<Excerpt[]>("list_excerpts", {
      studySetId: studySetId ?? null,
      documentId: documentId ?? null,
    }),
  studyExcerptCatalog: (studySetId: string) =>
    invoke<StudyExcerptCatalog>("study_excerpt_catalog", { studySetId }),
  createExcerpt: (input: {
    studySetId: string;
    documentId: string;
    pageIndex: number;
    text: string;
    colorIndex: number;
    rects: CodableRect[];
    kind?: Excerpt["kind"];
    textGeometryAnchor?: Excerpt["textGeometryAnchor"];
    mediaRange?: MediaTimeRange | null;
    imagePngBase64?: string | null;
    autoAddToMindMap?: boolean;
    targetParentTopicId?: string | null;
    sheetIndex?: number;
  }) => invoke<{ excerpt: Excerpt; linkedTopicId?: string | null }>("create_excerpt", { input }),
  attachExcerptToMap: (id: string, expectedUpdatedAt: number, sheetIndex: number, parentTopicId?: string | null) =>
    invoke<Excerpt>("attach_excerpt_to_map", { id, expectedUpdatedAt, sheetIndex, parentTopicId: parentTopicId ?? null }),
  mergeExcerptIntoTopic: (
    excerptId: string,
    expectedUpdatedAt: number,
    targetTopicId: string,
    expectedWorkbookRevision: number,
  ) => invoke<Excerpt>("merge_excerpt_into_topic", {
    excerptId, expectedUpdatedAt, targetTopicId, expectedWorkbookRevision,
  }),
  updateExcerpt: (excerpt: Excerpt) => invoke<Excerpt>("update_excerpt", { excerpt }),
  deleteExcerpt: (id: string) => invoke<void>("delete_excerpt", { id }),

  listAnnotations: (studySetId: string, documentId: string, pageIndex?: number | null) =>
    invoke<PageAnnotation[]>("list_annotations", {
      studySetId,
      documentId,
      pageIndex: pageIndex ?? null,
    }),
  saveAnnotation: (annotation: PageAnnotation) =>
    invoke<PageAnnotation>("save_annotation", { annotation }),
  deleteAnnotation: (id: string) => invoke<void>("delete_annotation", { id }),
  applyAnnotationHistoryStep: (id: string, expected: PageAnnotation | null, desired: PageAnnotation | null) =>
    invoke<PageAnnotation | null>("apply_annotation_history_step", { id, expected, desired }),

  listExtendedNotes: (studySetId: string, documentId: string) =>
    invoke<PdfExtendedNote[]>("list_extended_notes", { studySetId, documentId }),
  saveExtendedNote: (note: PdfExtendedNote) =>
    invoke<PdfExtendedNote>("save_extended_note", { note }),
  deleteExtendedNote: (id: string, expectedRevision?: number | null) =>
    invoke<void>("delete_extended_note", { id, expectedRevision: expectedRevision ?? null }),

  encodeMindmapFile: (workbook: Workbook, sheetId: string, format: "svg" | "xmind", darkMode: boolean) =>
    invoke<string>("encode_mindmap_file", { workbook, sheetId, format, darkMode }),
  openWorkbookFile: (path: string) =>
    invoke<{ workbook: Workbook; revision: string }>("open_workbook_file", { path }),
  saveWorkbookFile: (path: string, workbook: Workbook, expectedRevision: string) =>
    invoke<string>("save_workbook_file", { path, workbook, expectedRevision }),
  resolveCardOwner: (candidates: string[], documentId: string | null, nodeId: string) =>
    invoke<string | null>("resolve_card_owner", { candidates, documentId, nodeId }),
  getStudyWorkbook: (studySetId: string) =>
    invoke<StudyWorkbookEnvelope>("get_study_workbook", { studySetId }),
  computeMindmapLayout,
  serializeMindmapCode: (sheet: Sheet, format: "markdown" | "mermaid") =>
    invoke<string>("serialize_mindmap_code", { sheet, format }),
  parseMindmapCode: (code: string, format: "markdown" | "mermaid", baseSheet?: Sheet | null) =>
    invoke<{ sheet: Sheet; format: "markdown" | "mermaid"; warnings: string[] }>(
      "parse_mindmap_code",
      { code, format, baseSheet: baseSheet ?? null }
    ),
  getLiveCodeTemplates: () =>
    invoke<{
      templates: { id: string; name: string; format: "markdown" | "mermaid"; code: string }[];
      themes: { id: string; nameZh: string; nameEn: string; rootFill: string; rainbow: string[] }[];
    }>("get_live_code_templates"),

  listFlashcards: (studySetId?: string | null, dueOnly = false) =>
    invoke<Flashcard[]>("list_flashcards", { studySetId: studySetId ?? null, dueOnly }),
  listLibraryReviewSummaries: (nowMs?: number) =>
    invoke<LibraryReviewSummary[]>("list_library_review_summaries", { nowMs: nowMs ?? null }),
  scheduleReviewDeckDueToday: (studySetId: string, deckName: string) =>
    invoke<number>("schedule_review_deck_due_today", { studySetId, deckName }),
  refreshReviewQuestions: (cardIds:string[]) => invoke<ReviewQuestionRefresh>("refresh_existing_review_questions",{cardIds}),
  syncStudyFlashcards: (studySetId: string) =>
    invoke<number>("sync_study_flashcards", { studySetId }),
  previewFlashcardRatings: (cardId: string) =>
    invoke<ReviewSchedulePreview[]>("preview_flashcard_ratings", { cardId }),
  rateFlashcard: (cardId: string, rating: number, durationMs?: number) =>
    invoke<ReviewSchedulePreview>("rate_flashcard", { cardId, rating, durationMs: durationMs ?? null }),
  applyReviewBatch: (batch: {action:"star";ids:string[];starred:boolean} | {action:"remove";cards:[string,FlashcardEditSnapshot][]}) =>
    invoke<void>("apply_review_batch",{batch}),
  deleteReviewCard: (cardId:string,expected:FlashcardEditSnapshot) => invoke<void>("delete_review_card",{cardId,expected}),
  setFlashcardDueDate: (cardId: string, dueDate: number) =>
    invoke<Flashcard>("set_flashcard_due_date", { cardId, dueDate }),
  patchFlashcardText: (cardId: string, expected: FlashcardTextPatch, changes: FlashcardTextPatch) =>
    invoke<Flashcard>("patch_flashcard_text", { cardId, expected, changes }),
  getReviewStats: (studySetId?: string | null) =>
    invoke<ReviewStats>("get_review_stats", { studySetId: studySetId ?? null }),

  searchLibrary: (query: string, limit?: number) =>
    invoke<SearchHit[]>("search_library", { query, limit: limit ?? null }),

  listVersions: (ownerId?: string | null) =>
    invoke<NotebookVersionInfo[]>("list_versions", { ownerId: ownerId ?? null }),
  versionDigest: (kind: "study" | "document", id: string) =>
    invoke<string>("version_digest", { kind, id }),
  saveVersion: (id: string, note: string, reason = "manual", kind: "study" | "document" = "study") =>
    invoke<NotebookVersionInfo>("save_version", { [kind === "study" ? "studySetId" : "documentId"]: id, note, reason }),
  previewVersion: (versionId: string) =>
    invoke<{
      versionId: string;
      currentDigest: string;
      targetDigest: string;
      missingStudy: boolean;
      missingDocument: boolean;
      excerptDelta: number;
      flashcardDelta: number;
      workbookChanged: boolean;
      summary: string;
    }>("preview_version", { versionId }),
  restoreVersion: (versionId: string, currentDigest: string) =>
    invoke<NotebookVersionInfo>("restore_version", { versionId, currentDigest }),
  deleteVersion: (versionId: string) => invoke<void>("delete_version", { versionId }),
  getVersionStorage: () =>
    invoke<{ versionCount: number; uniqueObjectCount: number; dedupedBytes: number }>(
      "get_version_storage"
    ),
  compactVersions: () =>
    invoke<{ versionCount: number; uniqueObjectCount: number; dedupedBytes: number }>(
      "compact_versions"
    ),

  exportBackup: (mode: BackupScheduleConfig["mode"], outPath: string) =>
    invoke<BackupManifest>("export_backup", { mode, outPath }),
  captureWorkbookTransitionLayer: (snapshotRequestId?: string) => invoke<ArrayBuffer>("capture_workbook_transition_layer", { snapshotRequestId: snapshotRequestId ?? null }),
  sampleWorkbookLifecycle: (commitFrame: boolean) => invoke<WorkbookLifecycleSample>("sample_workbook_lifecycle", { commitFrame }),
  inspectBackupWithDigest: (bundlePath: string) => invoke<{ manifest: BackupManifest; packageDigest: string }>("inspect_backup_with_digest", { bundlePath }),
  restoreBackupIfPackage: (bundlePath: string, targetDir: string, expectedPackageDigest: string) =>
    invoke<string>("restore_backup_if_package", { bundlePath, targetDir, expectedPackageDigest }),
  listBackups: () => invoke<{ path: string; manifest: BackupHistorySummary | null; error?: string }[]>("list_backups"),
  saveBackupSchedule: (config: BackupScheduleConfig) =>
    invoke<BackupScheduleConfig>("save_backup_schedule", { config }),

  exportStudyFile: (
    studySetId: string,
    format: string,
    outPath: string,
    darkMode = false
  ) => invoke<string>("export_study_file", { studySetId, format, outPath, darkMode }),
  exportDocumentPdf: (request: PdfExportRequest) =>
    invoke<PdfExportSummary>("export_document_pdf", { ...request }),
  importNotebookFile: (path: string) =>
    invoke<ImportedNotebookPackage>("import_notebook_file", { path }),
  exportNotebookFile: (request: NotebookExportRequest) =>
    invoke<void>("export_notebook_file", { ...request }),
  exportReviewPackage: (studySetId: string, filePath: string, options: AnkiStudyExportOptions = {}) =>
    invoke<string>("export_review_package", { studySetId, filePath, options }),
  exportOpenPackage: (
    studySetId: string,
    filePath: string,
    includeDocuments: boolean,
    options: AnkiStudyExportOptions = {},
  ) => invoke<string>("export_open_package", { studySetId, filePath, includeDocuments, options }),

  getSkeletonPreviews: () => invoke<SkeletonPreview[]>("get_skeleton_previews"),
  getSetting: (key: string) => invoke<string | null>("get_setting", { key }),
  setSetting: (key: string, value: string) => invoke<string>("set_setting", { key, value }),
  getAppVersion: () => invoke<string>("get_app_version"),
  checkAppUpdate: () =>
    invoke<{
      currentVersion: string;
      available: boolean;
      version: string | null;
      date: string | null;
      body: string | null;
      releaseUrl: string;
    }>("check_app_update"),
  installAppUpdate: () => invoke<void>("install_app_update"),
  readMediaBase64,
};
