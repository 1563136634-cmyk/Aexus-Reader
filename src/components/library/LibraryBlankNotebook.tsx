import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import { api } from "../../api/tauri";
import { useAexusFields, useAexusStore } from "../../store/useAexusStore";
import { useText } from "../../store/i18n";
import type { AexusDocument } from "../../types/aexus";
import { LibraryDialog, LibraryDialogActions } from "./LibraryControls";
import { LibraryGlyph } from "./LibraryGlyph";
import { requireLibraryOwner } from "./libraryEntryMetadata";
import "./LibraryStudyDialogs.css";

const paperOptions = [
  ["blank", "空白", "Blank"], ["dotted", "点阵", "Dotted"],
  ["grid", "方格", "Grid"], ["ruled", "横线", "Ruled"]
] as const;
const pageRange = { minimum: 1, maximum: 500 };

export function LibraryBlankNotebook({ parentID, signature, close, onCreated }: {
  parentID: string | null; signature?: string; close: () => void; onCreated: (document: AexusDocument) => void;
}) {
  const t = useText();
  const { dbPath, refreshLibrary } = useAexusFields("dbPath", "refreshLibrary");
  const ownerDB = useRef(dbPath).current;
  const [name, setName] = useState(() => t("未命名笔记本", "Untitled notebook"));
  const [paper, setPaper] = useState<(typeof paperOptions)[number][0]>("blank");
  const [pageText, setPageText] = useState("1");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef(false);
  const created = useRef<AexusDocument | null>(null);
  const mounted = useRef(false);
  const nameInput = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => { nameInput.current?.select(); }, []);
  useEffect(() => { if (dbPath !== ownerDB) close(); }, [dbPath, ownerDB, close]);
  const parsedPages = /^[+-]?\d+$/.test(pageText.trim()) ? Number(pageText.trim()) : NaN;
  const validPages = Number.isSafeInteger(parsedPages) && parsedPages >= pageRange.minimum && parsedPages <= pageRange.maximum;
  const locked = busy || created.current !== null;
  const stepBase = Number.isFinite(parsedPages) ? Math.max(pageRange.minimum, Math.min(pageRange.maximum, parsedPages)) : pageRange.minimum;
  const current = () => mounted.current && useAexusStore.getState().dbPath === ownerDB;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (pending.current || !validPages || !name.trim()) return;
    pending.current = true; setBusy(true); setError("");
    try {
      requireLibraryOwner(ownerDB);
      if (!created.current) {
        if (parentID !== null && !(await api.listFolders()).some(folder => folder.id === parentID)) {
          throw new Error(t("目标文件夹已不存在，请重新选择位置。", "The destination folder no longer exists. Please choose another location."));
        }
        if (!current()) return;
        created.current = await api.createBlankNotebook(name.trim(), paper, parsedPages, parentID);
      }
      if (useAexusStore.getState().dbPath !== ownerDB) return;
      await refreshLibrary();
      if (!current()) return;
      const persisted = useAexusStore.getState().documents.find(document => document.id === created.current?.id && !document.isTrashed);
      if (!persisted) throw new Error(t("笔记本文档已不存在或已移入回收站。", "The notebook is no longer available."));
      onCreated(persisted);
    } catch (failure) {
      if (current()) { setError(failure instanceof Error ? failure.message : String(failure)); nameInput.current?.focus(); }
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  return <LibraryDialog title={t("新建笔记本", "New notebook")} className="al-native-dialog al-blank-notebook-dialog"
    showHeader={false} close={close} locked={busy}>
    <form className="al-native-form al-blank-notebook" data-control-id="library.blankNotebook" data-library-sheet={signature}
      onSubmit={event => { void submit(event); }}>
      <header className="al-study-dialog-heading"><LibraryGlyph name="document" size={18}/><h2>{t("新建笔记本", "New notebook")}</h2></header>
      <input ref={nameInput} className="al-dialog-field" data-control-id="library.blankNotebook.name" autoFocus
        aria-label={t("文档名", "Document name")} placeholder={t("输入文档名", "Enter a document name")} value={name} readOnly={locked}
        onChange={event => { setName(event.target.value); setError(""); }}
        onKeyDown={event => { if (event.key === "Enter" && (event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault(); }}/>
      <section className="al-study-dialog-group al-notebook-paper-group">
        <h3>{t("纸张", "Paper")}</h3>
        <div className="al-notebook-paper" data-control-id="library.blankNotebook.paper" role="group" aria-label={t("纸张", "Paper")}>
          {paperOptions.map(([value, zh, en]) => <button key={value} type="button" aria-pressed={paper === value} disabled={locked}
            onClick={() => { setPaper(value); setError(""); }}>{t(zh, en)}</button>)}
        </div>
      </section>
      <div className="al-notebook-page-count">
        <label htmlFor="library-notebook-page-count">{t("页数", "Pages")}</label>
        <input id="library-notebook-page-count" className="al-dialog-field" data-control-id="library.blankNotebook.pageCount"
          inputMode="numeric" value={pageText} readOnly={locked} aria-invalid={!validPages}
          onChange={event => { setPageText(event.target.value); setError(""); }}
          onKeyDown={event => { if (event.key === "Enter" && (event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault(); }}/>
        <div className="al-notebook-stepper" role="group" aria-label={t("调整页数", "Adjust page count")}>
          <button type="button" disabled={locked || stepBase >= pageRange.maximum} aria-label={t("增加页数", "Increase page count")}
            onClick={() => { setPageText(String(stepBase + 1)); setError(""); }}><ChevronUp size={10}/></button>
          <button type="button" disabled={locked || stepBase <= pageRange.minimum} aria-label={t("减少页数", "Decrease page count")}
            onClick={() => { setPageText(String(stepBase - 1)); setError(""); }}><ChevronDown size={10}/></button>
        </div>
      </div>
      {!validPages && <p className="al-error">{t("页数须为 1–500 的整数。", "Page count must be an integer between 1 and 500.")}</p>}
      {busy && <p className="al-study-dialog-status" role="status">{t("正在创建…", "Creating…")}</p>}
      {error && <p className="al-error" role="alert">{error}</p>}
      <LibraryDialogActions confirmTitle={t("创建", "Create")} close={close} locked={busy} confirmDisabled={busy || !validPages || !name.trim()}/>
    </form>
  </LibraryDialog>;
}
