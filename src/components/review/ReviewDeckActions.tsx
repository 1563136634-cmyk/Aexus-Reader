import { useEffect, useMemo, useState, type FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { api } from "../../api/tauri";
import { useAexusStore } from "../../store/useAexusStore";
import type { Flashcard } from "../../types/aexus";
import { entries } from "../mindmap/workbookEditing";
import { UNTITLED_DECK_SENTINEL, deckDisplayLabel, deckNameFromFilter, questionModes as modeNames } from "./ReviewQueueState";
import { splitClozes, useResource, type Translate } from "./ReviewContent";
import { CardColors, ClozeKeyword } from "./ReviewPanels";

export type DeckAction = "generate" | "newCard" | "rename";
export interface ReviewChange {studyID:string;deck:string;count:number;cardID?:string}
interface Props {
  action:DeckAction; initial:string|null; initialDeck:string; cards:Flashcard[]; pending:boolean; t:Translate;
  onCancel?: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  run:(operation:()=>Promise<ReviewChange>)=>Promise<void>;
}

export function ReviewDeckActions({action,initial,initialDeck,cards,pending,t,run,onCancel,onDirtyChange}:Props) {
  const librarySets=useAexusStore(s=>s.studySets);
  const sets=useMemo(()=>librarySets.filter(s=>!s.isTrashed),[librarySets]);
  const [scope,setScope]=useState(initial??sets[0]?.id??"");
  const queriedCards=useResource(useMemo(()=>action==="rename"&&scope&&scope!==initial?()=>api.listFlashcards(scope,false):null,[action,initial,scope]));
  const available=useMemo(()=>{
    if(action!=="rename") return [];
    const scoped=scope===initial?cards.filter(c=>c.studySetID===scope):queriedCards?.data??[];
    return [...new Set(scoped.map(c=>c.deckName))].sort((a,b)=>a.localeCompare(b));
  },[action,scope,initial,cards,queriedCards]);
  const isUntitledTarget = initialDeck === UNTITLED_DECK_SENTINEL;
  const normalizedInitialDeck = deckNameFromFilter(initialDeck);
  const [oldDeck,setOldDeck]=useState<string|null>(null);
  const selectedDeck=(oldDeck!==null&&available.includes(oldDeck))?oldDeck:(available.includes(normalizedInitialDeck)?normalizedInitialDeck:available[0]??"");
  const [deck,setDeck]=useState(()=>action==="rename"?"":isUntitledTarget?"":normalizedInitialDeck||sets.find(s=>s.id===scope)?.title||"");
  const [mode,setMode]=useState<Flashcard["questionMode"]>(action==="generate"?"titleToContent":"cloze");
  const [branch,setBranch]=useState(""),[marked,setMarked]=useState(false),[split,setSplit]=useState(false);
  const [title,setTitle]=useState(""),[prompt,setPrompt]=useState(""),[back,setBack]=useState("");
  const [markup,setMarkup]=useState(""),[color,setColor]=useState(7);
  const workbook=useResource(useMemo(()=>action==="generate"&&scope?()=>api.getStudyWorkbook(scope):null,[scope,action]));
  const branches=useMemo(()=>workbook?.data?.workbook.sheets.flatMap(sheet=>
    entries(sheet).map(row=>row.topic).filter(topic=>topic.title.trim()))??[],[workbook]);
  function chooseScope(id:string) {
    setScope(id);setBranch("");
    setOldDeck(null);
    setDeck(action==="rename"?"":(id===initial&&isUntitledTarget)?"":sets.find(s=>s.id===id)?.title??"");
  }
  const isGenerate=action==="generate",isNew=action==="newCard";
  const isDirty = isNew ? Boolean(title.trim() || prompt.trim() || back.trim() || markup.trim())
    : action==="rename" ? Boolean(deck.trim() && deck.trim() !== selectedDeck)
    : false;
  useEffect(() => {
    onDirtyChange?.(isDirty);
    return () => { onDirtyChange?.(false); };
  }, [isDirty, onDirtyChange]);
  const createsDefault=isNew&&!sets.length;
  const allowUntitledGenerate = isGenerate && isUntitledTarget && scope === initial;
  const valid=(scope||createsDefault) && (isNew?Boolean(title.trim()||back.trim()||(mode==="cloze"?markup.trim():prompt.trim())):
    isGenerate?Boolean((deck.trim() || allowUntitledGenerate) && workbook?.data):Boolean(available.includes(selectedDeck)&&deck.trim()&&selectedDeck!==deck.trim()));
  async function submit(event:FormEvent) {
    event.preventDefault();if(!valid||pending)return;
    const chosen=deck.trim()||(isNew?t("默认卡片组","Default deck"):"");
    await run(async()=>{
      if(action==="rename") {
        const count=await invoke<number>("rename_review_deck",{studySetId:scope,oldName:selectedDeck,newName:chosen});
        return {studyID:scope,deck:chosen,count};
      }
      if(isGenerate) {
        const count=await invoke<number>("generate_review_deck",{studySetId:scope,deckName:chosen,branchNodeId:branch||null,preferredMode:mode,onlyMarked:marked,splitCloze:split});
        return {studyID:scope,deck:chosen,count};
      }
      const parts=mode==="cloze"?splitClozes(markup):[],cloze=parts.some(p=>p.group!==undefined);
      const plain=parts.map(p=>p.text).join(""),resolvedTitle=title.trim()||Array.from(plain||prompt.trim()||back.trim()).slice(0,32).join("");
      const front=cloze?parts.map(p=>p.group===undefined?p.text:"["+(p.hint||"…")+"]").join(""):prompt.trim()||plain||resolvedTitle;
      const card=await invoke<Flashcard>("create_manual_review_card",{studySetId:scope||null,deckName:chosen,questionMode:mode,
        frontTitle:resolvedTitle,frontPrompt:front,backContent:back.trim()?back:plain,clozeMarkup:cloze?markup:"",colorIndex:color});
      if(!scope) await useAexusStore.getState().refreshLibrary().catch(e=>useAexusStore.getState().showToast(String(e)));
      return {studyID:card.studySetID,deck:card.deckName,count:1,cardID:card.id};
    });
  }
  const scopeSelect = <label>{t("来源学习集","Study set")}<select aria-label={t("来源学习集","Study set")} value={scope} onChange={e=>chooseScope(e.target.value)}>
    {!sets.length && <option value="">{t("默认学习集","Default study set")}</option>}
    {sets.map(s=><option key={s.id} value={s.id}>{s.title}</option>)}</select></label>;
  const sourceError = workbook?.error || queriedCards?.error;
  return <form className="rv-form-fields" onSubmit={submit} data-review-deck-action={action}>
    <fieldset disabled={pending}>
      {isGenerate ? scopeSelect : (sets.length>1 || (action==="rename" && available.length>1)) &&
        <details className="rv-ownership"><summary tabIndex={0} title={t("选择来源学习集及卡片组","Choose study set and deck")}>{action==="rename"
          ? (available.length > 0 ? deckDisplayLabel(selectedDeck,t) : (scope!==initial && !queriedCards ? t("正在读取卡片组…","Loading decks…") : t("暂无可重命名的卡片组","No decks in this study set")))
          : sets.find(s=>s.id===scope)?.title} ▾</summary>
          <div>{scopeSelect}{action==="rename" && (available.length > 0 ? <label>{t("复习卡片组","Review deck")}<select value={selectedDeck} onChange={e=>{setOldDeck(e.target.value);setDeck("");}}>
            {available.map(name=><option key={name} value={name}>{deckDisplayLabel(name,t)}</option>)}</select></label>
            : <p>{scope!==initial && !queriedCards ? t("正在读取卡片组…","Loading decks…") : t("此学习集暂无可重命名的复习卡片组。","This study set has no review decks to rename.")}</p>)}</div></details>}
      <label>{isGenerate && t("目标复习卡片组名称","Destination deck")}
        <input aria-label={action==="rename"?t("新名称","New name"):t("目标复习卡片组名称","Destination deck")}
          placeholder={action==="rename"?t("请输入新的复习卡片组名称","Enter the new deck name"):allowUntitledGenerate?t("留空则添加到未命名卡片组","Leave blank for Untitled deck"):t("所属复习卡片组名称","Deck name")}
          value={deck} autoComplete="off" onChange={e=>setDeck(e.target.value)}/></label>
      {isGenerate && <><label>{t("限定脑图分支（可选）","Limit to branch (optional)")}<select value={branch} onChange={e=>setBranch(e.target.value)}>
        <option value="">{t("整套学习集全部节点与摘录","All study nodes and excerpts")}</option>
        {branches.map(n=><option value={n.id} key={n.id}>{n.title}</option>)}</select></label>
        <label>{t("普通卡片制卡模板","Card template")}<select value={mode} onChange={e=>setMode(e.target.value as Flashcard["questionMode"])}>
          {(Object.keys(modeNames) as Flashcard["questionMode"][]).map(m=><option key={m} value={m}>{t(modeNames[m][0],modeNames[m][1])}</option>)}</select></label>
        <div className="rv-checks"><label><input type="checkbox" checked={marked} onChange={e=>setMarked(e.target.checked)}/>{t("只导入含挖空或重点标记的卡片","Only clozes or marked sources")}</label>
          <label><input type="checkbox" checked={split} onChange={e=>setSplit(e.target.checked)}/>{t("多组挖空自动拆分为独立子卡片","Split cloze groups into separate cards")}</label></div></>}
      {isNew && <><div className="rv-modes" role="group" aria-label={t("制卡模板","Question type")}>
        {([["cloze",t("挖空填空","Cloze")],["frontBack",t("正反闪卡","Front/back")],["titleToContent",t("标题问答","Title Q&A")]] as const).map(([m,label])=>
          <button type="button" key={m} aria-pressed={m===mode} onClick={()=>setMode(m)}>{label}</button>)}</div>
        <input aria-label={t("卡片正面标题","Front title")} placeholder={t("卡片正面（问题或概念标题）","Front title (question or concept)")} value={title} onChange={e=>setTitle(e.target.value)}/>
        {mode==="cloze" ? <><ClozeKeyword source={markup||back} apply={setMarkup} t={t}/>
          <textarea className="rv-cloze-text" aria-label={t("挖空正文","Cloze text")} placeholder={t("挖空语法：{{c1::答案::提示}}","Cloze syntax: {{c1::answer::hint}}")} value={markup} onChange={e=>setMarkup(e.target.value)}/></> :
          <textarea className="rv-front-text" aria-label={t("正面问题","Front question")} placeholder={t("正面提问正文（可选，留空使用标题）","Question (optional if the title is filled)")} value={prompt} onChange={e=>setPrompt(e.target.value)}/>}
        <textarea className="rv-back-text" aria-label={t("背面答案","Back answer")} placeholder={t("输入背面完整答案、公式推导或批注…","Enter the full answer, derivation or notes…")} value={back} onChange={e=>setBack(e.target.value)}/>
        <CardColors value={color} change={setColor} t={t}/></>}
      {sourceError && <p role="alert">{sourceError}</p>}
      <footer className="rv-form-footer">{onCancel && <button type="button" onClick={onCancel}>{t("取消","Cancel")}</button>}
        <button className="rv-primary" disabled={!valid||pending}>{action==="rename"?t("确定","Rename"):isNew?t("创建卡片","Create card"):t("添加到复习卡片组","Add to review deck")}</button></footer>
    </fieldset>
  </form>;
}
