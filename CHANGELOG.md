# Changelog

## [1.0.14] - 2026-12-19

- **One-Click PDF / EPUB / Markdown Table of Contents → Mind Map Framework**:
  - Added a dedicated, interactive **「目录一键生成思维导图」** (`TocToMindMapDialog`) modal with smart depth presets (`仅 1 级` / `前 2 级` / `前 3 级` / `全部层级` with live node counts), searchable tri-state chapter tree checkboxes, multi-document switcher, duplicate-chapter detection (`已在脑图` badges pre-unchecked), optional book-title root grouping, automatic deep-branch folding so 500+ chapter textbooks arrive clean and spacious, clean title-only framework cards (zero boilerplate body clutter while preserving 1-click jump back to exact source PDF/EPUB pages), instant post-import camera fit, and full single-step Undo (`⌘Z` / `Ctrl+Z`).
  - Normalized flat level-encoded EPUB / Markdown TOC lists into true nested Mind Map trees (`normalizeTocTree`) and safely clamped out-of-range real-world PDF bookmark page indices.
  - Wired 5 natural entry points across the entire app: Mind Map toolbar **`目录导图`** button + Mind Map `更多` menu, an empty-canvas quick-start pill (**「从《书名》目录一键生成脑图框架」**), Study document tab right-click menu, Reader TOC drawer **`入脑图`** button (works in both Study mode and Standalone Reader), and Library PDF/EPUB/MD card right-click **`从目录一键生成学习集脑图…`**.

## [1.0.13] - 2026-12-18

- **System Default Reader & File Associations (PDF / EPUB / Markdown)**:
  - Registered native OS file associations (`CFBundleDocumentTypes` + `LSItemContentTypes` on macOS, NSIS Explorer associations on Windows) for **`.pdf` (`com.adobe.pdf`)**, **`.epub` (`org.idpf.epub-container`)**, and **`.md` / `.markdown` (`net.daringfireball.markdown`)**, so **Aexus Reader** appears directly in Finder / Explorer "Open With" menus and can be set as the system default reader for both PDF and EPUB.
  - Added full OS double-click / "Open With" handling (`RunEvent::Opened` on macOS and positional launch file arguments on Windows/macOS) with cold-start queueing and duplicate detection: double-clicking an external `.epub`, `.pdf`, or `.md` imports it into the library (or reuses the existing document without creating duplicates), focuses Aexus Reader, and opens it directly in the Reader.

- **HTML5 EPUB 3 Parser Compatibility**: Relaxed strict XML end-tag checks and expanded HTML5 named entity decoding (`&ldquo;`, `&rdquo;`, `&hellip;`, `&times;`, etc.) in `epub_engine` so real-world O'Reilly / Calibre / Z-Library EPUB 3 books containing unclosed HTML5 void tags (`<link>`, `<meta>`, `<br>`, `<hr>`, `<img>`) import and render cleanly.

## [1.0.12] - 2026-12-18

- **Native Cross-Platform OS Outbound File Drag (`MISS-16`)**:
  - Enabled native system-level file drag-out from Aexus Reader directly into external applications on both **macOS** (`NSView::beginDraggingSessionWithItems:event:source:` writing `public.file-url` + `NSFilenamesPboardType` with native file icons) and **Windows** (OLE/Shell `SHCreateShellItemArrayFromIDLists` + `BHID_DataObject` + `DoDragDrop`), achieving full compatibility with **Chrome AI chat inputs (ChatGPT / Gemini / Claude / DeepSeek), QQ, WeChat, Finder, Explorer, Desktop, and Mail**.
  - Wired native drag across all document entry points: Library grid & list cards (including multi-selected batch drag), Standalone Reader document tabs & left sidebar picker, and Study Split Workbench document tabs, hidden-tab current title, and document switcher popup, while preserving horizontal in-strip tab reordering and click-to-open suppression.
  - Stages isolated copies with clean human-readable document titles (e.g. `01_主动精读与认知重构指南.pdf`) so external apps never mutate managed library files and auto-cleans stale staged directories.
  - Preserved internal drag-and-drop into Library folders, root (`分类`), and Trash on both macOS (`onDragDropEvent`) and Windows (`dragDropEnabled: false` DOM drop) with accent drop-target highlights and zero duplicate re-imports.

## [1.0.11] - 2026-12-18

- **New Pure Black-and-White Book-R App Icon**: Updated the macOS & Windows application icon (`src-tauri/icons/*` & `assets/app-icon.png`) to a crisp pure `#000000` on 100% opaque `#FFFFFF` full-bleed Book-R emblem with Aexus-Note-style center fold depth, eliminating macOS Tahoe frosted Liquid Glass blur.
- **Pixel-Accurate Popover Anchoring, Opaque Menus & Card Polish (`MISS-15`)**:
  - Anchored Study Split Layout (`分栏布局`) flush beneath its top-right trigger and anchored Study Reader Display (`阅读显示与外观`) flush to the top-right of the PDF pane; widened Study Set switcher switches to eliminate right-edge touch.
  - Switched Library Action Menus to opaque `--card-elevated` surfaces with zero light-mode bleed-through; made Library sidebar collapse snappy (`160ms`, `0px`) with instant active-row highlight transitions.
  - Eliminated light-theme rounded white card subpixel corner artifacts across Library cards, Review deck covers, and Review flashcards.
  - Fixed Reader excerpt HUD (`.ar-excerpt-hud`) and overflow menu (`.ar-excerpt-menu`) top-of-viewport clamping and unconstrained content measurement so they never overlap the reader toolbar/titlebar or truncate items.
  - Fixed Mind Map `更多` menu single-row horizontal layout (preventing vertical stacking & bottom-edge icon slicing), reserved bottom zoom-HUD & sheetbar insets in `fitCamera` / `centerOn` / auto-reveal so newly committed freehand graphic nodes are never clipped behind bottom bars, anchored Outline `...` / `编辑备注和标签` / Tasks `编辑任务` popups directly beside clicked rows with full-width unclipped textareas, and expanded `大纲筛选` height to show color swatches cleanly.
- **In-App Review Unsaved-Edit Confirmation & Review Polish**: Replaced native dialog plugin prompts in Review unsaved-edit guards with a themed, focus-trapped in-app confirmation modal (`role="alertdialog"`) with exact focus restoration; separated Speech Settings (`朗读设置`) hit target from Play; added explicit field labels to the Card Editor; and top-aligned the Review `文档` (`原文对照`) PDF pane.
- **Architecture & Performance Hardening**: Stabilized global window/document listeners and `GraphSurface` `cameraRef` via latest-handler refs to eliminate per-render listener churn; skipped `.study-stage` split-variable mutations in `menuContext` `MutationObserver`; narrowed `DocumentReaderPane` `pdfScope` dependencies and adopted `adoptCommittedStudy` in ink-layer/rule/notebook updates; and optimized `media_preview` path verification with a targeted SQL column query outside filesystem `canonicalize()` locks.

## [1.0.10] - 2026-12-15

- **Persistent Freehand Lasso & Rectangle Selection Overlay After Mouse Release (`MISS-14`)**: Fixed the bug where drawing a freehand lasso (`lassoExcerpt`) or rectangle (`rectExcerpt` / `ocrBox`) selection vanished the instant you released the mouse button while the excerpt HUD remained open; the exact closed freehand contour or dashed rectangle now stays cleanly visible on the page with zero flicker across async cropping/OCR until committed, cleared (`清除选区` / `Escape` / outside click), or replaced by switching tools.
- **Crisper Committed Graphic Excerpts & Folded-Page HUD Anchoring**: Added crisp borders to committed `rectImage` (solid) and `lassoImage` (dashed) excerpts under the default `borderAndFill` style while keeping recall-masked excerpts borderless; transferred keyboard focus to `.ar-reader-scroll` on non-text drags so `Escape` dismisses drafts immediately across Markdown, EPUB, Image, and PDF in Study Split Workbench; anchored draft HUDs directly to visible `[data-draft-selection]` slices on folded PDF pages; and queued rapid continuous-mode drags to prevent dropped commits.

## [1.0.9] - 2026-12-15

- **Live Light ↔ Dark Theme Contrast Fix (macOS WKWebView)**: Fixed a macOS WKWebView CSS custom-property cache bug where switching Light → Dark live left Library sidebar navigation, Settings dialog labels, and Study Mind Map toolbar pills stuck in light-mode colors until restart; theme switches now flush cleanly in place while preserving scroll positions and active keyboard focus.
- **Zero Unexpected Document Tab Jumps**: Tagged passive Mind Map and Outline selections (`Delete`, `Cut`, right-click context menu, multi-select, `Collapse All`, `Show Sources` badge click, and post-edit fallback selections) with `"projection"` origin so interacting with cross-document nodes never unexpectedly switches the active PDF/document tab.
- **Consistent Popover, Action Menu & Escape Lifecycle**: Fixed flash-reopening on repeat trigger clicks across Library `...` menus, Reader TOC/Page Organizer/Immersive menus, and Mind Map popovers; fixed multi-source `"选择原文位置"` flash-dismiss on mouse release; unified capture-phase outside-click dismissal; fixed `Escape` and focus restoration across Reader Display/Pen panels, Outline `.mm-outline-notes` / `.mm-outline-menu`, and Tasks `.mm-task-pop` (Cancel / Save / Remove task / Escape).
- **Reader, Review & Appearance Polish**: Fixed Reader excerpt menu height clipping so `删除摘录` and `清除选区` stay visible without scrolling; fixed Reading Appearance panel right-edge overflow and expand jump; fixed Review dirty-form unsaved guards, one-click panel switching, and Speech panel anchoring on Deck Home / Card Browser / Stats views; fixed React deferred-updater crash in Reader PDF Page Organizer; enabled `tauri_plugin_updater` registration in headless verification mode.
- **Expanded Acceptance Miss Ledger (`MISS-10`–`MISS-13`)**: Documented all 9 rounds of dual real-user acceptance findings to prevent regressions in future releases.

## [1.0.8] - 2026-12-15

- **Permanent Bottom-Left Settings Entry & Full Settings Dialog**: Added a permanent **「设置 / Settings」** button pinned at the bottom-left of the Library sidebar (plus a header gear button whenever the sidebar is collapsed), replacing the hidden hamburger-menu-only entry.
- **Redesigned Centered Settings Dialog**: Clicking Settings opens a clean, single-screen centered dialog featuring horizontal 5-theme visual swatches, instant Language switching (`简体中文` / `English`), dark-mode image color correction, sidebar tags toggle, FSRS v5 / SM-2 review scheduler toggle, quick links to Keyboard Shortcuts and Backup & Restore, and a prominent dedicated **Software Update** card with current version display and one-click **「检查更新 / 一键更新并重启」**.
- **Updated Acceptance Miss Ledger (`MISS-09`)**: Added discoverability verification for the permanent bottom-left Settings entry and full Settings dialog across light/dark themes and collapsed sidebar states.

## [1.0.7] - 2026-12-14

- **Fixed Cold-Start Document Popover & Cross-Route Lazy CSS Bugs**: Extracted `.study-popup` / `.study-option` styles into `StudyPopup.css` imported directly by `StudyControls.tsx` so opening a document directly from Library on cold start always anchors toolbar dropdowns (`套索 ▾`, `阅读工具 ▾`, `阅读模式 ▾`, `书页查找 ▾`) cleanly below their trigger buttons without detaching to the bottom-left. Also fixed 4 additional cross-route cold-start CSS dependencies across `LiveCodeEditor`, `ReaderPage` (Review PDF source cards), `DocumentReaderPane` (Study immersive page finder), and `StudyCardSources`.
- **Fixed Software Update Modal Layout & Version Clipping**: Fixed `AppUpdateModal` stretching vertically to full viewport height on WebKit and clipping the right side of the current version badge (`v1.0.x`).
- **Fixed Reader Excerpt HUD & Margin Note Polish**: Fixed `NotFoundError` when deleting an excerpt while a HUD comment input holds focus; restored dark translucent input styling and contrast inside `.ar-excerpt-hud`; fixed left alignment of the "Show document tabs" checkbox in Reader Display settings; refined Margin Note (`页边笔记`) drawer width and styled Save/Delete action buttons; eliminated single-character orphan wraps in the Study Split Layout popover; added window-level `Escape` dismissal for the Template Gallery; and eliminated fractional-pixel translucent edge rounding in DOM rectangle crops.
- **Persistent Pre-Release Real-User Acceptance Ledger**: Added `Docs/ACCEPTANCE_MISS_LEDGER.md` (`MISS-01`–`MISS-08`) enforced before every release.

## [1.0.6] - 2026-12-14

- **True Bidirectional Mind Map ↔ Document Deletion (with Instant Undo & Zero Popups)**: Deleting a mind map node now immediately deletes its linked document excerpt highlight (and pressing `Cmd+Z` / `Ctrl+Z` restores both the mind map card and document highlight together). Deleting an excerpt from the reader HUD also deletes immediately with no confirmation dialog.
- **Smooth In-Place Mind Map Node Deletion Animation**: Fixed mind map deletion animation so deleted nodes and edges fade out cleanly in place without drifting sideways toward parent nodes, and selection moves to the nearest surviving sibling or parent instead of yanking the camera back to root.
- **Fixed Main Mind Map Card Deletion Conflict**: Fixed false `RowConflict` ("备份草稿并加载新版本") errors when deleting cards after JS integer/float roundtrips, legacy partial `nodeDetails`, or merged-excerpt deletions, and added bounded revision-conflict rebasing in `WorkbookSession`.
- **Study Set Lasso Selector & Freehand Contour Preservation**: Enabled unified Freehand / Rectangle Lasso (`自由套索摘录` / `矩形套索摘录`) across PDF, Markdown, EPUB, DOCX, TXT, and immersive Study mode; freehand lasso preserves the exact drawn contour silhouette (transparent outside the curve) inside rectangular mind map cards, with fast `cropDomPage` rendering (crisp KaTeX, list bullets/ordinals, code blocks, tables, and dark-theme EPUB backgrounds).
- **Cross-Platform Scoped `Select All` (`Cmd+A` / `Ctrl+A`)**: Replaced macOS native `PredefinedMenuItem::select_all` with deterministic scoped `edit.select_all` routing so pasting complex Markdown into notes (`LiveCodeEditor`, `NotePaper`, `StudyCardRich`, `TopicDetailsSheet`, `TopicDetailPanel`) selects 100% of the note without stopping early or leaking behind modals.
- **Decoupled In-App Updater**: Decoupled software updates from workspace/editor state, added `Cache-Control: no-cache` fresh release checks, checkpointed SQLite WAL prior to platform installation/restart, guarded modal dismissal while installing, and preserved multi-platform entries in `latest.json`.

## [1.0.5] - 2026-12-13

- **Freehand & Rectangle Lasso Selector**: Clicking the lasso tool in the study toolbar, document toolbar, or pen box now opens a mode selector popover allowing instant switching between **自由套索摘录 (Freehand Lasso)** and **矩形套索摘录 (Rectangle Lasso)**.
- **Natural Freehand Drawing & Rectangular Crop**: Fixed the freehand lasso gesture so drawing tracks your cursor smoothly with an open dashed path and live rectangular bounding-box preview (eliminating the pie/fan wedge fill artifact), and automatically crops the selection's bounding box into a clean rectangular graphic.
- **Image Excerpts as Mind Map Nodes**: Fixed image excerpt capture and mind map node layout so graphic excerpts (from both freehand lasso and rectangle selection) embed and render directly as clean, resizable rectangular image nodes in the mind map without boilerplate text clutter.

## [1.0.4] - 2026-12-13

- **In-App One-Click Updater (macOS & Windows)**: Added signed one-click software update (`检查更新` / `一键更新并重启`) inside Library Settings and the native menu bar (`检查更新…`), pulling verified `latest.json` releases directly from GitHub with live download progress, Ed25519 signature verification, macOS read-only DMG detection, SQLite WAL checkpointing before restart, and full preservation of user libraries in `AexusReader/reader.sqlite`.
- **Release Pipeline**: Updated GitHub Actions `Release` workflow to automatically sign and publish `Aexus-Reader-macOS-arm64.app.tar.gz`, `Aexus-Reader-Windows-x64-setup.exe`, `.sig` files, and `latest.json`.

## [1.0.3] - 2026-12-13

- **Cross-Platform Windows & macOS Reliability**: Added shared portable path handling (`\\?\` verbatim stripping, exFAT/FAT32/SMB atomic publication & file identity fallbacks, Windows forbidden filename/device-name sanitization, and binary chunked HTML5 drag-and-drop staging).
- **Performance & Rendering**: Split PDFium rasterization from PNG encoding, moved background PDF text extraction off the hot path, eliminated React re-renders during 240Hz live ink drawing, optimized Canvas 2D dot-grid and dirty-rect repaints, extracted ref-counted EPUB asset caching (reducing initial JS bundle size by 316 KB), and added SQLite secondary indexes and O(1) FTS5 cleanup.
- **Review & Data Integrity**: Protected manually edited flashcard answers and split-cloze siblings across study sync, comment appending, deck regeneration, and backup merges; refined Cram/Due completion states, Review shortcuts, Deck Home analytics, and Anki export isolation.
- **UI, Themes & Workflow Polish**: Completed a full 5-theme WCAG AA contrast sweep (`lightWhite`, `darkBlack`, `softGray`, `warmParchment`, `eyeCareGreen`), standardized Cmd/Ctrl shortcuts and CJK IME guards, unified unsaved-draft departure guards across Reader, Mind Map, Live Code, Review, Backup, and Standalone Workbooks, and improved responsive layouts for 1024px+ and Windows 125%–150% DPI.

## [1.0.2] - 2026-12-12

- Keep PDF source jumps on the intended page and restore EPUB positions within a chapter after layout changes. Media clip selection can be cancelled.
- Align outline selection with keyboard focus and deletion, support subtree clipboard actions, and preserve the active sheet when adding a topic from the CLI.
- Keep large review selections virtualized and apply bulk star and removal operations in a single transaction.
- Return folder contents to the parent when deleting a folder. Restore mixed trash selections and limit permanent deletion to confirmed items.
- Preview changes to bookmarks and annotations, restore deleted study sets, and preserve document version links across backup merges. A replacement backup uses the new library's referenced assets.

## [1.0.1] - 2026-12-12

- Keep reading position in sync on the shelf, including when pinning or moving a document after returning from the reader.
- Render full pages near the viewport, reuse graph geometry during branch animations and limit mounted review rows in large decks.
- Restore folder breadcrumbs, PDF shortcuts, excerpt gestures, outline navigation, comparison layout and card flip behavior from the Swift edition.
- Save versions of individual documents and study sets. Automatic versions are optional. Restoration checks for edits since the preview.
- Separate manual backups from the local schedule and preview merges or replacements before applying them.

## [1.0.0] - 2026-12-11

### Unified Cross-Platform Edition (macOS & Windows)
- Promoted the **Rust + Tauri v2 + TypeScript/React + Canvas 2D + PDFium** cross-platform architecture to the sole `main` branch codebase supporting both **macOS (Apple Silicon, macOS 14.0+)** and **Windows (10/11 x64)**.
- Unified branding as **Aexus Reader** (`com.aexus.reader`) with the crisp pure-black open-book-R emblem on white across macOS `.icns`, Windows `.ico`, DMG volume icon, and repository assets.
- Full local-first feature parity:
  - PDFium offscreen tile rendering & text selection, EPUB typography engine, Markdown/Office/image/media readers, and native offline OCR (macOS Apple Vision & Windows WinRT).
  - 4-way split Study Sets, 23-skeleton Canvas 2D mind map with mixed sub-skeletons, 3-tab floating Format Inspector, and real-time bidirectional Markdown / Mermaid Live Code.
  - FSRS v5 & SM-2 spaced repetition with progressive cloze, source-linked preview, scratchpad, 365-day heatmap, and Anki `.apkg` export.
  - SQLite WAL + FTS5 boolean search, SHA-256 deduplicated notebook version history, `.aexusbackup` whole-library incremental backups, and dual native Rust CLIs (`aexus-reader` & `aexus-mind`).
- Automated GitHub Actions CI and Release pipelines building, smoke-testing, and publishing both **`Aexus-Reader-macOS-arm64.dmg`** and **`Aexus-Reader-Windows-x64-setup.exe`**.
