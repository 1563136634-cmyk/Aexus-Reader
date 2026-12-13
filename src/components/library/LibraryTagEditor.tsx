import { useEffect, useState, type FormEvent } from "react";
import { api } from "../../api/tauri";
import { useText } from "../../store/i18n";
import { useAexusFields } from "../../store/useAexusStore";
import { LibraryDialog } from "./LibraryControls";
import type { Entry } from "./LibrarySheet";

interface Props {
  entries: Entry[];
  signature: string;
  close: () => void;
  completed: () => void;
}

export function LibraryTagEditor({ entries, signature, close, completed }: Props) {
  const t = useText();
  const { documents, studySets, refreshLibrary } = useAexusFields("documents", "studySets", "refreshLibrary");
  const kind = entries[0]?.kind;
  const ids = [...new Set(entries.map(entry=>entry.id))];
  const records = (kind === "document" ? documents : studySets).filter(record=>!record.isTrashed);
  const targets = records.filter(record=>ids.includes(record.id));
  const valid = (kind === "document" || kind === "study") && ids.length > 0 && targets.length === ids.length && entries.every(entry=>entry.kind === kind);
  const [catalog,setCatalog] = useState<string[] | null>(null);
  const [changes,setChanges] = useState(new Map<string,boolean>());
  const [input,setInput] = useState("");
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  useEffect(()=>{
    let live = true;
    void api.listLibraryCategories().then(categories=>{
      if(live)setCatalog(categories.map(category=>category.name));
    }).catch(error=>{if(live)setError(String(error));});
    return ()=>{live=false;};
  },[]);
  const names = [...new Set([...(catalog ?? []),...records.flatMap(record=>record.tags),...changes.keys()])].sort((a,b)=>a.localeCompare(b,undefined,{numeric:true}));
  const newName = input.trim().replace(/^#+/,"").trim();
  function membership(name:string):boolean|"mixed" {
    const assigned = changes.get(name);
    if (assigned !== undefined) return assigned;
    const count = targets.filter(item=>item.tags.includes(name)).length;
    if (!count) return false;
    return count === targets.length ? true : "mixed";
  }
  function assign(name:string, assigned:boolean) {
    setChanges(previous=>{
      const next = new Map(previous);
      const same = targets.every(item=>item.tags.includes(name) === assigned);
      if(same)next.delete(name);else next.set(name,assigned);
      return next;
    });
    setError("");
  }
  function addName() {
    if (!newName) return;
    assign(newName,true); setInput("");
  }
  async function submit(event:FormEvent) {
    event.preventDefault();
    if (busy || !valid || !catalog || (kind !== "document" && kind !== "study")) return;
    const pending = new Map(changes);
    if(newName)pending.set(newName,true);
    if(!pending.size)return;
    setBusy(true); setError("");
    try {
      await api.applyLibraryCategoryAssignments(kind,ids,Object.fromEntries(pending));
      await refreshLibrary(); completed();
    } catch(error) { setError(String(error)); }
    finally { setBusy(false); }
  }
  const ready = valid && catalog !== null;
  return <LibraryDialog title={t("编辑分类","Edit categories")} close={close} locked={busy}>
    <form data-library-sheet={signature} data-library-sheet-ready={ready} onSubmit={submit}>
      {ids.length > 1 && <><p>{ids.length} {t("个项目","items")}</p><p>{t("勾选或取消分类。横线表示仅部分项目属于该分类。","Check or clear a category. A dash means only some selected items belong to it.")}</p></>}
      <fieldset disabled={!ready || busy} data-control-id="library.categoryEditor.categories"><legend>{t("分类","Categories")}</legend>
        {catalog === null && !error && <p role="status">{t("正在读取分类…","Loading categories…")}</p>}
        {ready && names.length === 0 && <p>{t("暂无分类，可在下方新建。","No categories yet. Add one below.")}</p>}
        <div className="al-checklist">{names.map(name=>{
          const value=membership(name);
          return <label key={name}><input type="checkbox" data-control-id={"library.categoryEditor.category."+name} checked={value===true}
            aria-checked={value} ref={node=>{if(node)node.indeterminate=value==="mixed";}} onChange={()=>assign(name,value!==true)}/>{name}
            {value==="mixed" && <small>{t("部分项目","Some items")}</small>}</label>;
        })}</div>
      </fieldset>
      <div className="al-controls"><input data-control-id="library.categoryEditor.newCategory" aria-label={t("新分类","New category")} value={input}
        autoFocus disabled={!ready || busy} onChange={event=>setInput(event.target.value)} onKeyDown={event=>{
          if (event.key !== "Enter") return;
          event.preventDefault();
          if (!event.nativeEvent.isComposing && event.keyCode !== 229) addName();
        }}/>
        <button data-control-id="library.categoryEditor.add" type="button" disabled={!ready || busy || !newName || membership(newName)===true} onClick={addName}>{t("添加","Add")}</button></div>
      {(!valid || error) && <p role="alert" className="al-error">{error || t("所选项目已不可用","A selected item is unavailable")}</p>}
      <footer><button type="button" onClick={close} disabled={busy}>{t("取消","Cancel")}</button>
        <button className="al-primary" disabled={!ready || busy || (!changes.size && (!newName || membership(newName)===true))}>{t("保存","Save")}</button></footer>
    </form>
  </LibraryDialog>;
}
