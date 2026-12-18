import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { confirm as confirmDialog } from "@tauri-apps/plugin-dialog";
import { api } from "../../api/tauri";
import { useText } from "../../store/i18n";
import type { StandaloneDocumentOwner } from "../../store/standaloneOwner";
import type { Sheet, Workbook } from "../../types/aexus";
import type { WorkbookSession } from "./WorkbookSession";
import { reconcileTaskRollups } from "./workbookEditing";
import type { CodeLanguage } from "./LiveCodeEditor";
import { documentDrafts, hasLiveCodeDraft, type Draft } from "./LiveCodeDrafts";
import { liveCodeInputSelector, readLiveCodeText } from "./LiveCodeDocument";
import {
  checkLiveCodeSyntax, liveCodeError, sameAppliedSheet, liveCodeSyncDelayMs,
  liveCodeUndoBurstMs, liveCodeSceneTimeoutMs, liveCodeSceneFrameMs,
} from "./LiveCodeEditorState";

export interface LiveCodeHandle {
  flush(): Promise<boolean>;
  prepareHistory(redo: boolean): Promise<boolean>;
  canReload(): boolean;
  setLanguageForScene(language: CodeLanguage): Promise<void>;
}
export interface CanonicalSheetPublication { source: Sheet; canonical: Sheet }
interface Options {
  sheet: Sheet;
  workbook: Workbook;
  canonicalSheet?: CanonicalSheetPublication;
  onSheetFromCode(next: Sheet, base: Sheet, typingGroup: symbol | null): void | Promise<void>;
  owner: StandaloneDocumentOwner | null;
  studyStorage?: WorkbookSession;
  panel: RefObject<HTMLElement | null>;
  onDiagnosticsChange(open: boolean): void;
}

/** Owns one mounted sheet's draft, parse revisions, IME lock and history grouping.
 * The split view owns presentation and exports; it never mutates these refs. */
export function useLiveCodeEditor({
  sheet, workbook: incomingWorkbook, canonicalSheet, onSheetFromCode, owner, studyStorage, panel, onDiagnosticsChange,
}: Options) {
  const drafts = useMemo(() => documentDrafts(owner, studyStorage), [owner, studyStorage]);
  const lease = useRef<(() => boolean) | null>(null);
  function ownsDocument() {
    if (!mounted.current) return false;
    // Parent layout effects install the Study lease after the child mounts.
    if (!studyStorage) return true;
    return (lease.current ??= studyStorage.captureOwner())();
  }
  const ownsInput = () => owner?.active() !== false && ownsDocument();
  const initial = useRef(drafts.get(sheet.id));
  const [text, setText] = useState(initial.current?.text ?? "");
  const [language, setLanguage] = useState<CodeLanguage>(initial.current?.language ?? "markdown");
  const [status, setStatusState] = useState<"loading" | "dirty" | "ok" | "error">(initial.current ? "dirty" : "loading");
  const statusRef = useRef<"loading" | "dirty" | "ok" | "error">(initial.current ? "dirty" : "loading");
  const setStatus = (next: "loading" | "dirty" | "ok" | "error") => {
    statusRef.current = next;
    setStatusState(next);
  };
  const [issues, setIssues] = useState<string[]>([]);
  const [conflict, setConflict] = useState(false);
  const mounted = useRef(false);
  const displayedSheet = useRef<Sheet | null>(null);
  const pendingOperations = useRef(0);
  const choosingFile = useRef(false);
  const active = useRef(sheet);
  const receiver = useRef(onSheetFromCode);
  const workbook = useRef(incomingWorkbook);
  useLayoutEffect(() => { workbook.current = incomingWorkbook; }, [incomingWorkbook]);
  const draft = useRef(initial.current);
  const format = useRef(language);
  const code = useRef(text);
  const sourceLanguage = useRef(language);
  const composing = useRef(false);
  const version = useRef(0);
  const debounce = useRef<number | undefined>(undefined);
  const parsing = useRef<{ revision: number; promise: Promise<boolean> } | null>(null);
  const lastApplied = useRef<Sheet | null>(null);
  const observedSheet = useRef<Sheet | null>(null);
  const pendingCanonical = useRef<Sheet | null>(null);
  const noOpDraft = useRef(false);
  const synced = useRef<{sheet:Sheet;language:CodeLanguage;text:string} | null>(null);
  const burst = useRef<{token:symbol;lastEdit:number} | null>(null);
  const pendingGroup = useRef<symbol | null>(null);
  const explicitIntent = useRef(0);
  const discardSeq = useRef(0);
  const draftHistory = useRef<{ undo: string[]; redo: string[] }>({ undo: [], redo: [] });
  const t = useText();

  useLayoutEffect(() => {
    active.current = sheet;
  }, [sheet]);
  useLayoutEffect(() => { receiver.current = onSheetFromCode; }, [onSheetFromCode]);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      lease.current = null;
      version.current++;
      window.clearTimeout(debounce.current);
    };
  }, []);

  async function tracked<T>(operation: () => T | Promise<T>): Promise<T> {
    pendingOperations.current++;
    try { return await operation(); }
    finally { pendingOperations.current--; }
  }

  function remember(next: Draft) {
    draft.current = next;
    drafts.set(sheet.id, next);
  }

  function flush(force = false, automatic = false): Promise<boolean> {
    if (composing.current) return Promise.resolve(false);
    if (!automatic) burst.current = null;
    window.clearTimeout(debounce.current);
    const edit = draft.current;
    const group = force ? null : pendingGroup.current;
    if (!edit) return Promise.resolve(true);
    if (!ownsInput()) return Promise.resolve(false);
    const revision = version.current;
    if (parsing.current?.revision === revision) return parsing.current.promise;
    const isCurrent = () => ownsInput() && revision === version.current &&
      draft.current === edit && drafts.get(sheet.id) === edit;
    const promise = tracked(async () => {
      try {
        const syntaxIssue = checkLiveCodeSyntax(edit.text, edit.language, t);
        if (syntaxIssue) {
          if (syntaxIssue.show) onDiagnosticsChange(true);
          throw new Error(syntaxIssue.message);
        }
        const base = active.current;
        if (base !== edit.base && !force) {
          const [before, after] = await Promise.all([edit.base, base].map(s => api.serializeMindmapCode(s, edit.language)));
          if (!isCurrent()) return false;
          if (before !== after) {
            setConflict(true);
            onDiagnosticsChange(true);
            throw new Error(t("画布在编辑期间发生变化。请选择保留的版本。", "The canvas changed while editing. Choose which version to keep."));
          }
        }
        const result = await api.parseMindmapCode(edit.text, edit.language, base);
        if (!isCurrent()) return false;
        if (base !== active.current) {
          parsing.current = null;
          return flush(force, automatic);
        }
        const next = {...base,...result.sheet};
        reconcileTaskRollups(next);
        const unchanged = sameAppliedSheet(base,next);
        if (!unchanged) {
          lastApplied.current = next;
          await receiver.current(next,base,group);
          if (!isCurrent()) return false;
          if (active.current === base) active.current = next;
          synced.current = {sheet:next,language:edit.language,text:edit.text};
        }
        const applied = unchanged ? base : next;
        displayedSheet.current = sameAppliedSheet(active.current, applied) ? active.current : null;
        noOpDraft.current = unchanged && edit.text !== synced.current?.text;
        draft.current = undefined;
        drafts.delete(sheet.id);
        if (!automatic) {
          draftHistory.current = { undo: [], redo: [] };
        } else {
          draftHistory.current.undo = [];
        }
        setIssues(result.warnings ?? []);
        setStatus("ok");
        setConflict(false);
        return true;
      } catch (error) {
        if (isCurrent()) {
          setIssues([liveCodeError(error)]);
          setStatus("error");
        }
        return false;
      }
    });
    const request = { revision, promise };
    parsing.current = request;
    void promise.finally(() => { if (parsing.current === request) parsing.current = null; });
    return promise;
  }

  async function discardTextDraft(serializeCanvas = false) {
    if (!ownsInput() || drafts.get(sheet.id) !== draft.current) return;
    version.current++;
    discardSeq.current++;
    window.clearTimeout(debounce.current);
    draft.current=undefined;drafts.delete(sheet.id);
    burst.current=null;pendingGroup.current=null;noOpDraft.current=false;
    draftHistory.current={undo:[],redo:[]};
    setConflict(false);setIssues([]);onDiagnosticsChange(false);
    const source=synced.current;
    if(!serializeCanvas && source && source.sheet===active.current && source.language===format.current){
      code.current=source.text;sourceLanguage.current=source.language;setText(source.text);setStatus("ok");
      displayedSheet.current=active.current;
    }else await serialize(active.current,format.current);
  }

  async function prepareHistory(redo:boolean):Promise<boolean> {
    if(!ownsInput()||composing.current)return false;
    const pending=draft.current;
    if(!pending){
      burst.current=null;
      if(redo && draftHistory.current.redo.length){
        const nextText=draftHistory.current.redo.pop()!;
        draftHistory.current.undo.push(code.current);
        if(draftHistory.current.undo.length>100)draftHistory.current.undo.shift();
        applyLocalDraftText(nextText, format.current);
        return false;
      }
      if(!redo&&noOpDraft.current){await discardTextDraft();return false;}
      return true;
    }
    const syntaxIssue=checkLiveCodeSyntax(pending.text,pending.language,t);
    const hasLocalRedo = redo && draftHistory.current.redo.length > 0;
    if(syntaxIssue || statusRef.current==="error" || hasLocalRedo){
      const stack=redo?draftHistory.current.redo:draftHistory.current.undo;
      const other=redo?draftHistory.current.undo:draftHistory.current.redo;
      if(stack.length){
        const nextText=stack.pop()!;
        other.push(code.current);
        if(other.length>100)other.shift();
        applyLocalDraftText(nextText, pending.language);
        return false;
      }
      if(!redo && (syntaxIssue || statusRef.current==="error")){
        await discardTextDraft();
        return false;
      }
      return false;
    }
    const revision=version.current;
    const applied=await flush();
    if(!ownsInput()||!mounted.current||revision!==version.current)return false;
    if(!applied){
      if(!redo){
        if(draftHistory.current.undo.length){
          const nextText=draftHistory.current.undo.pop()!;
          draftHistory.current.redo.push(code.current);
          applyLocalDraftText(nextText, pending.language);
        } else {
          await discardTextDraft();
        }
      }
      return false;
    }
    draftHistory.current={undo:[],redo:[]};
    if(!redo&&noOpDraft.current){await discardTextDraft();return false;}
    return true;
  }

  const handle: LiveCodeHandle = {
    flush: () => flush(),
    prepareHistory,
    setLanguageForScene: async (next: CodeLanguage) => {
      if (!ownsInput()) throw new Error("The requested code editor is inactive");
      const target = active.current;
      if (composing.current || draft.current || parsing.current || choosingFile.current)
        throw new Error("Finish the current code edit before changing the snapshot language");
      if (next !== format.current) {
        explicitIntent.current++;
        await switchLanguage(next);
      }
      const deadline = performance.now() + liveCodeSceneTimeoutMs;
      while (mounted.current && ownsInput() && target === active.current && performance.now() < deadline) {
        if (draft.current || composing.current || format.current !== next) break;
        const el = panel.current;
        if (el?.dataset.mapCodeState === "error") break;
        if (displayedSheet.current === target && el?.dataset.mapLanguage === next && el.dataset.mapCodeState === "ready") {
          const input = el.querySelector<HTMLElement>(liveCodeInputSelector);
          if (input && input.dataset.composing !== "true" && readLiveCodeText(input) === code.current) return;
        }
        await new Promise(resolve => setTimeout(resolve,liveCodeSceneFrameMs));
      }
      throw new Error("Live code did not render the requested sheet and language");
    },
    canReload: () => ownsInput() && status === "ok" && !conflict &&
      !composing.current && !draft.current && !parsing.current && !choosingFile.current &&
      pendingOperations.current === 0 && displayedSheet.current === sheet && active.current === sheet &&
      code.current === text && format.current === language &&
      !hasLiveCodeDraft(workbook.current, owner, studyStorage)
  };
  const onFlushRef = useRef<(event: Event) => void>(() => {});
  onFlushRef.current = (event: Event) => {
    if (!ownsInput()) return;
    const {pending} = (event as CustomEvent<{pending: Promise<void>[]}>).detail;
    pending.push(flush().then(ok => {
      if (ownsInput() && !ok) throw new Error(t("请先完成当前代码编辑。", "Finish the current code edit first."));
    }));
  };
  useLayoutEffect(() => {
    const onFlush = (event: Event) => onFlushRef.current(event);
    window.addEventListener("aexus-flush-code", onFlush);
    return () => window.removeEventListener("aexus-flush-code", onFlush);
  }, []);
  async function serialize(s: Sheet, lang: CodeLanguage, preserveGroup = false): Promise<"applied" | "stale" | "failed"> {
    if (!preserveGroup) { burst.current = null;pendingGroup.current = null; }
    const revision = ++version.current;
    noOpDraft.current = false;
    displayedSheet.current = null;
    if (!preserveGroup) setStatus("loading");
    try {
      const source = synced.current;
      const keepAuthoredText = preserveGroup && source?.language === lang
        && canonicalSheet?.canonical === s && canonicalSheet.source === source.sheet;
      const [rendered, submitted] = await Promise.all([
        api.serializeMindmapCode(s, lang),
        keepAuthoredText ? api.serializeMindmapCode(source.sheet, lang) : undefined,
      ]);
      // A background tab can finish displaying its own source without owning input.
      if (!ownsDocument() || version.current !== revision || active.current !== s || format.current !== lang) return "stale";
      // A storage receipt can normalize metadata without changing the code.
      // Keep the user's formatting through that acknowledgement.
      const next = keepAuthoredText && submitted === rendered ? source.text : rendered;
      if (pendingCanonical.current === s) pendingCanonical.current = null;
      displayedSheet.current = s;
      synced.current = {sheet:s,language:lang,text:next};
      const unchangedText = preserveGroup && next === code.current;
      code.current = next;
      sourceLanguage.current = lang;
      if (!unchangedText) draftHistory.current = { undo: [], redo: [] };
      setText(next);
      setStatus("ok");
      setIssues([]);
      return "applied";
    } catch (error) {
      if (ownsDocument() && version.current === revision && active.current === s && format.current === lang) {
        setIssues([liveCodeError(error)]);
        setStatus("error");
        return "failed";
      }
      return "stale";
    }
  }
  function syncCanonicalSheet(target: Sheet) {
    const revision = version.current, lang = format.current;
    const current = () => pendingCanonical.current === target && mounted.current && ownsInput()
      && !composing.current && active.current === target && version.current === revision && format.current === lang;
    if (!current()) return;
    const finish = () => {
      if (!current() || draft.current) return;
      if (displayedSheet.current === target) { pendingCanonical.current = null; return; }
      void serialize(target, lang, true);
    };
    // A parser may still be returning its submitted sheet when canonical publication arrives.
    // Keep its normal base comparison, then render the actual saved code if it stayed current.
    if (draft.current) void flush(false, true).then(finish);
    else finish();
  }

  useEffect(() => {
    const applied = lastApplied.current, previous = observedSheet.current;
    const ownedCanonical = canonicalSheet?.canonical === sheet && canonicalSheet.source.id === sheet.id
      && (canonicalSheet.source === previous || canonicalSheet.source === applied);
    observedSheet.current = sheet;
    lastApplied.current = null;
    pendingCanonical.current = null;
    if (applied === sheet) {
      displayedSheet.current = sheet;
      return;
    }
    if (ownedCanonical) {
      pendingCanonical.current = sheet;
      syncCanonicalSheet(sheet);
      return;
    }
    burst.current = null;pendingGroup.current = null;
    if (composing.current) return;
    if (draft.current) {
      void flush();
      return;
    }
    void serialize(sheet, format.current);
  }, [sheet]);

  function markTyping() {
    const now=performance.now(),previous=burst.current;
    const token=previous&&now-previous.lastEdit<=liveCodeUndoBurstMs ? previous.token : Symbol("Live Code typing");
    burst.current={token,lastEdit:now};
    pendingGroup.current=token;
  }
  function applyLocalDraftText(next: string, lang: CodeLanguage) {
    noOpDraft.current = false;
    version.current++;
    code.current = next;
    sourceLanguage.current = lang;
    setText(next);
    format.current = lang;
    setLanguage(lang);
    const current = active.current, source = synced.current;
    const displayed = displayedSheet.current ?? (source?.language === lang ? source.sheet : null);
    const base = draft.current?.base ?? (displayed?.id === current.id ? displayed : current);
    remember({text: next, language: lang, base});
    setStatus("dirty");
    setIssues([]);
    setConflict(false);
    window.clearTimeout(debounce.current);
    if (!composing.current) debounce.current = window.setTimeout(() => { void flush(false,true); }, liveCodeSyncDelayMs);
  }
  function edit(next: string, lang = format.current, typing = true) {
    if (!ownsInput()) return;
    if(typing&&next===code.current&&lang===format.current)return;
    if(next!==code.current){
      draftHistory.current.undo.push(code.current);
      if(draftHistory.current.undo.length>100)draftHistory.current.undo.shift();
      draftHistory.current.redo=[];
    }
    if(!typing){burst.current=null;pendingGroup.current=null;}
    else if(!composing.current)markTyping();
    noOpDraft.current = false;
    version.current++;
    code.current = next;
    sourceLanguage.current = lang;
    setText(next);
    format.current = lang;
    setLanguage(lang);
    // The canvas can change while the system IME still owns its marked text.
    // Compare against the sheet actually displayed when typing started.
    const current = active.current, source = synced.current;
    const displayed = displayedSheet.current ?? (source?.language === lang ? source.sheet : null);
    const base = draft.current?.base ?? (typing && displayed?.id === current.id ? displayed : current);
    remember({text: next, language: lang, base});
    setStatus("dirty");
    setIssues([]);
    setConflict(false);
    window.clearTimeout(debounce.current);
    if (!composing.current) debounce.current = window.setTimeout(() => { void flush(false,true); }, liveCodeSyncDelayMs);
  }

  async function switchLanguage(next: CodeLanguage) {
    const previous = sourceLanguage.current;
    format.current = next;
    setLanguage(next);
    const pending = serialize(active.current, next);
    const revision = version.current;
    const result = await pending;
    if (result === "failed" && ownsDocument() && revision === version.current && format.current === next) {
      // Keep the untouched source paired with its language when IPC serialization fails.
      format.current = previous;
      setLanguage(previous);
    }
  }

  async function changeLanguage(next: CodeLanguage) {
    if (!ownsInput()) return;
    // Even clicking the current language supersedes an earlier pending conversion.
    const intent = ++explicitIntent.current;
    if (next === format.current) return;
    const revision = version.current;
    if (!await flush() || !ownsInput() || !mounted.current ||
        intent !== explicitIntent.current || revision !== version.current) return;
    await switchLanguage(next);
  }

  function onComposition(activeComposition: boolean) {
    if (!ownsInput()) return;
    composing.current = activeComposition;
    window.clearTimeout(debounce.current);
    if (activeComposition) version.current++;
    else if (mounted.current && draft.current) {
      markTyping();
      debounce.current = window.setTimeout(() => { void flush(false, true); }, liveCodeSyncDelayMs);
    } else if (mounted.current && pendingCanonical.current) {
      syncCanonicalSheet(pendingCanonical.current);
    } else if (mounted.current && displayedSheet.current !== active.current) {
      // No text change (cancelled IME). Catch up with the deferred canvas.
      void serialize(active.current, format.current);
    }
  }

  async function snapshot() {
    if (!ownsInput() || !await flush() || !ownsInput() || !mounted.current || !panel.current)
      throw new Error(t("请先完成当前代码编辑。", "Finish editing the code first."));
    const current = active.current, book = workbook.current;
    return {
      sheet: current, host: panel.current,
      workbook: {...book, sheets: book.sheets.map(s => s.id === current.id ? current : s)},
    };
  }

  async function loadFile(selected: File) {
    const revision = version.current, intent = ++explicitIntent.current;
    const content = (await selected.text()).replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
    if (!mounted.current || !ownsInput() || revision !== version.current || intent !== explicitIntent.current) return;
    const firstStatement = content.split("\n").map(line => line.trim()).find(line =>
      line && !line.startsWith("%%") && !line.startsWith("```"));
    const lang = /\.(mmd|mermaid)$/i.test(selected.name) || firstStatement === "mindmap" ? "mermaid" : "markdown";
    await applyExplicitSource(content, lang, intent);
  }

  async function applyExplicitSource(content: string, lang: CodeLanguage, intent = ++explicitIntent.current) {
    if (composing.current || !ownsInput()) return;
    const revision = version.current, discarded = discardSeq.current, pending = draft.current;
    if (pending) {
      const syntaxIssue = checkLiveCodeSyntax(pending.text, pending.language, t);
      if (syntaxIssue || statusRef.current === "error" || conflict) {
        const msg = t(
          "当前代码草稿包含未保存的错误或冲突，继续将会用新内容覆盖草稿。确定替换？",
          "The current code draft has unsaved errors or conflicts. Continuing will replace it with the new content. Replace draft?"
        );
        const ok = isTauri()
          ? await confirmDialog(msg, { title: t("替换当前代码草稿", "Replace code draft"), kind: "warning", okLabel: t("替换", "Replace"), cancelLabel: t("取消", "Cancel") })
          : window.confirm(msg);
        if (!ok || !mounted.current || !ownsInput() || composing.current || revision !== version.current || discarded !== discardSeq.current || intent !== explicitIntent.current) return;
        // Drop the stale/conflicted draft so edit() captures the fresh active sheet as its base.
        draft.current = undefined;
        drafts.delete(sheet.id);
        setConflict(false);
      } else {
        if (!await flush()) return;
        if (!mounted.current || !ownsInput() || composing.current || discarded !== discardSeq.current || intent !== explicitIntent.current || draft.current) return;
      }
    } else if (!mounted.current || !ownsInput() || composing.current || revision !== version.current || discarded !== discardSeq.current || intent !== explicitIntent.current) {
      return;
    }
    edit(content, lang, false);
    await flush();
  }

  async function retry() {
    if (draft.current) await flush();
    else await serialize(active.current, format.current);
  }

  return {
    text, language, status, issues, conflict, hasDraft: !!draft.current, handle,
    ownsInput, isMounted: () => mounted.current, tracked, snapshot,
    readSource: () => ({text: code.current, language: sourceLanguage.current}),
    setChoosingFile: (choosing: boolean) => { choosingFile.current = choosing; },
    reportIssue: (error: unknown) => { setIssues([liveCodeError(error)]); },
    edit, flush, changeLanguage, onComposition, discardTextDraft, retry, loadFile, applyExplicitSource,
  };
}
