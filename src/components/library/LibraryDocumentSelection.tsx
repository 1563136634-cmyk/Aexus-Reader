import type { AexusDocument } from "../../types/aexus";
import { useText } from "../../store/i18n";
import { LibraryGlyph } from "./LibraryGlyph";
import "./LibraryDocumentSelection.css";

export interface LibraryDocumentSelectionProps {
  documents: readonly AexusDocument[];
  selectedIDs: ReadonlySet<string>;
  onToggle: (document: AexusDocument) => void;
  listHeight: number;
  emptyMessage: string;
  disabled?: boolean;
}

/** ReaderIcons.swift selectionCircleOn / Off share the same optical frame. */
export function LibrarySelectionCircle({ selected, size = 16 }: { selected: boolean; size?: number }) {
  return <svg className="al-library-selection-circle" data-selected={selected} width={size} height={size}
    style={{ width: size, height: size, flex: "none" }} viewBox="0 0 100 100" aria-hidden="true" focusable="false">
    {selected ? <><circle cx="50" cy="50" r="44" fill="var(--on-accent)" stroke="currentColor" strokeWidth={Math.max(.35, size * .012) * 100 / size}/>
      <circle cx="50" cy="50" r="39" fill="currentColor"/>
      <path d="M20.5 52L25 47.5L40.5 63L75 28.5L79.5 33L40.5 72Z" fill="var(--on-accent)"/></>
      : <circle cx="50" cy="50" r="39" fill="none" stroke="currentColor" strokeWidth={Math.max(1.15, size * .085) * 100 / size}/>}
  </svg>;
}

export function LibraryDocumentSelection({ documents, selectedIDs, onToggle, listHeight, emptyMessage, disabled = false }: LibraryDocumentSelectionProps) {
  const t = useText();
  return <div className="al-document-selection" style={{ height: listHeight }} role="group" aria-label={t("文档列表", "Documents")}>
    <div className="al-document-selection-scroll">{documents.length ? documents.map(document => {
      const selected = selectedIDs.has(document.id), epub = document.format === "epub";
      const count = document.pageCount > 0
        ? document.pageCount + (epub ? t(" 章", " chapters") : t(" 页", " pages"))
        : epub ? t("章数待解析", "Chapters pending") : t("页数待解析", "Pages pending");
      return <button key={document.id} className="al-document-choice" type="button" disabled={disabled}
        title={document.title} aria-label={document.title} aria-pressed={selected} data-library-selection-id={document.id} onClick={() => onToggle(document)}>
        <LibrarySelectionCircle selected={selected}/>
        <span className="al-document-choice-icon"><LibraryGlyph name="document" size={15}/></span>
        <span className="al-document-choice-title">{document.title}</span><small>{count}</small>
      </button>;
    }) : <p className="al-document-selection-empty">{emptyMessage}</p>}</div>
  </div>;
}
