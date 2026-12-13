import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useAexusFields, useAexusStore } from "../../store/useAexusStore";
import { useText } from "../../store/i18n";
import type { AexusDocument, StudySet } from "../../types/aexus";
import type { CreateStudySetInput } from "../../types/studyActions";
import { LibraryDialog, LibraryDialogActions } from "./LibraryControls";
import { LibraryDocumentSelection, LibrarySelectionCircle } from "./LibraryDocumentSelection";
import { LibraryGlyph } from "./LibraryGlyph";
import { filterLibraryDocuments, importLibraryDialogDocuments, refreshLibraryDialogImport, LibraryDialogImportRefreshError, type LibraryDialogImportReceipt } from "./libraryDocumentImport";
import { requireLibraryOwner } from "./libraryEntryMetadata";
import "./LibraryStudyDialogs.css";

const layoutOptions = [
  ["treeRight", "树状脑图", "Tree map"], ["framework", "框架大纲", "Framework"],
  ["treeDown", "纵向架构", "Vertical tree"], ["radial", "放射发散", "Radial"], ["freeform", "自由画布", "Free canvas"]
] as const;
const coverOptions = [
  [0, "经典天蓝", "Sky blue"], [1, "柔雾粉", "Misty rose"], [2, "鼠尾草绿", "Sage"],
  [3, "淡雅紫", "Soft violet"], [4, "暖杏金", "Apricot"]
] as const;

export function LibraryCreateStudy({ initialDocumentIDs, parentID, signature, close, completed, create }: {
  initialDocumentIDs: readonly string[]; parentID: string | null; signature: string;
  close: () => void; completed: () => void; create: (input: CreateStudySetInput) => Promise<StudySet>;
}) {
  const t = useText();
  const nameID = useId();
  const { documents, studySets, dbPath, refreshLibrary } = useAexusFields("documents", "studySets", "dbPath", "refreshLibrary");
  const ownerDB = useRef(dbPath).current;
  const available = useMemo(() => documents.filter(document => !document.isTrashed), [documents]);
  const availableIDs = useMemo(() => new Set(available.map(document => document.id)), [available]);
  const [name, setName] = useState(() => available.find(document => initialDocumentIDs.includes(document.id))?.title ?? "");
  const [selectedIDs, setSelectedIDs] = useState(() => new Set(initialDocumentIDs.filter(id => availableIDs.has(id))));
  const [layout, setLayout] = useState<CreateStudySetInput["layoutStyle"]>("treeRight");
  const [cover, setCover] = useState(() => studySets.filter(study => !study.isTrashed).length % coverOptions.length);
  const [openNow, setOpenNow] = useState(true);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState<"create" | "import" | null>(null);
  const [error, setError] = useState("");
  const [importReceipt, setImportReceipt] = useState<LibraryDialogImportReceipt | null>(null);
  const pending = useRef(false);
  const committed = useRef<{ study: StudySet; openNow: boolean } | null>(null);
  const operationOwner = useRef<object | null>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => { operationOwner.current = {}; return () => { operationOwner.current = null; }; }, []);
  useEffect(() => { if (dbPath !== ownerDB) close(); }, [dbPath, ownerDB, close]);
  useEffect(() => {
    setSelectedIDs(previous => {
      const next = new Set([...previous].filter(id => availableIDs.has(id)));
      return next.size === previous.size ? previous : next;
    });
  }, [availableIDs]);
  const visible = useMemo(() => filterLibraryDocuments(available, query), [available, query]);
  const selectedCount = [...selectedIDs].filter(id => availableIDs.has(id)).length;
  const allVisibleSelected = visible.every(document => selectedIDs.has(document.id));
  const filtering = Boolean(query.trim());
  const locked = busy !== null || committed.current !== null;
  const isCurrent = (token: object | null) => token !== null && operationOwner.current === token && useAexusStore.getState().dbPath === ownerDB;

  function toggle(document: AexusDocument) {
    if (locked) return;
    const selected = selectedIDs.has(document.id);
    setSelectedIDs(previous => {
      const next = new Set(previous);
      if (selected) next.delete(document.id); else next.add(document.id);
      return next;
    });
    if (!selected) setName(previous => previous.trim() ? previous : document.title);
  }

  async function importDocuments() {
    const token = operationOwner.current, current = () => isCurrent(token);
    if (pending.current || committed.current || !current()) return;
    pending.current = true; setBusy("import"); setError("");
    try {
      const owner = { ownerDB, isCurrent: current, t };
      const result = importReceipt ? await refreshLibraryDialogImport(importReceipt, owner)
        : await importLibraryDialogDocuments({ folderID: parentID, ...owner });
      if (!result || !current()) return;
      setImportReceipt(null);
      if (result.documents.length) {
        setSelectedIDs(previous => new Set([...previous, ...result.documents.map(document => document.id)]));
        setQuery("");
        setName(previous => previous.trim() ? previous : result.documents[0].title);
      }
      if (result.importedCount) useAexusStore.getState().showToast(t("已导入 ", "Imported ") + result.importedCount);
      setError(result.warnings.join("\n"));
    } catch (failure) {
      if (current()) {
        if (failure instanceof LibraryDialogImportRefreshError) setImportReceipt(failure.receipt);
        setError(failure instanceof Error ? failure.message : String(failure));
      }
    } finally {
      if (current()) { pending.current = false; setBusy(null); }
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    const token = operationOwner.current, current = () => isCurrent(token);
    if (pending.current || importReceipt || !current()) return;
    pending.current = true; setBusy("create"); setError("");
    try {
      requireLibraryOwner(ownerDB);
      if (!committed.current) {
        const study = await create({ title: name.trim(), documentIds: available.filter(document => selectedIDs.has(document.id)).map(document => document.id),
          folderId: parentID, layoutStyle: layout, coverPaletteIndex: cover });
        committed.current = { study, openNow };
      }
      if (useAexusStore.getState().dbPath !== ownerDB) return;
      await refreshLibrary();
      if (!current()) return;
      const state = useAexusStore.getState();
      const saved = state.studySets.find(study => study.id === committed.current?.study.id && !study.isTrashed);
      if (!saved) throw new Error(t("学习集未能读取，请重试。", "The saved study set could not be read. Please retry."));
      const shouldOpen = committed.current.openNow && state.route.kind === "library";
      completed();
      if (shouldOpen) state.setRoute({ kind: "study", studySetId: saved.id });
    } catch (failure) {
      if (current()) { setError(failure instanceof Error ? failure.message : String(failure)); nameInput.current?.focus(); }
    } finally {
      if (current()) { pending.current = false; setBusy(null); }
    }
  }

  return <LibraryDialog title={t("新建学习集", "New study set")} className="al-native-dialog al-create-study-dialog"
    showHeader={false} close={close} locked={busy !== null}>
    <form className="al-native-form al-create-study" data-library-sheet={signature} onSubmit={event => { void submit(event); }}>
      <header className="al-study-dialog-heading"><LibraryGlyph name="study" size={18}/><h2>{t("新建学习集", "New study set")}</h2></header>
      <section className="al-study-dialog-group">
        <h3><label htmlFor={nameID}>{t("学习集名称", "Study set name")}</label></h3>
        <input ref={nameInput} id={nameID} className="al-dialog-field" autoFocus value={name} readOnly={locked}
          placeholder={t("未命名学习集", "Untitled study set")} onChange={event => { setName(event.target.value); setError(""); }}
          onKeyDown={event => { if (event.key === "Enter" && (event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault(); }}/>
      </section>
      <section className="al-study-dialog-group">
        <h3>{t("精装封面色系", "Hardcover palette")}</h3>
        <div className="al-study-cover-options" role="group" aria-label={t("精装封面色系", "Hardcover palette")}>
          {coverOptions.map(([index, zh, en]) => <button key={index} type="button" aria-pressed={cover === index} disabled={locked}
            onClick={() => setCover(index)}><span className="al-study-cover-swatch" data-study-cover={index} aria-hidden="true"><i/></span><span>{t(zh, en)}</span></button>)}
        </div>
      </section>
      <section className="al-study-dialog-group">
        <h3>{t("默认脑图结构", "Default map structure")}</h3>
        <div className="al-study-layout-options" role="group" aria-label={t("默认脑图结构", "Default map structure")}>
          {layoutOptions.map(([value, zh, en]) => <button key={value} type="button" aria-pressed={layout === value} disabled={locked}
            onClick={() => setLayout(value)}>{t(zh, en)}</button>)}
        </div>
      </section>
      <section className="al-study-dialog-group">
        <div className="al-study-document-heading">
          <h3>{t("关联文档（已选 " + selectedCount + " 个）", "Linked documents (" + selectedCount + " selected)")}</h3>
          {visible.length > 1 && <button type="button" className="al-study-document-bulk" disabled={locked} onClick={() => setSelectedIDs(previous => {
            const next = new Set(previous);
            for (const document of visible) { if (allVisibleSelected) next.delete(document.id); else next.add(document.id); }
            return next;
          })}>{allVisibleSelected ? filtering ? t("取消结果选择", "Deselect results") : t("清空选择", "Clear selection")
            : filtering ? t("全选结果", "Select results") : t("全选文档", "Select all")}</button>}
          <button type="button" className="al-study-import" disabled={locked} onClick={() => { void importDocuments(); }}>
            <LibraryGlyph name="import" size={13.5}/>{importReceipt ? t("重试刷新", "Retry refresh") : t("导入本地文档…", "Import local documents…")}</button>
        </div>
        <label className="al-dialog-field al-study-document-search"><LibraryGlyph name="search" size={14}/>
          <input aria-label={t("搜索文档名称、文件名或标签", "Search title, filename, or tags")} value={query} readOnly={locked}
            placeholder={t("搜索文档名称、文件名或标签", "Search title, filename, or tags")} onChange={event => setQuery(event.target.value)}
            onKeyDown={event => { if (event.key === "Enter") event.preventDefault(); }}/></label>
        <LibraryDocumentSelection documents={visible} selectedIDs={selectedIDs} onToggle={toggle} listHeight={156} disabled={locked}
          emptyMessage={available.length ? t("没有匹配的文档，已选文档会保留", "No matching documents. Your selection is retained.")
            : t("当前文档库为空，可直接创建空白脑图学习集或点击右上角导入文档", "The library is empty. Create a blank study set or import documents above.")}/>
      </section>
      <button className="al-study-open-now" type="button" aria-pressed={openNow} disabled={locked} onClick={() => setOpenNow(value => !value)}>
        <LibrarySelectionCircle selected={openNow}/>{t("创建后立即打开学习集", "Open the study set after creation")}</button>
      {busy === "import" && <p className="al-study-dialog-status" role="status">{importReceipt ? t("正在刷新导入结果…", "Refreshing imported items…") : t("正在导入…", "Importing…")}</p>}
      {importReceipt && <p className="al-study-dialog-status" role="status">{t("已完成的导入已保留；请点击“重试刷新”后继续创建。", "Completed imports are retained. Choose Retry refresh before creating the study set.")}</p>}
      {error && <p className="al-error" role="alert">{error}</p>}
      <LibraryDialogActions confirmTitle={t("创建学习集", "Create study set")} close={close} locked={busy !== null} confirmDisabled={busy !== null || importReceipt !== null}/>
    </form>
  </LibraryDialog>;
}
