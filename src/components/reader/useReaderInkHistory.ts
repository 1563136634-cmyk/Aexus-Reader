import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { api } from "../../api/tauri";
import { useText } from "../../store/i18n";
import type { PageAnnotation } from "../../types/aexus";

type Edit = { before: PageAnnotation | null; after: PageAnnotation | null };

/** Serializes ink writes and keeps undo tied to the exact persisted annotation. */
export function useReaderInkHistory(documentID: string, studyID: string, generation: number, ink: PageAnnotation[],
  setInk: Dispatch<SetStateAction<PageAnnotation[]>>, report: (error: unknown) => void) {
  const t = useText();
  const current = useRef(ink); current.current = ink;
  const alive = useRef(true), queue = useRef<Promise<unknown>>(Promise.resolve());
  const scopeGen = useRef(0);
  const reloadGen = useRef(0);
  const history = useRef<{ undo: Edit[]; redo: Edit[] }>({ undo: [], redo: [] });
  const [, update] = useState(0);
  const [pending, setPending] = useState(0);
  useEffect(() => {alive.current = true; return () => {alive.current = false;};}, []);
  useEffect(() => {scopeGen.current++;}, [documentID, studyID]);
  useEffect(() => {reloadGen.current++; history.current = {undo: [], redo: []}; update(n => n + 1);}, [documentID, studyID, generation]);
  const refresh = () => {if (alive.current) update(n => n + 1);};
  function enqueue(work: () => Promise<boolean>): Promise<boolean> {
    if (alive.current) setPending(n => n + 1);
    const job = queue.current.then(work, work);
    queue.current = job;
    return job.then(ok => ok, error => {report(error); return false;}).finally(() => {if (alive.current) setPending(n => Math.max(0, n - 1));});
  }
  function put(saved: PageAnnotation | null, id: string) {
    current.current = [...current.current.filter(row => row.id !== id), ...(saved ? [saved] : [])];
    if (alive.current) setInk(prev => {
      const next = [...prev.filter(row => row.id !== id), ...(saved ? [saved] : [])];
      current.current = next;
      return next;
    });
  }
  const remember = (edit: Edit) => {
    history.current.undo.push(edit); history.current.undo = history.current.undo.slice(-100);
    history.current.redo = []; refresh();
  };
  function save(annotation: PageAnnotation) {
    const sGen = scopeGen.current, rGen = reloadGen.current;
    return enqueue(async () => {
      if (scopeGen.current !== sGen) return false;
      const before = current.current.find(row => row.id === annotation.id) ?? null;
      const after = await api.saveAnnotation(annotation);
      if (scopeGen.current !== sGen) return false;
      put(after, after.id);
      if (reloadGen.current === rGen) remember({before, after});
      return true;
    });
  }
  function remove(id: string) {
    const sGen = scopeGen.current, rGen = reloadGen.current;
    return enqueue(async () => {
      if (scopeGen.current !== sGen) return false;
      const before = current.current.find(row => row.id === id);
      if (!before) return false;
      await api.deleteAnnotation(id);
      if (scopeGen.current !== sGen) return false;
      put(null, id);
      if (reloadGen.current === rGen) remember({before, after: null});
      return true;
    });
  }
  function travel(redo: boolean) {
    const sGen = scopeGen.current, rGen = reloadGen.current;
    return enqueue(async () => {
      if (scopeGen.current !== sGen || reloadGen.current !== rGen) return false;
      const from = redo ? history.current.redo : history.current.undo;
      const to = redo ? history.current.undo : history.current.redo;
      const edit = from.at(-1); if (!edit) return false;
      const expected = redo ? edit.before : edit.after, desired = redo ? edit.after : edit.before;
      const id = (expected ?? desired)!.id;
      let saved: PageAnnotation | null;
      try {
        saved = await api.applyAnnotationHistoryStep(id, expected, desired);
      } catch (reason) {
        if (scopeGen.current !== sGen || reloadGen.current !== rGen) return false;
        if (String(reason).includes("annotation conflict")) {
          history.current = {undo: [], redo: []}; refresh();
          throw new Error(t("这条批注已在其他位置修改，请重新打开文档后再撤销。", "The annotation changed outside this editor. Reopen the document before undoing."));
        }
        throw reason;
      }
      if (scopeGen.current !== sGen) return false;
      put(saved, id);
      if (reloadGen.current === rGen) {
        from.pop();
        to.push(redo ? {...edit, after: saved} : {...edit, before: saved});
        refresh();
      }
      return true;
    });
  }
  return {save, remove, undo: () => travel(false), redo: () => travel(true),
    canUndo: history.current.undo.length > 0 && !pending, canRedo: history.current.redo.length > 0 && !pending, pending: pending > 0};
}
