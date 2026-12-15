import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import { ArrowDownLeft, ArrowUpRight, ArrowLeftRight, BookOpen, CircleEllipsis, CopyPlus, Image as ImageIcon, Link2, MessageSquareText, PenTool, Plus, Sigma, Tag, X } from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import { api } from "../../api/tauri";
import { canUseNativeContextMenu, showNativeContextMenu, type NativeMenuSpec } from "../../api/nativeContextMenu";
import { HIGHLIGHT_PALETTE, type CommentBlock, type Flashcard, type Topic } from "../../types/aexus";
import { lightBands, darkBands } from "../../types/cardBands";
import { isDarkTheme } from "../../types/themePresets";
import { useText } from "../../store/i18n";
import { leaveNotebookFor } from "../../store/useNotebookSession";
import { useAexusStore } from "../../store/useAexusStore";
import { finishPresentation } from "../../store/presentationAck";
import { dispatchLiveCommand } from "../../store/liveCommands";
import { studySession } from "../mindmap/WorkbookSession";
import { entries } from "../mindmap/workbookEditing";
import { ownedSheets } from "../mindmap/MapChildSheet";
import { drawingPng, StudyCardDrawing } from "./StudyCardDrawing";
import { CardImage,CardExcerpt,cardBodyMarkup,useCardSources } from "./StudyCardSources";
import { RichText,splitClozes } from "../review/ReviewContent";
import { bodyOf,colorOf,commentsOf,draftKey,editText,keepRichDraft,locateCard,makeBlock,nodeKey,rawDetail,richDraft,sourceOf,writeDetails,type RichDraft } from "./StudyCardModel";
import { appendImage,changeCardLink,changeComment,hierarchy,persistRichCard,pngForCard,snippets,storeCardImage } from "./StudyCardActions";
import { StudyCardPopover,focusCardAnchor,type CardAnchor,type CardPanel } from "./StudyCardPopover";
import { useStudyCardFrame } from "./StudyCardFrame";
import { StudyCardGlyph, type StudyCardGlyphKind } from "./StudyCardGlyph";
import { StudyCardTitle } from "./StudyCardTitle";
import { StudyCardProse } from "./StudyCardProse";
import { StudyCardComment } from "./StudyCardComment";
import { useStudyCardTitleDraft, type BeginCardTitleEdit } from "./useStudyCardTitleDraft";
import "./StudyCardRich.css";

interface Props {
  study:string; node:string; orphaned:string[]; requestId?:string|null; flush:()=>Promise<boolean>; close:()=>void;
  colorRevision?:number;
  beginCardTitleEdit?:BeginCardTitleEdit;
  goTo:(doc:string,page:number,excerpt?:string)=>void; select:(node:string)=>void;
}

export function StudyCardRich({study,node,requestId,flush,close,goTo,select,orphaned,colorRevision,beginCardTitleEdit}:Props){
  const t=useText(),session=studySession(study),state=useSyncExternalStore(session.subscribe,session.snapshot);
  const db=useAexusStore(s=>s.dbPath),documents=useAexusStore(s=>s.documents),recall=useAexusStore(s=>s.settings["excerpt.recall-mask"]==="true");
  const key=draftKey(db,study,node),d=richDraft(key);
  const row=useMemo(()=>state.book?locateCard(state.book,node):undefined,[state.book,node]),topic=row?.topic;
  const peers=useMemo(()=>new Map(row?entries(row.sheet).filter(r=>r.topic.id!==node).map(r=>[r.topic.id,r.topic] as const):[]),[row,node]);
  const dark=useAexusStore(s=>isDarkTheme(s.theme));
  const [,redraw]=useState(0),[error,setError]=useState(""),[busy,setBusy]=useState(false),[anchor,setAnchor]=useState<CardAnchor|null>(null);
  const [linked,setLinked]=useState<Flashcard[]|null>(null),[bodyEditing,setBodyEditing]=useState(false),[tags,setTags]=useState(false);
  const [editingComments,setEditingComments]=useState<ReadonlySet<string>>(()=>new Set());
  const [cloze,setCloze]=useState(false),[links,setLinks]=useState(false),[linkQuery,setLinkQuery]=useState(""),[focus,setFocus]=useState(false);
  const [linkLabel,setLinkLabel]=useState(t("关联","Related")),[linkStyle,setLinkStyle]=useState<"arrow"|"both"|"dash">("arrow");
  const [composerFocused,setComposerFocused]=useState(false),[deleteTag,setDeleteTag]=useState<string|null>(null);
  const [linkRead,setLinkRead]=useState(0),lock=useRef(false),host=useRef<HTMLElement>(null),file=useRef<HTMLInputElement>(null);
  const composer=useRef<HTMLTextAreaElement>(null),bodyInput=useRef<HTMLTextAreaElement>(null),ack=useRef<string|null>(null);
  const {handle,frame,scrim}=useStudyCardFrame(host);
  const titleEdit=useStudyCardTitleDraft({source:row&&topic?{studySetID:study,sheetID:row.sheet.id,topicID:topic.id,expectedTitle:topic.title}:null,
    draftKey:key,db,host,begin:beginCardTitleEdit});
  const blocks=useMemo(()=>topic?commentsOf(topic):[],[topic]),source=topic?sourceOf(topic):null;
  const sw=HIGHLIGHT_PALETTE[topic?colorOf(topic):0],doc=documents.find(x=>x.id===source?.documentID&&!x.isTrashed);
  const evidence=useCardSources(study,topic,state.revision),primaryImage=topic?rawDetail(topic).imagePath:null;
  const imagePath=typeof primaryImage==="string"&&primaryImage?primaryImage:evidence.primary?.imagePath;
  const title=d.title?.text??topic?.title??"",body=d.body?.text??(topic?cardBodyMarkup(bodyOf(topic),evidence.primary):"");
  const held=!!(d.body||d.tags||Object.keys(d.blocks).length||titleEdit.error||d.title&&(!beginCardTitleEdit||!titleEdit.pending));
  const shownError=titleEdit.error||error;
  const selected=blocks.find(b=>b.id===anchor?.block),index=selected?blocks.indexOf(selected):-1;
  const hasChildMap=useMemo(()=>!!(state.book&&topic&&ownedSheets(state.book,topic).length),[topic,state.book]);
  const mapVisible=()=>!!host.current?.closest(".study-shell")?.querySelector<HTMLElement>(".mm-workspace")?.getBoundingClientRect().width;

  useEffect(()=>{
    if(!topic)return;
    let live=true;setLinked(null);
    const ids=new Set([topic.id,nodeKey(topic)]);
    api.listFlashcards(study).then(all=>{if(live)setLinked(all.filter(c=>c.studySetID===study && !!c.sourceNodeID && ids.has(c.sourceNodeID)));})
      .catch(e=>{if(live)setError(String(e));});
    return()=>{live=false;};
  },[study,node,topic?.id,linkRead,colorRevision]);
  useLayoutEffect(()=>{
    if(!requestId||ack.current===requestId||!topic||host.current?.dataset.nodeId!==topic.id)return;
    ack.current=requestId;finishPresentation({id:requestId},true);
  },[requestId,topic]);

  function change(next:RichDraft){keepRichDraft(key,next);redraw(n=>n+1);}
  function field(f:"body"|"tags",base:string,text:string){const old=richDraft(key);change({...old,[f]:editText(old[f],base,text)});}
  function blockText(id:string,base:string,text:string){const old=richDraft(key),edits={...old.blocks},next=editText(edits[id],base,text);if(next)edits[id]=next;else delete edits[id];change({...old,blocks:edits});}
  const operation=useRef<(()=>boolean)|null>(null);
  const fileOwner=useRef<(()=>boolean)|null>(null);
  function captureEditor() {
    const ownsSession=session.captureOwner(),element=host.current,route=useAexusStore.getState().route;
    const draft=richDraft(key);
    return ()=>{
      const app=useAexusStore.getState(),current=richDraft(key);
      const sameBlocks=current.blocks===draft.blocks||!Object.keys(current.blocks).length&&!Object.keys(draft.blocks).length;
      return !!element?.isConnected&&host.current===element&&element.dataset.studyId===study&&
        current.body===draft.body&&current.tags===draft.tags&&current.composer===draft.composer&&current.kind===draft.kind&&sameBlocks&&
        element.dataset.nodeId===topic?.id&&app.dbPath===db&&app.route===route&&ownsSession();
    };
  }
  async function run(work:()=>Promise<void>,owns=captureEditor()){
    if(lock.current)return false;lock.current=true;operation.current=owns;setBusy(true);setError("");
    try{await work();return true;}catch(e){if(host.current)setError(String(e));return false;}finally{operation.current=null;lock.current=false;if(host.current){setBusy(false);redraw(n=>n+1);}}
  }
  const persist=async(fn?:Parameters<typeof persistRichCard>[4],submit=false)=>{
    const owns=operation.current;
    if(!owns||!owns())throw new Error(t("原卡片已关闭，草稿已保留","The card editor changed. Your draft was retained."));
    if(beginCardTitleEdit&&(!await titleEdit.finish()||richDraft(key).title))throw new Error(t("请先核对未完成的标题修改；其它草稿已保留。","Review the unfinished title edit first; other drafts are retained."));
    return persistRichCard(study,node,key,flush,fn,submit,owns);
  };
  function show(panel:CardPanel,button:HTMLElement,block?:string,point?:{x:number;y:number}){setAnchor(prev=>!point&&prev?.panel===panel&&prev.block===block&&prev.button===button?null:{panel,button,block,point});}
  function editComment(id:string,editing=true){setEditingComments(current=>{const next=new Set(current);if(editing)next.add(id);else next.delete(id);return next;});}
  async function finishComment(id:string){await persist();editComment(id,false);}
  const panelLabels:Record<CardPanel,string>={
    "review-actions":t("卡片与复习操作","Card and review actions"),color:t("卡片颜色","Card color"),
    "comment-actions":t("批注操作","Comment actions"),image:t("图片","Image"),formula:t("公式","Formula"),
    hierarchy:t("卡片层级","Card hierarchy"),more:t("更多操作","More actions")};
  function trigger(panel:CardPanel,icon:ReactNode,block?:string){return <button type="button" data-card-trigger={panel} data-comment-id={block}
    aria-label={panelLabels[panel]} title={panelLabels[panel]} aria-expanded={anchor?.panel===panel&&anchor.block===block} disabled={busy}
    onClick={e=>show(panel,e.currentTarget,block)}>{icon}</button>;}
  function item(label:string,action:()=>unknown,disabled=false,danger=false,icon?:StudyCardGlyphKind){return <button key={label} type="button" disabled={disabled||busy} data-danger={danger||undefined}
    onClick={()=>{
      const opener=anchor?.button;
      if(opener)focusCardAnchor(opener);
      setAnchor(null);
      void run(async()=>{await action();}).then(()=>requestAnimationFrame(()=>{
        if(opener&&document.activeElement===document.body)focusCardAnchor(opener);
      }));
    }}>{icon&&<StudyCardGlyph kind={icon} size={12}/>}<span>{label}</span></button>;}
  async function mapAction(command:string,id=node,args:Record<string,string>={}){return dispatchLiveCommand({id:crypto.randomUUID(),command:"mind."+command,nodeID:id,studySetID:study,args});}
  async function reveal(id:string){if(mapVisible())await mapAction("select",id);select(id);}
  async function addHierarchy(action:"child"|"sibling"|"child-map"){const result=await persist((b,r)=>hierarchy(b,r,study,action));if(result.select)await reveal(result.select);}
  async function membership(action:"sync"|"remove"){
    await persist(undefined,true);
    const s=session.snapshot();if(!s.book||s.dirty||s.conflict||s.saving)throw new Error("Workbook changed");
    const cards=await invoke<Flashcard[]>("set_node_review_membership",{studySetId:study,nodeId:node,expectedRevision:s.revision,action});
    if(operation.current?.())setLinked(cards);
  }
  async function comment(action:"up"|"down"|"split"|"merge"|"remove",block:CommentBlock|undefined=selected){
    if(!block)return;
    const observed={...block,content:richDraft(key).blocks[block.id]?.text??block.content};
    await persist((b,r)=>changeComment(b,r,study,block.id,action,observed));
    if(action==="remove"||action==="split"||action==="merge")editComment(block.id,false);
  }
  async function image(blob:Blob){const data=await pngForCard(blob);await persist(async(_b,r,revision)=>{await appendImage(r,study,revision,data);});}
  async function paste(){
    if(!navigator.clipboard?.read)throw new Error(t("系统未提供图片剪贴板读取，可选择本地图片。","Image clipboard access is unavailable. Choose a local image."));
    for(const part of await navigator.clipboard.read()){
      const type=part.types.find(x=>x==="image/png")??part.types.find(x=>x.startsWith("image/"));
      if(type){await image(await part.getType(type));return;}
    }
    throw new Error(t("剪贴板中没有图片","The clipboard has no image"));
  }
  function focusComposer(){requestAnimationFrame(()=>composer.current?.focus());}
  function addMarkup(text:string){const draft=richDraft(key);change({...draft,composer:draft.composer+text});focusComposer();}
  async function submitComment(){await persist(undefined,true);focusComposer();}
  useLayoutEffect(()=>{
    const input=composer.current;
    if(!input)return;
    input.style.height="auto";
    input.style.height=Math.min(input.scrollHeight,76)+"px";
  },[d.composer,topic?.id]);
  function insertCloze(){
    const input=bodyInput.current;if(!input||!topic)return;
    const start=input.selectionStart,end=input.selectionEnd;if(start===end){setError(t("请先在正文中选中文字","Select text in the body first"));return;}
    const occupied=new Set([...splitClozes(title),...splitClozes(body)].map(p=>p.group));let group=1;
    while(occupied.has(group)&&group<1000)group++;
    if(group>999||!body.slice(start,end).trim()||/[{}]/.test(body.slice(start,end))){setError(t("请选择有效且未标记的关键词句","Select an unmarked, nonempty phrase"));return;}
    field("body",bodyOf(topic),body.slice(0,start)+"{{c"+group+"::"+body.slice(start,end)+"}}"+body.slice(end));
  }
  if(!row||!topic)return <aside className="study-side study-cards"><p role="alert">{t("此节点已移除","This topic was removed")}</p><button onClick={close}>{t("关闭","Close")}</button></aside>;
  const isRoot=topic.id===row.sheet.root.id;
  const rel=row.sheet.relationships.filter(x=>x.source===node||x.target===node);
  const labels=(d.tags?.text??topic.labels.join(", ")).split(/[,，]/).map(v=>v.trim()).filter(Boolean);
  const candidates:Topic[]=[];
  if(links){
    const query=linkQuery.trim().toLocaleLowerCase();
    for(const peer of peers.values()){
      if(!query || peer.title.toLocaleLowerCase().includes(query) || bodyOf(peer).toLocaleLowerCase().includes(query))candidates.push(peer);
      if(candidates.length===6)break;
    }
  }
  const nextCloze=()=>1+splitClozes(title+"\n"+body+"\n"+d.composer).reduce((max,p)=>Math.max(max,p.group??0),0);
  const childMapLabel=hasChildMap?t("进入独立子脑图","Enter child map"):t("转化为独立子脑图","Create independent child map");
  const moveWidth=typeof frame.width==="number"?Math.max(48,frame.width-224):48;
  const paperStyle:CSSProperties & Record<`--note-${string}`,string>={
    ...frame,"--note-color":sw.cardHeader,"--note-tint":dark?sw.base:lightBands[sw.index],
    "--note-cloze-fill":`color-mix(in srgb,${dark?darkBands[sw.index]:lightBands[sw.index]} ${dark?85:88}%,transparent)`,
    "--note-cloze-ink":dark?sw.base:sw.cardHeader,
    "--note-mask-fill":`color-mix(in srgb,${dark?sw.cardHeader:sw.base} ${dark?24:32}%,transparent)`,
    "--note-mask-border":`color-mix(in srgb,${dark?sw.base:sw.cardHeader} ${dark?62:72}%,transparent)`,
    "--note-mask-ink":dark?sw.base:"color-mix(in srgb,var(--primary-text) 88%,transparent)",
  };
  return <><div className="study-card-scrim" data-dark={dark} aria-hidden="true" style={scrim}/><aside ref={host} className="study-rich-card" data-dark={dark} data-node-id={topic.id} data-study-id={study} aria-label={t("卡片编辑器","Card editor")}
    style={paperStyle} aria-busy={busy} data-card-title-pending={titleEdit.pending||undefined}
    onCompositionStartCapture={e=>{e.currentTarget.dataset.cardComposing="true";}}
    onCompositionEndCapture={e=>{delete e.currentTarget.dataset.cardComposing;}}>
    <header className="study-card-bar">
      {trigger("review-actions",<><b>{linked?.length?t("复习卡片","Review card"):t("笔记卡片","Note card")}</b><StudyCardGlyph kind="chevronDown" size={8} lineWidth={1.5}/></>)}
      <button type="button" className="study-card-move" style={{width:Math.min(144,moveWidth)}} aria-label={t("移动卡片编辑器","Move card editor")} title={t("拖动以移动卡片编辑器","Drag to move the card editor")} {...handle("move")}><i style={{width:Math.min(104,moveWidth)}}/></button><span className="study-card-spacer"/>{trigger("color",<i className="study-card-dot"/>)}
      <button type="button" className="study-card-close" aria-label={t("收起卡片编辑器","Close card editor")} title={t("收起卡片编辑器","Close card editor")} disabled={busy} onClick={()=>void run(async()=>{await persist(undefined,true);close();})}><span><StudyCardGlyph kind="chevronDown" size={8.5} lineWidth={1.5}/></span></button>
    </header>
    {shownError&&<div role="alert" className="study-card-error">{shownError}{error&&!titleEdit.error&&<button onClick={()=>{setError("");setLinkRead(n=>n+1);}}>{t("重新读取","Reload")}</button>}</div>}
    <div className="study-card-paper">
      <section className="study-card-heading">
        <StudyCardTitle value={title} label={t("卡片标题","Card title")} disabled={busy} placeholder={t("添加卡片标题…","Add a card title…")}
          onChange={titleEdit.change} onFocus={titleEdit.focus} onBlur={()=>void titleEdit.finish()}
          onCommit={()=>void run(async()=>{await persist();})}/>
        {!title.trim()&&body.trim()&&<button type="button" className="study-card-promote-title" disabled={busy} onClick={()=>titleEdit.change(Array.from(body.trim().split(/[。！？.!?\n]/,1)[0]).slice(0,80).join(""))}><StudyCardGlyph kind="setTitle" size={11.5} lineWidth={1.45}/>{t("设为标题","Use as title")}</button>}
      </section>
      <section className="study-card-body" onContextMenu={e => {
        if (!canUseNativeContextMenu() || bodyEditing || cloze) return;
        e.preventDefault();
        void showNativeContextMenu([
          { kind: "item", id: "edit", label: t("编辑摘录正文", "Edit Excerpt Body") },
          { kind: "item", id: "cloze", label: t("划词填空", "Select Cloze Text"), enabled: !!body.trim() },
          { kind: "item", id: "copy", label: t("复制摘录正文", "Copy Excerpt Text"), enabled: !!body.trim() },
          ...(doc && source ? [{ kind: "separator" as const }, { kind: "item" as const, id: "source", label: t("返回原文 · 第 " + (source.page + 1) + " 页", "Open Source · p. " + (source.page + 1)) }] : []),
          { kind: "separator" },
          { kind: "item", id: "delete", label: t("删除此卡片", "Delete Card"), enabled: !isRoot && mapVisible() },
        ], null).then(res => {
          if (!res.handled || !res.selectedId) return;
          if (res.selectedId === "edit") setBodyEditing(true);
          else if (res.selectedId === "cloze") { setCloze(true); setBodyEditing(true); }
          else if (res.selectedId === "copy") void navigator.clipboard.writeText(body);
          else if (res.selectedId === "source" && doc && source) goTo(doc.id, source.page, source.excerptID);
          else if (res.selectedId === "delete") void run(async () => { await persist(undefined, true); await mapAction("select"); await mapAction("delete", node, { topics: JSON.stringify([node]) }); close(); });
        });
      }}>
        {evidence.error&&<p role="alert">{evidence.error}</p>}
        {(bodyEditing||cloze)&&<header className="study-card-body-head"><small>{cloze?t("划词填空","Cloze selection"):t("摘录正文","Excerpt body")}</small><span className="study-card-spacer"/>
          <button type="button" disabled={busy} onClick={()=>void run(async()=>{await persist();setBodyEditing(false);setCloze(false);})}>{t("完成","Done")}</button></header>}
        {imagePath&&<CardImage path={imagePath} onJump={doc&&source?()=>goTo(doc.id,source.page,source.excerptID):undefined}/>}
        {bodyEditing||cloze?<><textarea ref={bodyInput} aria-label={t("摘录正文","Card body")} value={body} disabled={busy} onChange={e=>field("body",bodyOf(topic),e.target.value)} autoFocus/>
          {cloze&&<button type="button" disabled={busy} onMouseDown={e=>e.preventDefault()} onClick={insertCloze}>{t("将所选文字设为填空","Make selection a cloze")}</button>}
        </>:(!imagePath||!!body)&&<StudyCardProse label={t("编辑正文","Edit body")} disabled={busy} empty={!body} edit={()=>setBodyEditing(true)} recall={recall}>{body?<CardExcerpt text={body} recall={recall}/>:t("点击输入摘录正文、Markdown 或 $公式$…","Click to enter excerpt text, Markdown or $math$…")}</StudyCardProse>}
      </section>
      {evidence.merged.map(ex=><article className="study-card-merged" key={ex.id} data-source-excerpt-id={ex.id}>
        <button className="study-card-source" onClick={()=>goTo(ex.documentID,ex.pageIndex,ex.id)}><BookOpen size={12}/>{documents.find(x=>x.id===ex.documentID)?.title??t("摘录来源","Excerpt source")} · p.{ex.pageIndex+1}</button>
        {ex.imagePath&&<CardImage path={ex.imagePath} onJump={()=>goTo(ex.documentID,ex.pageIndex,ex.id)}/>}
        <div className="study-card-prose"><CardExcerpt text={cardBodyMarkup(ex.ocrText||ex.text,ex)} recall={recall}/></div></article>)}
      <section className="study-card-comments" aria-label={t("批注","Comments")}>
        {blocks.map(b=><StudyCardComment key={b.id} block={b} text={d.blocks[b.id]?.text??b.content} editing={editingComments.has(b.id)}
          busy={busy} recall={recall} menuOpen={anchor?.panel==="comment-actions"&&anchor.block===b.id&&!anchor.point}
          edit={()=>editComment(b.id)} done={()=>void run(()=>finishComment(b.id))} remove={()=>void run(()=>comment("remove",b))}
          change={text=>blockText(b.id,b.content,text)} menu={(button,point)=>{
            if (point && canUseNativeContextMenu()) {
              const idx = blocks.findIndex(item => item.id === b.id);
              const hasText = !!(d.blocks[b.id]?.text ?? b.content);
              const specs: NativeMenuSpec[] = [
                ...(b.kind !== "drawing" ? [{ kind: "item" as const, id: "edit", label: editingComments.has(b.id) ? t("完成编辑", "Done editing") : t("编辑批注", "Edit comment") }] : []),
                ...(idx > 0 ? [{ kind: "item" as const, id: "up", label: t("上移批注", "Move comment up") }] : []),
                ...(idx >= 0 && idx < blocks.length - 1 ? [{ kind: "item" as const, id: "down", label: t("下移批注", "Move comment down") }] : []),
                ...(hasText ? [
                  { kind: "item" as const, id: "split", label: t("拆分为独立子卡片", "Split into a child card") },
                  { kind: "item" as const, id: "merge", label: t("合并入摘录正文", "Merge into body"), enabled: b.kind !== "image" && b.kind !== "drawing" },
                ] : []),
                { kind: "separator" },
                { kind: "item", id: "remove", label: t("删除此条批注", "Delete comment") },
              ];
              void showNativeContextMenu(specs, null).then(res => {
                if (!res.handled || !res.selectedId) return;
                if (res.selectedId === "edit") void run(async () => { await (editingComments.has(b.id) ? finishComment(b.id) : editComment(b.id)); });
                else if (res.selectedId === "up") void run(() => comment("up", b));
                else if (res.selectedId === "down") void run(() => comment("down", b));
                else if (res.selectedId === "split") void run(() => comment("split", b));
                else if (res.selectedId === "merge") void run(() => comment("merge", b));
                else if (res.selectedId === "remove") void run(() => comment("remove", b));
              });
              return;
            }
            show("comment-actions",button,b.id,point);
          }}
          drawing={b.kind==="drawing"?<StudyCardDrawing strokes={b.drawingStrokes??[]} disabled={busy} save={edit=>run(async()=>{
            await persist(async(_book,r,revision)=>{
              const comments=commentsOf(r.topic),current=comments.find(item=>item.id===b.id);
              if(current?.kind!=="drawing" || JSON.stringify(current.drawingStrokes??[])!==JSON.stringify(edit.before))throw new Error(t("手绘批注已更改","The handwritten comment changed"));
              const imagePath=edit.after.length?await storeCardImage(r,study,revision,drawingPng(edit.after,edit.ink)):null;
              writeDetails(r,study,{comments:comments.map(item=>item===current?{...item,drawingStrokes:edit.after,imagePath}:item)});
            });
          })}/>:undefined}/>)}
      </section>
      {(labels.length>0 || tags) && <div className="study-card-tags">
        {labels.map(v=><button key={v} title={t("右键移除标签","Right-click to remove tag")} onContextMenu={e=>{
          e.preventDefault();
          if (canUseNativeContextMenu()) {
            void showNativeContextMenu([
              { kind: "item", id: "edit", label: t("编辑标签…", "Edit tags…") },
              { kind: "separator" },
              { kind: "item", id: "remove", label: t("移除标签 ", "Remove tag ") + (v.startsWith("#") ? v : "#" + v) },
            ], null).then(res => {
              if (!res.handled || !res.selectedId) return;
              if (res.selectedId === "edit") setTags(true);
              else if (res.selectedId === "remove") void run(async () => { await persist((_book, r) => writeDetails(r, study, { tags: r.topic.labels.filter(x => x !== v) })); });
            });
            return;
          }
          setDeleteTag(v);
        }} onClick={()=>setTags(true)}>{v.startsWith("#")?v:"#"+v}</button>)}
        {deleteTag&&<button autoFocus onBlur={()=>setDeleteTag(null)} onClick={()=>void run(async()=>{
          const tag=deleteTag;
          await persist((_book,r)=>writeDetails(r,study,{tags:r.topic.labels.filter(v=>v!==tag)}));
          setDeleteTag(null);
        })}>{t("移除标签","Remove tag")} {deleteTag}</button>}
        {tags&&<input autoFocus aria-label={t("标签（逗号分隔）","Tags (comma-separated)")} disabled={busy} value={d.tags?.text??topic.labels.join(", ")}
          onChange={e=>field("tags",topic.labels.join(", "),e.target.value)} onKeyDown={e=>{
            if(e.nativeEvent.isComposing||e.nativeEvent.keyCode===229)return;
            if(e.key==="Enter"){e.preventDefault();void run(async()=>{await persist();setTags(false);});}
            if(e.key==="Escape")setTags(false);
          }} onBlur={()=>setTags(false)}/>}
      </div>}
      <div className="study-card-composer">
        {!!d.composer.trim() && (d.kind==="latex" || /\$|\\|\*\*|\{\{c/.test(d.composer)) && <div className="study-card-preview"><small>{d.kind==="latex"?t("公式预览","Formula preview"):t("排版预览","Preview")}</small><RichText text={d.kind==="latex"?"$$"+d.composer+"$$":d.composer}/></div>}
        <div className="study-card-prompt"><textarea ref={composer} rows={1} aria-label={t("添加评论","Add comment")} placeholder={d.kind==="latex"?t("输入 LaTeX 公式（回车追加）…","Enter LaTeX and press Return…"):t("添加评论","Add a comment")} disabled={busy} value={d.composer}
          onFocus={()=>setComposerFocused(true)} onBlur={()=>setComposerFocused(false)} onChange={e=>change({...richDraft(key),composer:e.target.value})} onKeyDown={e=>{
            if(e.key!=="Enter"||e.shiftKey||e.nativeEvent.isComposing||e.nativeEvent.keyCode===229)return;
            e.preventDefault();if(d.composer.trim())void run(submitComment);
          }}/>
          {!!d.composer.trim()&&<button disabled={busy} onClick={()=>void run(submitComment)}>{t("追加","Add")}</button>}
        </div>
        {(composerFocused || !!d.composer.trim()) && <div className="study-card-format" onMouseDown={e=>e.preventDefault()}>
          {([["B",t("加粗","Bold"),"**"+t("重点","Bold")+"**"],["I",t("斜体","Italic"),"*"+t("强调","Italic")+"*"],["U",t("下划线","Underline"),"<u>"+t("重点","Underline")+"</u>"],["•",t("无序列表","List"),d.composer && !d.composer.endsWith("\n")?"\n- ":"- "]] as const).map(([label,help,mark])=><button key={label} title={help} aria-label={help} disabled={busy} onClick={()=>addMarkup(mark)}>{label}</button>)}
          <button disabled={busy} title={t("填空","Cloze")} onClick={()=>addMarkup("{{c"+nextCloze()+"::"+t("关键词","keyword")+"}}")}>[ ]</button>
          <button disabled={busy} aria-label={t("公式模式","Formula mode")} aria-pressed={d.kind==="latex"} onClick={()=>{change({...richDraft(key),kind:d.kind==="latex"?"plainText":"latex"});focusComposer();}}><Sigma size={13}/></button>
        </div>}
      </div>
      {orphaned.map(id=><button key={id} onClick={()=>select(id)}>{t("恢复已移除节点的草稿","Recover removed topic draft")} · {id}</button>)}
      {(links||rel.length>0)&&<section className="study-card-links">
        <header><Link2 size={12}/><span>{t("关联卡片","Linked cards")}</span>{rel.length>0&&<small>{rel.length}</small>}<span className="study-card-spacer"/>
          <button disabled={busy} aria-expanded={links} onClick={()=>setLinks(!links)}>{!links&&<Plus size={10}/>} {links?t("收起","Collapse"):t("关联","Link")}</button></header>
        {rel.map(line=>{
          const outgoing=line.source===node,id=outgoing?line.target:line.source,other=peers.get(id);
          if(!other)return null;
          const Direction=line.startArrow==="arrow"?ArrowLeftRight:outgoing?ArrowUpRight:ArrowDownLeft;
          const index=Number("aexus.margin.colorIndex" in line?line["aexus.margin.colorIndex"]:colorOf(topic)),color=HIGHLIGHT_PALETTE[index]??sw;
          return <div key={line.id} className="study-card-related"><Direction size={12} color={dark?color.base:color.cardHeader} strokeDasharray={line.lineStyle==="dashed"?"3 2":undefined}/>
            {line.title&&<small>{line.title}</small>}<button className="study-card-related-title" title={t("跳转至关联卡片","Open linked card")} onClick={()=>void run(()=>reveal(id))}>{splitClozes(other.title||bodyOf(other)).map(p=>p.text).join("")||t("无标题","Untitled")}</button>
            <button aria-label={t("删除关联连接","Remove link")} disabled={busy} onClick={()=>void run(async()=>{await persist((_book,r)=>changeCardLink(r,study,id,{remove:line.id}));})}><X size={10}/></button></div>;
        })}
        {links&&<div className="study-card-link-picker"><div>
          {([["arrow","单向","One-way"],["both","双向","Two-way"],["dash","虚线","Dashed"]] as const).map(([style,cn,en])=><button key={style} aria-pressed={linkStyle===style} onClick={()=>setLinkStyle(style)}>{t(cn,en)}</button>)}
          <input aria-label={t("关系标签","Relationship label")} placeholder={t("关系标签…","Relationship label…")} value={linkLabel} onChange={e=>setLinkLabel(e.target.value)}/></div>
          <input aria-label={t("搜索目标卡片","Find a card")} placeholder={t("搜索目标卡片…","Find a card…")} value={linkQuery} onChange={e=>setLinkQuery(e.target.value)}/>
          {candidates.map(peer=><button key={peer.id} disabled={busy} onClick={()=>void run(async()=>{
            await persist((_book,r)=>changeCardLink(r,study,peer.id,{title:linkLabel.trim()||t("关联","Related"),style:linkStyle,color:sw.index}));
            setLinks(false);setLinkQuery("");
          })}><i style={{background:(dark?HIGHLIGHT_PALETTE[colorOf(peer)].base:HIGHLIGHT_PALETTE[colorOf(peer)].cardHeader)}}/>{splitClozes(peer.title||bodyOf(peer)).map(p=>p.text).join("")||t("无标题","Untitled")}<Plus size={10}/></button>)}
        </div>}
      </section>}
    </div>
    {held&&<div className="study-card-save"><button disabled={busy} onClick={()=>void run(async()=>{await persist(undefined,true);})}>{t("保存修改","Save changes")}</button><button disabled={busy} onClick={close}>{t("保留草稿并关闭","Keep draft and close")}</button>
      <button disabled={busy||titleEdit.pending} onClick={()=>{titleEdit.cancel();keepRichDraft(key,{blocks:{},composer:"",kind:"plainText"});setError("");redraw(n=>n+1);}}>{t("放弃草稿","Discard draft")}</button></div>}
    <footer className="study-card-bar">
      <button aria-label={t("手绘","Handwriting")} title={t("添加手写草图评论","Add a handwritten comment")} disabled={busy} onClick={()=>{setAnchor(null);void run(async()=>{
        const block=makeBlock("drawing");await persist((_book,r)=>writeDetails(r,study,{comments:[...commentsOf(r.topic),block]}));editComment(block.id);
        requestAnimationFrame(()=>host.current?.querySelector('[data-comment-id="'+CSS.escape(block.id)+'"]')?.scrollIntoView({block:"nearest"}));
      });}}><PenTool size={16}/></button>
      {trigger("image",<ImageIcon size={16}/>)}
      <button aria-label={t("标签","Tags")} title={t("添加或编辑卡片标签","Add or edit tags")} aria-pressed={tags} disabled={busy} onMouseDown={e=>e.preventDefault()} onClick={()=>{setAnchor(null);setTags(!tags);}}><Tag size={16}/></button>
      <button aria-label={t("批注","Comment")} title={t("添加文字或 Markdown 批注","Add a text or Markdown comment")} aria-pressed={composerFocused && d.kind!=="latex"} disabled={busy} onClick={()=>{setAnchor(null);void run(async()=>{
        if(d.composer.trim())await persist(undefined,true);
        change({...richDraft(key),kind:"plainText"});focusComposer();
      });}}><MessageSquareText size={16}/></button>
      {trigger("formula",<Sigma size={16}/>)}{trigger("hierarchy",<CopyPlus size={16}/>)}{trigger("more",<CircleEllipsis size={16}/>)}
    </footer>
    <button className="study-card-resize" aria-label={t("调整卡片编辑器大小","Resize card editor")} title={t("调整大小","Resize")} {...handle("resize")}><i/></button>
    <input ref={file} type="file" accept="image/*" hidden onChange={e=>{
      const chosen=e.target.files?.[0],owns=fileOwner.current;
      fileOwner.current=null;e.target.value="";
      if(chosen&&owns?.())void run(()=>image(chosen),owns);
    }}/>
    {anchor&&<StudyCardPopover anchor={anchor} close={()=>setAnchor(null)} label={panelLabels[anchor.panel]}>
      {anchor.panel==="review-actions"&&<><small data-card-membership={linked===null?"loading":linked.length?"linked":"unlinked"}>{linked===null?t("正在读取复习状态…","Loading review status…"):linked.length?t("已添加到复习卡片组","In the review deck"):t("笔记卡片","Note card")}</small><hr/>
        {item(linked?.length?t("同步最新内容至复习卡片","Sync latest content to review"):t("添加到复习","Add to review"),()=>membership("sync"),linked===null,false,linked?.length?"refresh":"addReview")}
        {item(t("开始复习","Start review"),async()=>{
          const origin=useAexusStore.getState().route;
          await persist(undefined,true);
          await leaveNotebookFor({kind:"review",studySetId:study},origin);
        },!linked?.length,false,"play")}
        {!!linked?.length&&<><hr/>{item(t("从复习卡片组移除","Remove from review deck"),()=>membership("remove"),false,true,"trash")}</>}
      </>}
      {anchor.panel==="color"&&<><div className="study-card-color-caption"><small>{panelLabels.color}</small><small>{t(sw.name,"Color "+(sw.index+1))}</small></div><div className="study-card-swatches">
        {HIGHLIGHT_PALETTE.map(s=><button key={s.index} title={t(s.name,"Color "+(s.index+1))} aria-label={t(s.name,"Color "+(s.index+1))} aria-pressed={sw.index===s.index} disabled={busy} data-color-index={s.index}
        onClick={()=>{setAnchor(null);void run(async()=>{await persist((_b,r)=>writeDetails(r,study,{color:s.index}));});}}><i style={{background:dark?s.base:lightBands[s.index],"--swatch-border":s.cardHeader} as CSSProperties}/></button>)}</div></>}
      {anchor.panel==="comment-actions"&&selected&&<>{anchor.point&&selected.kind!=="drawing"&&item(editingComments.has(selected.id)?t("完成编辑","Done editing"):t("编辑批注","Edit comment"),()=>editingComments.has(selected.id)?finishComment(selected.id):editComment(selected.id))}
        {index>0&&item(t("上移批注","Move comment up"),()=>comment("up"))}{index<blocks.length-1&&item(t("下移批注","Move comment down"),()=>comment("down"))}
        {!!(d.blocks[selected.id]?.text??selected.content)&&<>{item(t("拆分为独立子卡片","Split into a child card"),()=>comment("split"))}{item(t("合并入摘录正文","Merge into body"),()=>comment("merge"),selected.kind==="image"||selected.kind==="drawing")}</>}
        <hr/>{item(t("删除此条批注","Delete comment"),()=>comment("remove"),false,true)}</>}
      {anchor.panel==="image"&&<>{item(t("粘贴剪贴板图片","Paste clipboard image"),paste)}{item(t("选择本地图片…","Choose local image…"),()=>{fileOwner.current=captureEditor();file.current?.click();})}</>}
      {anchor.panel==="formula"&&<>{item(t("新建独立 LaTeX 公式块","New LaTeX formula block"),async()=>{const b=makeBlock("latex");await persist((_book,r)=>writeDetails(r,study,{comments:[...commentsOf(r.topic),b]}));editComment(b.id);})}<hr/><small>{t("常用数学结构","Math structures")}</small>
        {snippets.map(([cn,en,tex])=>item(t(cn,en)+"   "+tex,()=>{const draft=richDraft(key);change({...draft,composer:draft.composer+(draft.kind==="latex"?(draft.composer?" ":"")+tex:"$"+tex+"$")});requestAnimationFrame(()=>composer.current?.focus());}))}</>}
      {anchor.panel==="hierarchy"&&<>{item(t("新建子卡 (Tab)","New child card (Tab)"),()=>addHierarchy("child"),false,false,"addChild")}{item(t("新建同级卡片 (Return)","New sibling card (Return)"),()=>addHierarchy("sibling"),false,false,"addSibling")}<hr/>{item(childMapLabel,()=>addHierarchy("child-map"),false,false,"childMap")}</>}
      {anchor.panel==="more"&&<>{doc&&source&&item(t("返回原文 · 第 "+(source.page+1)+" 页","Open source · p. "+(source.page+1)),()=>goTo(doc.id,source.page,source.excerptID),false,false,"jumpSource")}
        {item(cloze?t("完成划词填空","Finish cloze selection"):t("划词填空","Select cloze text"),()=>{setCloze(!cloze);setBodyEditing(!cloze);},!body.trim(),false,"cloze")}
        {item(t("复制卡片内容","Copy card contents"),()=>navigator.clipboard.writeText([title,body,...blocks.map(b=>d.blocks[b.id]?.text??b.content)].filter(x=>x.trim()).join("\n\n")),false,false,"copy")}<hr/>
        {item(t("关联卡片","Link card"),()=>setLinks(true),!peers.size,false,"crossLink")}
        {item(recall?t("关闭回忆遮罩","Disable recall mask"):t("开启回忆遮罩","Enable recall mask"),()=>useAexusStore.getState().setSetting("excerpt.recall-mask",String(!recall)),false,false,"recallMask")}
        {item(focus?t("退出焦点分支","Leave focused branch"):t("聚焦当前分支","Focus branch"),async()=>{await mapAction(focus?"select":"focus");setFocus(!focus);},!mapVisible(),false,"focus")}
        {item(childMapLabel,()=>addHierarchy("child-map"),false,false,"childMap")}<hr/>{item(t("删除此卡片","Delete card"),async()=>{await persist(undefined,true);await mapAction("select");await mapAction("delete",node,{topics:JSON.stringify([node])});close();},isRoot||!mapVisible(),true,"trash")}
      </>}
    </StudyCardPopover>}
  </aside></>;
}
