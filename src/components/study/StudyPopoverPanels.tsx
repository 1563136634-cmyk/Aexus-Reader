import { useRef, useState, type ReactNode } from "react";
import { StudyReaderGlyph } from "./StudyReaderGlyph";
import { Check, ChevronLeft, ChevronRight } from "lucide-react";
import { ReaderGlyph, type ReaderGlyphKind } from "../common/ReaderGlyph";
import { shortcutKeyLabel } from "../common/ShortcutCatalog";
import { useAexusStore } from "../../store/useAexusStore";
import { useText } from "../../store/i18n";
import type { AexusDocument, SplitOrientation, StudySet, StudyViewMode } from "../../types/aexus";
import "./StudyPopoverPanels.css";

export interface PopoverMenuItem {
  id: string;
  title: string;
  subtitle?: string;
  shortcut?: string;
  icon?: ReaderGlyphKind | ReactNode;
  selected?: boolean;
  toggle?: boolean;
  disabled?: boolean;
  danger?: boolean;
  destructive?: boolean;
  keepOpen?: boolean;
  children?: PopoverMenuSection[];
  onClick?: () => void;
}

export interface PopoverMenuSection {
  id: string;
  title?: string;
  items: PopoverMenuItem[];
}

export function splitGlyphFor(orientation: SplitOrientation): ReaderGlyphKind {
  switch (orientation) {
    case "leftDocRightMap": return "splitLeftDocRightMap";
    case "topDocBottomMap": return "splitTopDocBottomMap";
    case "topMapBottomDoc": return "splitTopMapBottomDoc";
    default: return "splitLeftMapRightDoc";
  }
}

export function ReaderPopoverMenu({
  sections,
  onClose,
  minWidth,
}: {
  sections: PopoverMenuSection[];
  onClose: () => void;
  minWidth?: number;
}) {
  const [path, setPath] = useState<string[]>([]);

  let currentTitle = "";
  let activeSections = sections;
  for (const id of path) {
    let found: PopoverMenuItem | undefined;
    for (const sec of activeSections) {
      found = sec.items.find(item => item.id === id);
      if (found) break;
    }
    if (found?.children?.length) {
      currentTitle = found.title;
      activeSections = found.children;
    } else {
      break;
    }
  }

  const visibleSections = activeSections.filter(sec => sec.items.length > 0);

  return (
    <div className="sp-menu" style={minWidth ? { minWidth } : undefined}>
      {path.length > 0 && (
        <>
          <button type="button" className="sp-menu-subhead" onClick={() => setPath(p => p.slice(0, -1))}>
            <ChevronLeft size={13} strokeWidth={1.6} />
            <span>{currentTitle}</span>
          </button>
          <div className="sp-menu-hr" />
        </>
      )}
      {visibleSections.map((sec, idx) => {
        const hasIcons = sec.items.some(item => item.icon != null);
        return (
          <div key={sec.id}>
            {idx > 0 && <div className="sp-menu-hr" />}
            {sec.title && <div className="sp-menu-section-title">{sec.title}</div>}
            {sec.items.map(item => {
              const hasSub = Boolean(item.children?.length);
              return (
                <button
                  key={item.id}
                  type="button"
                  className="sp-menu-row"
                  aria-label={item.title}
                  disabled={item.disabled}
                  data-selected={item.selected && !item.toggle ? "true" : undefined}
                  data-danger={item.danger || item.destructive ? "true" : undefined}
                  onClick={() => {
                    if (item.disabled) return;
                    if (hasSub) {
                      setPath(p => [...p, item.id]);
                      return;
                    }
                    if (!item.toggle && !item.keepOpen) onClose();
                    item.onClick?.();
                  }}
                >
                  {hasIcons && (
                    <span className="sp-menu-icon" aria-hidden="true">
                      {typeof item.icon === "string"
                        ? <ReaderGlyph kind={item.icon as ReaderGlyphKind} size={15} />
                        : item.icon ?? null}
                    </span>
                  )}
                  <span className="sp-menu-text">
                    <span className="sp-menu-title">{item.title}</span>
                    {item.subtitle && <span className="sp-menu-sub">{item.subtitle}</span>}
                  </span>
                  {item.shortcut && <span className="sp-menu-shortcut" aria-hidden="true">{item.shortcut}</span>}
                  {hasSub ? (
                    <span className="sp-menu-trail sp-menu-chevron" aria-hidden="true">
                      <ChevronRight size={13} strokeWidth={1.6} />
                    </span>
                  ) : item.selected ? (
                    <span className="sp-menu-trail" aria-hidden="true">
                      <Check size={13} strokeWidth={2.2} />
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        );
      })}
    </div>
  );
}

type LinkChoice = "both" | "docToMap" | "mapToDoc" | "none";

function StudyLinkModeMenu({ value, onSelect }: { value: LinkChoice; onSelect: (mode: LinkChoice) => void }) {
  const t = useText();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const choices: [LinkChoice,string][] = [
    ["both", t("双向联动","Bidirectional")],
    ["docToMap", t("从文档定位到脑图","Document to map")],
    ["mapToDoc", t("从脑图定位到文档","Map to document")],
    ["none", t("联动关闭","Off")],
  ];
  const title = choices.find(([mode]) => mode === value)?.[1];
  function dismiss() {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  }
  return <div className="sp-link-menu"
    onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false); }}
    onKeyDown={e => {
      if (open && e.key === "Escape" && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
        e.preventDefault();
        e.stopPropagation();
        dismiss();
      }
    }}>
    <button type="button" className="sp-link-trigger" ref={trigger} aria-expanded={open}
      aria-label={t("文档与脑图联动","Source linking") + " · " + title}
      data-enabled={value !== "none"} onClick={e => { e.currentTarget.focus(); setOpen(!open); }}>
      <StudyReaderGlyph kind="crossLink"/>{title}
    </button>
    {open && <div className="sp-link-options" onMouseDown={e => e.preventDefault()}>
      <ReaderPopoverMenu minWidth={176} onClose={dismiss} sections={[{id:"link", items: choices.map(([mode,label]) => ({
        id:mode, title:label, selected:mode===value, icon:<StudyReaderGlyph kind="crossLink" size={15}/>,
        onClick:()=>onSelect(mode),
      }))}]}/>
    </div>}
  </div>;
}

/** 1:1 port of Swift WorkspaceSplitLayoutPopoverView (StudyTopToolbarView.swift:1492-1727). */
export function StudySplitLayoutPopover({
  orientation,
  viewMode,
  ratio,
  linkMode,
  documents,
  activeDocId,
  referenceID,
  onSelectOrientation,
  onSelectRatio,
  onSelectLinkMode,
  onSelectViewMode,
  onSelectReference,
  onClose,
}: {
  orientation: SplitOrientation;
  viewMode: StudyViewMode;
  ratio: number;
  linkMode: "both" | "docToMap" | "mapToDoc" | "none";
  documents: AexusDocument[];
  activeDocId: string | null;
  referenceID: string | null;
  onSelectOrientation: (orientation: SplitOrientation, defaultRatio: number) => void;
  onSelectRatio: (ratio: number) => void;
  onSelectLinkMode: (mode: "both" | "docToMap" | "mapToDoc" | "none") => void;
  onSelectViewMode: (mode: StudyViewMode) => void;
  onSelectReference: (docId: string | null) => void;
  onClose: () => void;
}) {
  const t = useText();
  const isSplitMode = viewMode === "splitDocAndMindMap" || viewMode === "splitDocAndOutline";
  const cards: Array<{
    orientation: SplitOrientation;
    title: string;
    subtitle: string;
    glyph: ReaderGlyphKind;
    defaultRatio: number;
  }> = [
    {
      orientation: "leftMapRightDoc",
      title: t("左脑图 · 右文档", "Map Left · Doc Right"),
      subtitle: t("脑图在左，文档在右", "Mind map on left"),
      glyph: "splitLeftMapRightDoc",
      defaultRatio: 0.54,
    },
    {
      orientation: "leftDocRightMap",
      title: t("左文档 · 右脑图", "Doc Left · Map Right"),
      subtitle: t("文档在左，脑图在右", "Document on left"),
      glyph: "splitLeftDocRightMap",
      defaultRatio: 0.46,
    },
    {
      orientation: "topDocBottomMap",
      title: t("上文档 · 下脑图", "Doc Top · Map Bottom"),
      subtitle: t("文档在上，脑图在下", "Document on top"),
      glyph: "splitTopDocBottomMap",
      defaultRatio: 0.5,
    },
    {
      orientation: "topMapBottomDoc",
      title: t("上脑图 · 下文档", "Map Top · Doc Bottom"),
      subtitle: t("脑图在上，文档在下", "Mind map on top"),
      glyph: "splitTopMapBottomDoc",
      defaultRatio: 0.5,
    },
  ];
  const ratios: Array<[number, string]> = [
    [0.382, "38%"],
    [0.5, "50%"],
    [0.54, "54%"],
    [0.618, "62%"],
  ];
  const focusModes: Array<[StudyViewMode, string]> = [
    ["splitDocAndMindMap", t("双栏视图", "Split")],
    ["mindMapOnly", t("纯脑图", "Map")],
    ["outlineOnly", t("纯大纲", "Outline")],
    ["docOnly", t("纯阅读", "Reader")],
  ];
  const otherDocs = documents.filter(d => d.id !== activeDocId);

  return (
    <div className="sp-split">
      <div className="sp-split-head">
        <strong>{t("四向分屏排列", "4-Way Split Layout")}</strong>
        <small>{t("双击分割线快速归中 50:50", "Double-click divider for 50:50")}</small>
      </div>
      <div className="sp-split-grid">
        {cards.map(card => {
          const active = isSplitMode && orientation === card.orientation;
          return (
            <button
              key={card.orientation}
              type="button"
              className="sp-split-card"
              aria-pressed={active}
              onClick={() => {
                onSelectOrientation(card.orientation, card.defaultRatio);
                onClose();
              }}
            >
              <ReaderGlyph kind={card.glyph} size={16} />
              <span className="sp-split-card-text">
                <b>{card.title}</b>
                <small>{card.subtitle}</small>
              </span>
            </button>
          );
        })}
      </div>
      <div className="sp-divider" />
      <div className="sp-split-row">
        <span className="sp-split-caption">{t("分屏比例", "Split Ratio")}</span>
        <div className="sp-ratio-group">
          {ratios.map(([val, label]) => (
            <button
              key={label}
              type="button"
              className="sp-ratio-pill"
              aria-pressed={Math.abs(ratio - val) < 0.015}
              onClick={() => onSelectRatio(val)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      <div className="sp-divider" />
      <div className="sp-split-row">
        <span className="sp-split-caption">{t("视图联动", "Source Linking")}</span>
        <StudyLinkModeMenu value={linkMode} onSelect={onSelectLinkMode}/>
      </div>
      <div className="sp-divider" />
      <div className="sp-focus-section">
        <span className="sp-split-caption">{t("单栏专注视图", "Focus Modes")}</span>
        <div className="sp-focus-pills">
          {focusModes.map(([mode, label]) => (
            <button
              key={mode}
              type="button"
              className="sp-focus-pill"
              aria-pressed={viewMode === mode}
              onClick={() => {
                onSelectViewMode(mode);
                onClose();
              }}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      {documents.length >= 2 && (
        <>
          <div className="sp-divider" />
          <div className="sp-focus-section">
            <div className="sp-compare-head">
              <span className="sp-split-caption">{t("双文对照视图", "Compare Side by Side")}</span>
              <span className="sp-keycap">{shortcutKeyLabel("Mod+Alt+S", useAexusStore.getState().platform === "macos")}</span>
            </div>
            <div className="sp-compare-list">
              {otherDocs.map(doc => {
                const isRef = referenceID === doc.id;
                return (
                  <button
                    key={doc.id}
                    type="button"
                    className="sp-compare-row"
                    aria-pressed={isRef}
                    onClick={() => onSelectReference(isRef ? null : doc.id)}
                  >
                    <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.48" strokeLinecap="round">
                      <rect x="1.12" y="2.1" width="5.18" height="9.8" rx="2"/>
                      <rect x="7.7" y="2.1" width="5.18" height="9.8" rx="2"/>
                      <path d="M3.52 5.04h.38 M3.52 7.56h.38 M3.52 9.8h.38 M10.1 5.04h.38 M10.1 7.56h.38 M10.1 9.8h.38" strokeWidth="1.0952"/>
                    </svg>
                    <span>{doc.title}</span>
                    {isRef && <span className="sp-compare-badge">{t("对照中", "Comparing")}</span>}
                  </button>
                );
              })}
            </div>
          </div>
        </>
      )}
    </div>
  );
}

/** 1:1 port of Swift StudySetQuickManagePopover (StudyTopToolbarView.swift:1731-1962). */
export function StudyQuickManagePopover({
  study,
  otherStudies,
  mountedDocs,
  activeDocId,
  titleDraft: initialTitle,
  onTitleChange,
  onSaveTitle,
  onOpenStudy,
  onOpenDoc,
  onAttachDocs,
  onToggleAutoAdd,
  onToggleAutoOCR,
}: {
  study: StudySet;
  otherStudies: StudySet[];
  mountedDocs: AexusDocument[];
  activeDocId: string | null;
  titleDraft: string;
  onTitleChange: (next: string) => void;
  onSaveTitle: () => void;
  onOpenStudy: (id: string) => void;
  onOpenDoc: (id: string) => void;
  onAttachDocs: () => void;
  onToggleAutoAdd: () => void;
  onToggleAutoOCR: () => void;
}) {
  const t = useText();
  const [titleDraft, setTitleDraft] = useState(initialTitle);
  const composing = useRef(false);
  const dirty = Boolean(titleDraft.trim()) && titleDraft.trim() !== study.title;

  return (
    <div className="sp-quick">
      <form
        className="sp-quick-rename"
        onSubmit={e => {
          e.preventDefault();
          if (!composing.current && dirty) onSaveTitle();
        }}
      >
        <input
          autoFocus
          aria-label={t("学习集名称", "Study set name")}
          placeholder={t("学习集名称", "Study set name")}
          value={titleDraft}
          onCompositionStart={()=>{ composing.current=true; }}
          onCompositionEnd={()=>{ composing.current=false; }}
          onKeyDown={e=>{
            if(e.key==="Enter" && (composing.current || e.nativeEvent.isComposing || e.nativeEvent.keyCode===229)) e.preventDefault();
          }}
          onChange={e => { setTitleDraft(e.target.value); onTitleChange(e.target.value); }}
        />
        <button type="submit" className="sp-quick-save" disabled={!dirty}>
          {t("保存", "Save")}
        </button>
      </form>

      {otherStudies.length > 0 && (
        <>
          <div className="sp-divider" />
          <div className="sp-focus-section">
            <span className="sp-split-caption">{t("快速切换学习集", "Switch Study Set")}</span>
            <div className="sp-quick-list">
              {otherStudies.map(ss => (
                <button
                  key={ss.id}
                  type="button"
                  className="sp-quick-item"
                  onClick={() => onOpenStudy(ss.id)}
                >
                  <ReaderGlyph kind="notebook" size={14} />
                  <span>{ss.title}</span>
                  <small>{t(`${ss.documentIDs.length} 篇`, `${ss.documentIDs.length} docs`)}</small>
                </button>
              ))}
            </div>
          </div>
        </>
      )}

      <div className="sp-divider" />
      <div className="sp-focus-section">
        <div className="sp-quick-section-head">
          <span className="sp-split-caption">
            {t(`管理学习集关联的文档 (${mountedDocs.length})`, `Linked Documents (${mountedDocs.length})`)}
          </span>
          <button type="button" className="sp-quick-add" onClick={onAttachDocs}>
            <ReaderGlyph kind="plus" size={12} />
            <span>{t("添加文档", "Attach")}</span>
          </button>
        </div>
        {mountedDocs.length === 0 ? (
          <small style={{ color: "var(--muted-text)" }}>{t("尚未关联任何文档", "No linked documents")}</small>
        ) : (
          <div className="sp-quick-list">
            {mountedDocs.map(doc => {
              const current = doc.id === activeDocId;
              return (
                <button
                  key={doc.id}
                  type="button"
                  className="sp-quick-item"
                  aria-current={current ? "true" : undefined}
                  onClick={() => onOpenDoc(doc.id)}
                >
                  <ReaderGlyph kind={doc.format === "epub" ? "pageFinder" : "singleDocument"} size={14} />
                  <span>{doc.title}</span>
                  <small>
                    {Math.max(1, doc.pageCount)} {doc.format === "epub" ? t("章", "ch") : t("页", "p")}
                  </small>
                </button>
              );
            })}
          </div>
        )}
      </div>

      <div className="sp-divider" />
      <label className="sp-quick-switch">
        <span>{t("摘录自动加入脑图", "Auto-add excerpts to mind map")}</span>
        <input type="checkbox" checked={study.autoAddToMindMap} onChange={onToggleAutoAdd} />
      </label>
      <label className="sp-quick-switch">
        <span>{t("框选截图自动离线 OCR", "Auto-OCR image excerpts")}</span>
        <input type="checkbox" checked={study.autoOcr} onChange={onToggleAutoOCR} />
      </label>
    </div>
  );
}
