import { updateResearchStatus } from "../reader/readerControlStatus";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ResearchWebHost, type ResearchAddress, type ResearchWebController } from "./ResearchWebHost";
import { ArrowLeft, ArrowRight, BookOpen, Check, ExternalLink, FileText, Globe, Lock, Unlock } from "lucide-react";
import { ReaderGlyph } from "../common/ReaderGlyph";
import { api } from "../../api/tauri";
import { useLiveCommands } from "../../store/liveCommands";
import { browserCommand } from "./ResearchBrowserCommands";
export { runResearchBrowser } from "./ResearchBrowserCommands";
import { useText } from "../../store/i18n";
import { useAexusFields } from "../../store/useAexusStore";
import type { AexusDocument, Excerpt, Flashcard, SearchHit, StudySet, Topic } from "../../types/aexus";
import "./StudyResearchDrawer.css";

interface Props {
  study?: StudySet | null;
  documents: AexusDocument[];
  excerpts: Excerpt[];
  activeDocumentId: string | null;
  focusedTitle?: string | null;
  focusedTopicId?: string | null;
  focusedTopic?: Topic | null;
  request?: {id:string;text:string} | null;
  refreshKey?: number;
  canAddToCard?: boolean;
  onAddDefinitionToCard?: (term: string, definition: string, sourceCardId?: string | null) => void;
  onJump: (docId: string, page: number, excerptId?: string) => void;
  onClose: () => void;
}

const providers = [
  ["video","视频","Video","https://search.bilibili.com/all?keyword=%s"],
  ["dictionary","字典","Dictionary","https://www.youdao.com/result?word=%s&lang=en"],
  ["text","文本","Web","https://www.bing.com/search?q=%s"],
  ["academic","学术","Academic","https://scholar.google.com/scholar?q=%s"],
  ["questions","问答","Questions","https://www.zhihu.com/search?type=content&q=%s"],
  ["images","图片","Images","https://www.bing.com/images/search?q=%s"],
  ["translation","翻译","Translation","https://translate.google.com/?sl=auto&tl=zh-CN&text=%s&op=translate"],
  ["pdf","PDF","PDF","https://www.bing.com/search?q=%s%20filetype%3Apdf"],
] as const;

function httpAddress(raw: string): URL | null {
  try {
    const url = new URL(raw);
    return ["https:", "http:"].includes(url.protocol) && url.hostname && !url.username && !url.password ? url : null;
  } catch { return null; }
}

function snippet(value: string, term: string) {
  if (!term.trim()) return value;
  const i = value.toLocaleLowerCase().indexOf(term.trim().toLocaleLowerCase());
  if (i < 0) return value;
  const start = Math.max(0, i - 36);
  const end = i + term.trim().length;
  return <>{start > 0 && "…"}{value.slice(start, i)}<mark>{value.slice(i,end)}</mark>{value.slice(end, end + 140)}{end + 140 < value.length && "…"}</>;
}

const cleanSnippet = (s: string) => s.replace(/[【】]/g, "");
const asTerm = (s: string) => s.trim();

interface LookupHistory {terms:string[];index:number;text:string}

function readHistory(key:string):LookupHistory {
  try {
    const raw=JSON.parse(localStorage.getItem(key) || "null");
    if (raw && Array.isArray(raw.terms)) {
      const terms=raw.terms.filter((term:unknown)=>typeof term==="string" && !!term.trim()).slice(-64) as string[];
      const saved=Number.isSafeInteger(raw.index) ? raw.index as number : terms.length-1;
      const index=terms.length ? Math.max(0,Math.min(terms.length-1,saved)) : -1;
      return {terms,index,text:typeof raw.text==="string"?raw.text:terms[index] ?? ""};
    }
  } catch { /* The drawer remains usable if local preference storage is unavailable. */ }
  return {terms:[],index:-1,text:""};
}

function collectTopicIdentities(topic: Topic | null | undefined, focusedTopicId?: string | null) {
  const nodeIds = new Set<string>();
  const excerptIds = new Set<string>();
  if (focusedTopicId) nodeIds.add(focusedTopicId);
  if (!topic) return { nodeIds, excerptIds };
  if (topic.id) nodeIds.add(topic.id);
  if (typeof topic.foreignID === "string" && topic.foreignID) nodeIds.add(topic.foreignID);
  const extras = topic.extras ?? {};
  const legacy = extras["aexus.margin.legacyNodeID"];
  if (typeof legacy === "string" && legacy) nodeIds.add(legacy);
  const mergedTopics = extras["aexusMergedTopics"];
  if (Array.isArray(mergedTopics)) {
    for (const entry of mergedTopics) {
      if (!entry || typeof entry !== "object") continue;
      const obj = entry as Record<string, unknown>;
      if (typeof obj.id === "string" && obj.id) nodeIds.add(obj.id);
      if (typeof obj.foreignID === "string" && obj.foreignID) nodeIds.add(obj.foreignID);
      const ex = obj.extras as Record<string, unknown> | undefined;
      if (typeof ex?.["aexus.margin.legacyNodeID"] === "string" && ex["aexus.margin.legacyNodeID"]) {
        nodeIds.add(ex["aexus.margin.legacyNodeID"]);
      }
    }
  }
  for (const key of ["aexus.margin.excerptID", "aexusExcerptID", "excerptID"]) {
    const val = extras[key];
    if (typeof val === "string" && val) excerptIds.add(val);
  }
  const details = extras["aexus.margin.nodeDetails"];
  if (details && typeof details === "object") {
    const d = details as Record<string, unknown>;
    if (typeof d.excerptID === "string" && d.excerptID) excerptIds.add(d.excerptID);
    if (Array.isArray(d.mergedExcerptIDs)) {
      for (const id of d.mergedExcerptIDs) if (typeof id === "string" && id) excerptIds.add(id);
    }
  }
  for (const key of ["mergedExcerptIDs", "aexus.margin.excerptIDs", "aexusMergedExcerptIDs"]) {
    const arr = extras[key];
    if (Array.isArray(arr)) {
      for (const id of arr) if (typeof id === "string" && id) excerptIds.add(id);
    }
  }
  const sources = extras["aexusSources"];
  if (Array.isArray(sources)) {
    for (const entry of sources) {
      if (entry && typeof entry === "object") {
        const id = (entry as Record<string, unknown>).excerptID;
        if (typeof id === "string" && id) excerptIds.add(id);
      }
    }
  }
  return { nodeIds, excerptIds };
}

export function StudyResearchDrawer({study, documents, excerpts, activeDocumentId, focusedTitle, focusedTopicId, focusedTopic, request, refreshKey, canAddToCard, onAddDefinitionToCard, onJump, onClose}: Props) {
  const t = useText();
  const { settings, setSetting, dbPath } = useAexusFields("settings", "setSetting", "dbPath");
  const historyKey="aexus.research.history."+dbPath;
  const [restored]=useState(()=>readHistory(historyKey));
  const [tab, setTab] = useState<"links" | "dictionary" | "browser">("links");
  const [value, setValue] = useState(() => restored.text || asTerm(focusedTitle ?? ""));
  const [composition, setComposition] = useState(false);
  const [history, setHistory] = useState<string[]>(restored.terms);
  const [cursor, setCursor] = useState(restored.index);
  const [scope, setScope] = useState<"library" | "study" | "doc">(study ? "study" : activeDocumentId ? "doc" : "library");
  const [result, setResult] = useState<{query:string; rows:SearchHit[]; error?:string} | null>(null);
  const [definitions,setDefinitions] = useState<Flashcard[] | null>(null);
  const [definitionError,setDefinitionError] = useState("");
  const [error,setError] = useState("");
  const [address,setAddress] = useState<ResearchAddress|null>(null);
  const [dictionary,setDictionary] = useState<{term:string; definition:string|null; available:boolean; error?:string} | null>(null);
  const [engineDraft,setEngineDraft] = useState<string|null>(null);
  const [savingEngine,setSavingEngine] = useState(false);
  const webRevision=useRef(0);
  const engineChoice=useRef(0);
  const webController=useRef<ResearchWebController|null>(null);
  const drawer=useRef<HTMLElement>(null);
  const [retry, setRetry] = useState(0);
  const input = useRef<HTMLTextAreaElement>(null);
  const [appliedRequestId,setAppliedRequestId]=useState<string>();
  const query = asTerm(value);
  const locked = settings["research.browser.locked"] === "true";
  const provider = providers.find(p => p[0] === settings["research.browser.provider"]) ?? providers[2];
  const docs = useMemo(() => new Map(documents.filter(d => !d.isTrashed).map(d => [d.id,d])), [documents]);
  const currentDoc = activeDocumentId ? docs.get(activeDocumentId) : null;
  const studyDocs = new Set(study?.documentIDs ?? []);
  const allowed = (id: string) => docs.has(id) && (scope === "library" || (scope === "study" ? studyDocs.has(id) : id === activeDocumentId));
  useEffect(() => {
    if (!locked && focusedTitle?.trim()) setValue(asTerm(focusedTitle));
  }, [focusedTitle, locked]);
  useEffect(() => {
    if (!request) return;
    setValue(request.text);
    storeTerm(request.text);
    setTab("links");
    setError("");
  }, [request?.id]);

  useLayoutEffect(()=>{
    const applied=!!request && value===request.text && tab==="links" && input.current?.value===request.text.replace(/\r\n?/g,"\n");
    setAppliedRequestId(applied ? request.id : undefined);
    if(applied)updateResearchStatus(drawer.current,{requestID:request.id,query:value});
  },[request,value,tab]);
  useEffect(() => {
    if (tab!=="dictionary" || !query || composition) return;
    let active=true;
    const timer=window.setTimeout(()=>{
      invoke<{available:boolean;definition:string|null}>("research_dictionary",{term:query})
        .then(response=>{if(active)setDictionary({term:query,...response});})
        .catch(reason=>{if(active)setDictionary({term:query,available:false,definition:null,error:String(reason)});});
    },220);
    return ()=>{active=false;window.clearTimeout(timer);};
  },[tab,query,composition,retry]);
  useEffect(() => {
    if (locked) return;
    const onSelected = () => {
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed) return;
      const node = selection.anchorNode;
      const el = node?.nodeType === Node.ELEMENT_NODE ? node as Element : node?.parentElement;
      if (!el?.closest(".ar-reader")) return;
      const text = asTerm(selection.toString());
      if (text) setValue(text);
    };
    document.addEventListener("pointerup", onSelected);
    return () => document.removeEventListener("pointerup", onSelected);
  }, [locked]);

  useEffect(() => {
    if (tab !== "links" || composition || !query) return;
    let live = true;
    const timer = window.setTimeout(() => {
      api.searchLibrary(query, 160).then(rows => {
        if (live) setResult({ query, rows });
      }).catch(err => { if (live) setResult({ query, rows: [], error: String(err) }); });
    }, 220);
    return () => { live = false; window.clearTimeout(timer); };
  }, [query, composition, tab, retry, refreshKey]);
  useEffect(() => {
    if (tab !== "dictionary" || !study) return;
    let live = true; setDefinitionError(""); setDefinitions(null);
    api.listFlashcards(study.id).then(rows => { if (live) setDefinitions(rows); })
      .catch(err => { if (live) setDefinitionError(String(err)); });
    return () => { live = false; };
  }, [tab, study?.id, retry, refreshKey]);

  function remember(terms:string[],index:number,text:string) {
    setHistory(terms);setCursor(index);
    try {localStorage.setItem(historyKey,JSON.stringify({terms,index,text}));} catch { /* Keep this session's history in memory. */ }
  }
  function storeTerm(term=query) {
    if (!term.trim()) return;
    if (history[cursor]===term) {remember(history,cursor,term);return;}
    const next=[...history.slice(0,cursor+1),term].slice(-64);
    remember(next,next.length-1,term);
  }
  function navigate(step: number) {
    const i = cursor + step;
    if (!history[i]) return;
    remember(history,i,history[i]);setValue(history[i]);
  }
  function webURL(dictionary = false,term=query,selected=provider) {
    if (!term) return null;
    if (!dictionary && /^https?:\/\//i.test(term)) return httpAddress(term);
    const engine = dictionary ? providers[1] : selected;
    const template = settings["research.browser.template."+engine[0]] ?? engine[3];
    if (!template.includes("%s")) return null;
    try {
      const encoded=encodeURIComponent(term).replace(/[!'()*]/g,c=>"%"+c.charCodeAt(0).toString(16).toUpperCase());
      return httpAddress(template.replaceAll("%s",encoded));
    } catch {return null;}
  }
  useLiveCommands(req=>{
    if(req.command!=="research.browser.execute") return undefined;
    if(req.studySetID && req.studySetID!==study?.id || req.documentID && req.documentID!==activeDocumentId) return undefined;
    const command=browserCommand(req);
    const host=drawer.current, execute=webController.current;
    if (!host?.getClientRects().length || !execute) throw new Error("The active research drawer has not mounted");
    const owner=host.dataset.browserOwner, doc=host.dataset.browserDocument;
    const ownsRequest=()=>host.isConnected && host.dataset.browserOwner===owner && host.dataset.browserDocument===doc;
    let revision=address?.id ?? null;
    if(command.action==="search") {
      const term=command.query!.trim();
      const url=webURL(false,term);
      if(!url) throw new Error("Invalid research address or search provider URL");
      revision=++webRevision.current;
      setValue(term);setAddress({id:revision,url:url.href,signal:req.signal});
      storeTerm(term);
    }
    setEngineDraft(null);setError("");setTab("browser");
    updateResearchStatus(host,{browserID:req.id,browserResult:{requestID:req.id,action:command.action,status:"queued",message:"",outputPath:command.outputPath??null}});
    return execute(command,revision,ownsRequest).then(result=>{
      const current={requestID:req.id,action:command.action,status:"executed",message:result.title||result.url||"",completedAt:new Date().toISOString(),outputPath:command.outputPath ?? null};
      if(ownsRequest()&&!req.signal?.aborted)updateResearchStatus(host,{browserID:req.id,browserResult:current});
      return {researchBrowserRequestID:req.id,researchBrowserResult:current,browser:{...result,...current}};
    }).catch((reason:unknown)=>{
      if(ownsRequest()&&!req.signal?.aborted)updateResearchStatus(host,{browserID:req.id,browserResult:{requestID:req.id,action:command.action,status:"failed",message:String(reason),completedAt:new Date().toISOString(),outputPath:command.outputPath??null}});
      throw reason;
    });
  });
  function launch(dictionary = false,selected=provider) {
    const url = webURL(dictionary,query,selected);
    if (!url) { setError(t("请输入有效查询词或 HTTP(S) 网址","Enter a search term or an HTTP(S) URL")); return; }
    setError(""); storeTerm();
    setAddress({id:++webRevision.current,url:url.href});setTab("browser");
  }
  async function saveTemplate() {
    if(engineDraft===null || savingEngine)return;
    if(!engineDraft.includes("%s") || !httpAddress(engineDraft.replaceAll("%s","term"))) {
      setError(t("搜索地址须为带 %s 关键词的 HTTP(S) 网址","Enter an HTTP(S) search URL with %s for the term")); return;
    }
    setSavingEngine(true);setError("");
    try {
      const ok = await setSetting("research.browser.template."+provider[0],engineDraft.trim());
      if (ok === false) { setError(t("保存搜索地址失败，请重试","Failed to save search URL. Please try again.")); return; }
      setEngineDraft(null);
    }
    catch(err) {setError(String(err));}
    finally {setSavingEngine(false);}
  }
  function jump(id: string, page: number, excerptId?: string) {
    storeTerm();
    onJump(id, Math.max(0, page), excerptId);
  }
  const indexed = result?.query === query ? result : null;
  const matching = indexed?.rows.filter(hit => hit.documentID && allowed(hit.documentID)) ?? [];
  const seen = new Set(matching.filter(h => h.kind === "excerpt").map(h => h.entityID));
  const local = excerpts.filter(ex => (!study || ex.studySetID === study.id || scope === "library") && allowed(ex.documentID) && !seen.has(ex.id) &&
    (!query || [ex.text, ex.ocrText, ex.commentText, ...ex.tags].some(v => v?.toLocaleLowerCase().includes(query.toLocaleLowerCase()))));
  const terms = (definitions ?? []).filter(c => query && c.backContent.trim() && [c.frontTitle, c.frontPrompt, ...c.tags].some(v => v.toLocaleLowerCase().includes(query.toLocaleLowerCase())));
  const hitKinds:Record<string,string> = {documentPage:t("文档","Document"),ocrText:"OCR", excerpt:t("摘录","Excerpt"), mindMapNode:t("主题","Topic"), flashcard:t("卡片","Card"), comment:t("批注","Comment")};
  return <aside ref={drawer} className="study-research" data-browser-owner={study?.id ?? activeDocumentId ?? ""} data-browser-document={activeDocumentId ?? ""} data-research-request={appliedRequestId} aria-label={t("研究","Research")}>
    <header><strong>{t("研究","Research")}</strong><button onClick={onClose} aria-label={t("关闭研究","Close research")} title={t("关闭研究","Close research")}><ReaderGlyph kind="close" size={12}/></button></header>
    <form onSubmit={e => { e.preventDefault(); if (composition) return; if (tab === "browser") void launch(); else { storeTerm(); setRetry(v => v+1); } }}>
      <label><ReaderGlyph kind="search" size={13}/><textarea ref={input} className="study-research-query" rows={value.includes("\n") ? 3 : 1} value={value} placeholder={t("搜索词条…","Search a term…")} aria-label={t("搜索词条","Search term")}
        onKeyDown={e=>{if(e.key==="Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.nativeEvent.keyCode!==229){e.preventDefault(); e.currentTarget.form?.requestSubmit();}}}
        onChange={e => setValue(e.target.value)} onCompositionStart={() => setComposition(true)} onCompositionEnd={() => setComposition(false)} />{value && <button type="button" className="research-clear" aria-label={t("清除搜索词","Clear query")} onClick={()=>setValue("")}><ReaderGlyph kind="close" size={10}/></button>}</label>
      <button type="submit" disabled={!query} title={t("搜索","Search")} aria-label={t("搜索","Search")}><ReaderGlyph kind="search" size={15}/></button>
    </form>
    <nav aria-label={t("研究工具","Research tools")}>{([["links","关联内容","References"],["dictionary","词典","Dictionary"],["browser","浏览器","Browser"]] as const).map(([id,zh,en]) =>
      <button key={id} aria-pressed={tab===id} onClick={() => {setTab(id);setEngineDraft(null);setError("");}}>{t(zh,en)}</button>)}</nav>
    <div className={"study-research-results"+(tab==="browser" ? " research-web-tools":"")}>
      {tab === "links" && <>
        <select aria-label={t("查找范围","Search scope")} value={scope} onChange={e => setScope(e.target.value as typeof scope)}>
          {study && <option value="study">{t("当前学习集","Current study set")}</option>}<option value="doc" disabled={!currentDoc}>{t("当前文档","Current document")}</option><option value="library">{t("全部文档","All documents")}</option>
        </select>
        {query && !indexed && <p role="status">{t("正在查找…","Searching…")}</p>}
        {indexed?.error && <p role="alert">{indexed.error} <button onClick={() => setRetry(v => v+1)}>{t("重试","Retry")}</button></p>}
        {!query && currentDoc && <button className="research-hit" onClick={() => jump(currentDoc.id,currentDoc.currentPage)}><FileText size={14}/><span><strong>{currentDoc.title}</strong><small>{t("当前文档","Current document")}</small></span></button>}
        {(matching.length>0 || local.length>0) && <h3>{query?t("关联内容","Related sources"):study ? t("学习集摘录","Study excerpts") : t("文档摘录","Document excerpts")} · {matching.length+local.length}</h3>}
        {matching.map(hit => <button className="research-hit" key={hit.id} onClick={() => jump(hit.documentID!,hit.pageIndex ?? 0,
          hit.kind === "excerpt" && (!study || hit.studySetID === study.id) ? hit.entityID : undefined)}>
          <FileText size={14}/><span><small>{hitKinds[hit.kind] ?? hit.kind} · {docs.get(hit.documentID!)?.title} · p.{(hit.pageIndex ?? 0)+1}</small>
          <strong>{hit.title}</strong><span>{snippet(cleanSnippet(hit.snippet),query)}</span></span></button>)}
        {local.map(ex => <button className="research-hit" key={ex.id} onClick={() => jump(ex.documentID, ex.pageIndex, ex.id)}>
          <BookOpen size={14}/><span><small>{docs.get(ex.documentID)?.title} · p.{ex.pageIndex+1}</small>
          <span>{snippet(ex.text || ex.ocrText || ex.commentText || t("图像摘录","Image excerpt"),query)}</span></span></button>)}
        {!matching.length && !local.length && (!query || indexed && !indexed.error) && <p>{query?t("没有匹配的原文位置","No matching source locations"):t("输入关键词，或选中原文查询。","Enter a term or select text to look it up.")}</p>}
      </>}
      {tab === "dictionary" && <>
        <h3>{t("本机词典","Local dictionary")}</h3>
        {!query ? <p>{t("输入要查询的词条。","Enter a term.")}</p> : dictionary?.term !== query ? <p role="status">{t("正在查询词典…","Looking up…")}</p>
          : dictionary.error ? <p role="alert">{dictionary.error} <button onClick={()=>setRetry(v=>v+1)}>{t("重试","Retry")}</button></p>
          : dictionary.definition ? <article><strong>{query}</strong><p>{dictionary.definition}</p>
            {onAddDefinitionToCard && <button type="button" disabled={!canAddToCard} onClick={() => onAddDefinitionToCard(query, dictionary.definition!)}>{t("添加到当前卡片批注", "Add to current card notes")}</button>}
          </article>
          : <p title={dictionary.error}>{dictionary.available ? t("本机词典未收录此词","No definition found on this device") : t("此设备未提供本机词典","Local dictionary service unavailable")}</p>}
        {study && <><h3>{t("学习集中的释义","Definitions in study cards")}</h3>
        {definitionError ? <p role="alert">{definitionError} <button onClick={() => setRetry(v => v+1)}>{t("重试","Retry")}</button></p>
          : !definitions ? <p role="status">{t("正在读取卡片…","Loading cards…")}</p>
            : !query ? <p>{t("输入要查询的词条。","Enter a term.")}</p>
              : !terms.length && <p>{t("没有匹配的卡片释义。","No matching definitions in this study set.")}</p>}
        {(() => {
          const { nodeIds, excerptIds } = collectTopicIdentities(focusedTopic, focusedTopicId);
          return terms.map(card => {
            const isSelfCard = Boolean(
              (card.sourceNodeID && nodeIds.has(card.sourceNodeID)) ||
              (card.sourceExcerptID && (
                excerptIds.has(card.sourceExcerptID) ||
                excerpts.some(ex => ex.id === card.sourceExcerptID && ex.linkedNodeID != null && nodeIds.has(ex.linkedNodeID))
              ))
            );
            return <article key={card.id}><strong>{card.frontTitle || card.frontPrompt}</strong><p>{card.backContent}</p>
              <div className="research-card-actions">
                {card.documentID && docs.has(card.documentID) && <button onClick={() => jump(card.documentID!,card.pageIndex ?? 0,card.sourceExcerptID ?? undefined)}>{t("查看原文","Open source")}</button>}
                {onAddDefinitionToCard && <button type="button" disabled={!canAddToCard || isSelfCard} title={isSelfCard ? t("已是当前卡片自身内容", "Already part of the current card") : undefined} onClick={() => onAddDefinitionToCard(card.frontTitle || query, card.backContent, card.id)}>{isSelfCard ? t("当前卡片", "Current card") : t("添加到当前卡片批注", "Add to current card notes")}</button>}
              </div></article>;
          });
        })()}</>}
        <button disabled={!query} onClick={() => launch(true)}><ExternalLink size={14}/>{t("在浏览器查词","Look up in browser")}</button>
      </>}
      {tab === "browser" && <>
        <h3><Globe size={14}/>{t("研究浏览器","Research browser")}</h3>
        <div className="research-engines">{providers.map(engine => <button key={engine[0]} aria-pressed={provider[0]===engine[0]} onClick={() => {
          const choice=++engineChoice.current;
          setEngineDraft(null); void setSetting("research.browser.provider",engine[0]).then(()=>{
            if(query && choice===engineChoice.current && drawer.current?.querySelector(".research-web-tools") && input.current?.value.trim()===query) launch(false,engine);
          }).catch(err => setError(String(err)));
        }}>{provider[0]===engine[0] && <Check size={11}/>} {t(engine[1],engine[2])}</button>)}</div>
        <p>{query ? webURL()?.hostname ?? t("网址无效","Invalid address") : t("输入关键词或网址，选择研究工具后搜索。","Enter a term or URL and choose a research tool.")}</p>
        <div className="research-web-actions">
          <button disabled={!query} onClick={() => launch()}><Globe size={14}/>{t("打开网页","Open page")}</button>
          <button onClick={() => {setError("");setEngineDraft(settings["research.browser.template."+provider[0]] ?? provider[3]);}}>{t("搜索引擎设置","Search settings")}</button>
        </div>
        {engineDraft!==null && <div className="research-template" role="dialog" aria-label={t("搜索引擎","Search engine")}>
          <label>{t("搜索网址（%s 代表关键词）","Search URL (%s represents the term)")}
            <input value={engineDraft} disabled={savingEngine} onChange={e=>setEngineDraft(e.target.value)}/></label>
          <div><button disabled={savingEngine} onClick={()=>setEngineDraft(provider[3])}>{t("恢复默认","Use default")}</button>
            <button disabled={savingEngine} onClick={()=>setEngineDraft(null)}>{t("取消","Cancel")}</button>
            <button disabled={savingEngine} onClick={()=>void saveTemplate()}>{t("保存","Save")}</button></div>
        </div>}
      </>}
      {error && <p role="alert">{error}</p>}
    </div>
    <ResearchWebHost studyID={study?.id ?? null} controller={webController} address={address} visible={tab==="browser" && engineDraft===null}/>
    <footer><button disabled={cursor<=0} onClick={() => navigate(-1)} title={t("上一条查询","Previous query")} aria-label={t("上一条查询","Previous query")}><ArrowLeft size={15}/></button>
      <button disabled={cursor<0 || cursor>=history.length-1} onClick={() => navigate(1)} title={t("下一条查询","Next query")} aria-label={t("下一条查询","Next query")}><ArrowRight size={15}/></button>
      <button className="research-lock" aria-pressed={locked} onClick={() => { void setSetting("research.browser.locked", String(!locked)).catch(err => setError(String(err))); }}>
        {locked?<Lock size={13}/>:<Unlock size={13}/>} {locked?t("已锁定","Locked"):t("跟随选择","Follow selection")}</button>
    </footer>
  </aside>;
}
