import { forwardRef, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import { BookOpenText, CalendarDays, Image as ImageIcon, Link as LinkIcon, Palette, Sigma, StickyNote, X } from "lucide-react";
import katex from "katex";
import { useText } from "../../store/i18n";
import type { TaskInfo, Topic } from "../../types/aexus";
import { TextField } from "./InspectorControls";
import { drawMapMarker } from "./GraphSurfaceMarkers";
import { topicAttachment } from "./GraphSurfaceImages";
import { imageResourceName } from "./MapLayoutResources";
import { taskProgressPercent } from "./TaskProgressValue";
import "./TopicDetailPanel.css";

const tabs = {
  details:["主题详情","Topic details",BookOpenText], notes:["备注","Notes",StickyNote],
  marker:["图标","Markers",Palette], links:["链接","Links",LinkIcon],
  task:["任务","Task",CalendarDays], media:["媒体","Media",ImageIcon], equation:["公式","Equation",Sigma],
} as const;
export type TopicDetailKind = keyof typeof tabs;
export interface TopicDetailHandle {
  flushDraft(): boolean;
}
interface Props {
  detail: TopicDetailKind;
  sheetId?: string;
  topic: Topic | null | undefined;
  resources?: Record<string, string>;
  update: (patch: Partial<Topic>, topicId?: string, sheetId?: string) => void;
  onClose: () => void;
  linkTargets?: readonly {id:string; title:string}[];
  onFollowTopic?: (id:string) => void;
}

const progressMarkers = ["task-start","task-1oct","task-quarter","task-3oct","task-half","task-5oct","task-3quar","task-7oct","task-done"];
export const markerGroups = [
  ["优先级","Priority",Array.from({length:7},(_,i)=>"priority-"+(i+1))],
  ["任务进度","Task progress",progressMarkers],
  ["旗帜","Flags",["flag-red","flag-orange","flag-yellow","flag-green","flag-blue","flag-purple"]],
  ["星标","Stars",["star","star-red","star-blue","star-green","star-purple"]],
  ["箭头","Arrows",["arrow-up","arrow-right","arrow-down","arrow-left","arrow-up-right","arrow-down-right"]],
  ["表情","Faces",["smiley-smile","smiley-laugh","smiley-neutral","smiley-sad","smiley-angry","smiley-surprise"]],
  ["符号","Symbols",["symbol-check","symbol-cross","symbol-question","symbol-warning","symbol-info","important"]],
  ["其他","Miscellaneous",["idea","people","heart","clock","lock","lightning"]],
] as const;
const markerAliases: Record<string, string> = {
  "star-yellow":"star", smiley:"smiley-smile", question:"symbol-question", warning:"symbol-warning",
  "task-3quarter":"task-3quar","task-three-quarter":"task-3quar","task-0":"task-start",
  "task-1":"task-quarter","task-2":"task-half","task-3":"task-3quar","task-4":"task-done",
  "task-complete":"task-done","task-completed":"task-done","task-1eighth":"task-1oct","task-3eighth":"task-3oct",
  "task-5eighth":"task-5oct","task-7eighth":"task-7oct","symbol-right":"symbol-check","symbol-wrong":"symbol-cross",
};
export function canonical(id:string) {
  const lower=id.toLowerCase();
  if (Object.hasOwn(markerAliases,lower)) return markerAliases[lower];
  if (/^priority-[89]$/.test(lower) || markerGroups.some(([, , ids])=>(ids as readonly string[]).includes(lower))) return lower;
  return id;
}
function groupIndex(id:string) {
  const key=canonical(id);
  return /^priority-[89]$/.test(key) ? 0 : markerGroups.findIndex(([, , ids])=>(ids as readonly string[]).includes(key));
}
export function toggleMarker(selected:string[], id:string):string[] {
  const key=canonical(id);
  if (selected.some(item=>canonical(item)===key)) return selected.filter(item=>canonical(item)!==key);
  const group=groupIndex(key), first=selected.findIndex(item=>groupIndex(item)===group);
  if (group<0 || group===markerGroups.length-1 || first<0) return [...selected,id];
  return selected.flatMap((item,index)=>index===first ? [id] : groupIndex(item)===group ? [] : [item]);
}
const zhMarkers: Record<string,string> = {
  red:"红色",orange:"橙色",yellow:"黄色",green:"绿色",blue:"蓝色",purple:"紫色",star:"黄色星标",
  up:"向上",right:"向右",down:"向下",left:"向左","up-right":"右上","down-right":"右下",
  smile:"开心",laugh:"大笑",neutral:"平静",sad:"伤心",angry:"生气",surprise:"惊讶",
  check:"勾选",cross:"叉号",question:"疑问",warning:"警告",info:"信息",important:"重要",
  idea:"灵感",people:"人物",heart:"喜爱",clock:"时钟",lock:"锁定",lightning:"闪电",
};
export function markerLabel(id:string, t:ReturnType<typeof useText>) {
  const key=canonical(id), progress=progressMarkers.indexOf(key);
  if (progress>=0) return progress===0 ? t("未开始","Not started") : progress===8 ? t("已完成","Completed") : progress*12.5+"%";
  if (/^priority-[1-9]$/.test(key)) return t("优先级 ","Priority ")+key.slice(-1);
  const field=key.replace(/^(flag|star|smiley|symbol|arrow)-/,"");
  if (!Object.hasOwn(zhMarkers,field)) return id;
  const prefix=key.startsWith("flag-")?"旗帜":key.startsWith("star-")?"星标":"";
  const en=key.replace(/^smiley-|^symbol-/,"").replaceAll("-"," ");
  return t(zhMarkers[field]+prefix,en.charAt(0).toUpperCase()+en.slice(1));
}
export function Glyph({id}:{id:string}) {
  const ref=useRef<HTMLCanvasElement>(null);
  useLayoutEffect(()=>{
    const ctx=ref.current?.getContext("2d");
    if (ctx) { ctx.clearRect(0,0,48,48); drawMapMarker(ctx,id,0,0,48); }
  },[id]);
  return <canvas ref={ref} width={48} height={48} aria-hidden="true"/>;
}

function record(input:unknown): Record<string,unknown> {
  return input && typeof input==="object" && !Array.isArray(input) ? input as Record<string,unknown> : {};
}
export function imageURL(topic:Topic,resources?:Record<string,string>) {
  const name=imageResourceName(topic,resources);
  const raw=name && resources ? resources[name] : typeof topic.image==="string" ? topic.image : "";
  if (!raw) return "";
  if (/^data:image\/(?:png|jpe?g|gif|webp|avif|bmp|svg\+xml);base64,/i.test(raw)) return raw;
  let header:string;
  try { header=atob(raw.slice(0,100)); } catch { return ""; }
  const mime=header.startsWith("\x89PNG")?"png":header.startsWith("\xff\xd8")?"jpeg":header.startsWith("GIF8")?"gif":
    header.startsWith("RIFF") && header.slice(8,12)==="WEBP"?"webp":header.startsWith("BM")?"bmp":
    /ftypavif|ftypavis/.test(header)?"avif":/<svg[\s>]/i.test(header)?"svg+xml":"";
  return mime ? "data:image/"+mime+";base64,"+raw : "";
}
function fileData(file:Blob):Promise<string> {
  return new Promise((resolve,reject)=>{
    const reader=new FileReader();
    reader.onload=()=>typeof reader.result==="string" ? resolve(reader.result) : reject(new Error("Empty image"));
    reader.onerror=()=>reject(reader.error); reader.readAsDataURL(file);
  });
}
export async function decodeFile(file:File) {
  const url=URL.createObjectURL(file);
  try {
    const image=new Image(); image.src=url; await image.decode();
    if (!image.naturalWidth || !image.naturalHeight) throw new Error("Empty image");
    const signature=new Uint8Array(await file.slice(0,4).arrayBuffer());
    const native=(signature[0]===137 && signature[1]===80 && signature[2]===78 && signature[3]===71)
      || (signature[0]===255 && signature[1]===216 && signature[2]===255);
    let data:string;
    if (native) data=await fileData(file);
    else {
      const canvas=document.createElement("canvas");
      canvas.width=image.naturalWidth; canvas.height=image.naturalHeight;
      const ctx=canvas.getContext("2d"); if (!ctx) throw new Error("Image decoder unavailable");
      ctx.drawImage(image,0,0); data=canvas.toDataURL("image/png");
    }
    const bytes=data.slice(data.indexOf(",")+1);
    if (!bytes) throw new Error("Unable to encode image");
    return {bytes,width:image.naturalWidth,height:image.naturalHeight};
  } finally { URL.revokeObjectURL(url); }
}

function projectedImage(topic:Topic,image:{bytes:string;width:number;height:number}|null):Partial<Topic> {
  const extras={...topic.extras};
  if (extras.image && typeof extras.image==="object" && !Array.isArray(extras.image)) {
    const old={...record(extras.image)};
    for (const field of ["src","width","height"]) delete old[field];
    if (Object.keys(old).length) extras.image=old; else delete extras.image;
  }
  if (extras.aexus==null || (typeof extras.aexus==="object" && !Array.isArray(extras.aexus))) {
    const app={...record(extras.aexus)};
    if (image) app.imageIntrinsicSize={width:image.width,height:image.height}; else delete app.imageIntrinsicSize;
    if (Object.keys(app).length) extras.aexus=app; else delete extras.aexus;
  }
  return {image:image?.bytes ?? null, extras};
}
function taskPercent(topic:Topic,value:number):Partial<Topic> {
  if (!topic.task) return {};
  const percent=taskProgressPercent(Math.trunc(value)), children=structuredClone(topic.children), pending=[...children];
  let touched=false;
  while (pending.length) {
    const item=pending.pop()!;
    if (item.task) {item.task.progress=percent;touched=true;}
    for (const child of item.children) pending.push(child);
  }
  return {task:{...topic.task,progress:percent},...(touched?{children}:{})};
}
export function NotesPreview({notes}:{notes:string}) {
  const lines=notes.split(/\r?\n/), blocks:React.ReactNode[]=[];
  let code:string[]|null=null;
  let math:string[]|null=null;
  const renderInline = (text: string) =>
    text.split(/(\$\$[^$\n]+\$\$|\$(?:\\.|[^$\n])+?\$|\*\*[^*]+\*\*|\x60[^\x60]+\x60)/).map((s, i) => {
      if (s.startsWith("$$") && s.endsWith("$$") && s.length > 4) {
        return <span key={i} dangerouslySetInnerHTML={{ __html: katex.renderToString(s.slice(2, -2), { displayMode: false, throwOnError: false, trust: false, strict: "ignore" }) }}/>;
      }
      if (s.startsWith("$") && s.endsWith("$") && s.length > 2) {
        return <span key={i} dangerouslySetInnerHTML={{ __html: katex.renderToString(s.slice(1, -1), { displayMode: false, throwOnError: false, trust: false, strict: "ignore" }) }}/>;
      }
      if (s.startsWith("**") && s.endsWith("**") && s.length > 4) return <strong key={i}>{s.slice(2, -2)}</strong>;
      if (s.startsWith("\x60") && s.endsWith("\x60") && s.length > 2) return <code key={i}>{s.slice(1, -1)}</code>;
      return s;
    });
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (/^\s*\x60\x60\x60/.test(line)) {
      if (code) { blocks.push(<pre key={index}>{code.join("\n")}</pre>); code = null; } else code = [];
    } else if (code) code.push(line);
    else if (/^\s*\$\$\s*$/.test(line)) {
      if (math) {
        blocks.push(<div key={index} dangerouslySetInnerHTML={{ __html: katex.renderToString(math.join("\n"), { displayMode: true, throwOnError: false, trust: false, strict: "ignore" }) }}/>);
        math = null;
      } else math = [];
    } else if (math) math.push(line);
    else if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) blocks.push(<hr key={index}/>);
    else if (line.includes("|") && index + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[index + 1])) {
      const splitRow = (row: string) => row.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map(cell => cell.trim());
      const headers = splitRow(line);
      const bodyRows: string[][] = [];
      let j = index + 2;
      while (j < lines.length && lines[j].includes("|") && lines[j].trim()) {
        bodyRows.push(splitRow(lines[j]));
        j++;
      }
      blocks.push(<table key={index}><thead><tr>{headers.map((h, ci) => <th key={ci}>{renderInline(h)}</th>)}</tr></thead>
        <tbody>{bodyRows.map((row, ri) => <tr key={ri}>{row.map((cell, ci) => <td key={ci}>{renderInline(cell)}</td>)}</tr>)}</tbody></table>);
      index = j - 1;
    } else if (/^#{1,6} /.test(line)) blocks.push(<h4 key={index}>{renderInline(line.replace(/^#{1,6} /,""))}</h4>);
    else if (/^> ?/.test(line)) blocks.push(<blockquote key={index}>{renderInline(line.replace(/^> ?/,""))}</blockquote>);
    else if (/^[-*+] /.test(line)) blocks.push(<div key={index}>• {renderInline(line.slice(2))}</div>);
    else if (line) blocks.push(<p key={index}>{renderInline(line)}</p>);
  }
  if (code) blocks.push(<pre key="end-code">{code.join("\n")}</pre>);
  if (math) blocks.push(<div key="end-math" dangerouslySetInnerHTML={{ __html: katex.renderToString(math.join("\n"), { displayMode: true, throwOnError: false, trust: false, strict: "ignore" }) }}/>);
  return <div className="td-notes-preview" tabIndex={0}>{blocks}</div>;
}

export const TopicDetailPanel = forwardRef<TopicDetailHandle, Props>(function TopicDetailPanel(props, ref) {
  const t=useText();
  const innerRef = useRef<TopicDetailHandle | null>(null);
  useImperativeHandle(ref, () => ({ flushDraft: () => innerRef.current ? innerRef.current.flushDraft() : true }), []);
  if (!props.topic) return <aside className="td-panel" data-map-detail={props.detail} role="dialog" aria-label={t("主题详情","Topic details")}>
    <header><strong>{t("主题详情","Topic details")}</strong><button aria-label={t("关闭","Close")} onClick={props.onClose}><X size={16}/></button></header>
    <p>{t("请先选择一个主题。","Select a topic first.")}</p></aside>;
  return <DetailEditor ref={innerRef} key={props.topic.id + "/" + props.detail} {...props} topic={props.topic}/>;
});

const DetailEditor = forwardRef<TopicDetailHandle, Props & {topic:Topic}>(function DetailEditor({detail,sheetId,topic,resources,update,onClose,linkTargets,onFollowTopic}, ref) {
  const t=useText();
  const [tab,setTab]=useState<TopicDetailKind>(detail);
  const [patch,setPatch]=useState<Partial<Topic>>({});
  const [issue,setIssue]=useState("");
  const [busy,setBusy]=useState(false);
  const [custom,setCustom]=useState("");
  const [preview,setPreview]=useState(true);
  const baseline=useRef(new Map<keyof Topic,unknown>());
  const alive=useRef(true), generation=useRef(0);
  const file=useRef<HTMLInputElement>(null);
  const view={...topic,...patch};
  const current=useRef(view); current.current=view;
  const selectedTopic=useRef(topic); selectedTopic.current=topic;
  const sheetIdRef=useRef(sheetId); sheetIdRef.current=sheetId;
  const patchRef=useRef(patch); patchRef.current=patch;
  const updateRef=useRef(update); updateRef.current=update;
  const busyRef=useRef(busy); busyRef.current=busy;
  const committedRef=useRef(false);
  const stage=(next:Partial<Topic>)=>{
    committedRef.current=false;
    for (const key of Object.keys(next) as (keyof Topic)[]) if (!baseline.current.has(key)) baseline.current.set(key,topic[key]);
    setPatch(prior=>({...prior,...next}));setIssue("");
  };
  const dirty=Object.keys(patch).length>0;
  const isoDay = (raw?: string | null) => {
    const s = raw?.trim().slice(0, 10) ?? "";
    return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : "";
  };
  const startDay = isoDay(view.task?.start), dueDay = isoDay(view.task?.due);
  const dateOrder = !!(startDay && dueDay && startDay > dueDay);
  const dateOrderRef=useRef(dateOrder); dateOrderRef.current=dateOrder;
  useLayoutEffect(()=>{
    alive.current=true;
    return ()=>{
      alive.current=false;
      generation.current++;
      flushDraftOnly(true);
    };
  },[]);
  function flushDraftOnly(closing: boolean) {
    if (busyRef.current || dateOrderRef.current) return false;
    if (!Object.keys(patchRef.current).length) {
      if (closing) committedRef.current = true;
      return true;
    }
    if (committedRef.current) return true;
    for (const [key, old] of baseline.current) {
      if (selectedTopic.current[key] !== old && JSON.stringify(selectedTopic.current[key]) !== JSON.stringify(old)) {
        setIssue(t("此主题在另一处已有新编辑。请取消并重新打开详情。","This topic changed elsewhere. Cancel and reopen its details."));
        return false;
      }
    }
    committedRef.current = closing;
    updateRef.current(patchRef.current, selectedTopic.current.id, sheetIdRef.current);
    baseline.current.clear();
    patchRef.current = {};
    setPatch({});
    return true;
  }
  useImperativeHandle(ref, () => ({ flushDraft: () => flushDraftOnly(false) }), []);
  function cancel() {
    committedRef.current = true;
    onClose();
  }
  function commit() {
    if (!flushDraftOnly(true)) return false;
    onClose();return true;
  }
  const selectFile=async (value:File)=>{
    const op=++generation.current, before=current.current, owner=selectedTopic.current;
    setBusy(true);setIssue("");
    try {
      const image=await decodeFile(value);
      if (!alive.current || op!==generation.current) return;
      if (selectedTopic.current!==owner || current.current.image!==before.image || current.current.extras!==before.extras) {
        setIssue(t("图片或资源已更改，请重新选择文件。","The image or its resource changed. Choose the file again."));return;
      }
      stage(projectedImage(current.current,image));
    } catch {
      if (alive.current && op===generation.current) setIssue(t("无法解码这张图片。","This image could not be decoded."));
    } finally { if (alive.current && op===generation.current) setBusy(false); }
  };
  const src=useMemo(()=>imageURL(view,resources),[view.image,view.extras,resources]);
  const attachment=topicAttachment(view,resources);
  const formula=useMemo(()=>view.equation?.trim()?katex.renderToString(view.equation,{displayMode:true,throwOnError:false,trust:false,strict:"ignore",maxExpand:1000}):"",[view.equation]);
  const progress=taskProgressPercent(view.task?.progress??0);
  const setTask=(next:Partial<Pick<TaskInfo,"assignee"|"start"|"due">>)=>stage({task:{...(view.task??{progress:0,assignee:""}),...next}});
  const intake=()=>{const id=custom.trim();if(id&&!view.markers.some(v=>canonical(v)===canonical(id)))stage({markers:toggleMarker(view.markers,id)});setCustom("");};
  const link=view.link?.trim()??"", internal=link.toLowerCase().startsWith("xmind:#")?link.slice(7):"";
  const target=internal&&linkTargets?.find(item=>item.id.toLowerCase()===internal.toLowerCase());
  const visibleTitle=t(tabs[tab][0],tabs[tab][1]);
  return <aside className="td-panel" data-map-detail={tab} data-topic-id={topic.id} data-workbook-editing={dirty||busy?"true":undefined}
    role="dialog" aria-label={visibleTitle} onKeyDown={e=>{
      if (e.nativeEvent.isComposing || e.keyCode===229) return;
      if(e.key==="Escape"){e.stopPropagation();commit();}
    }}>
    <header><div><strong>{t("主题详情","Topic details")}</strong><small>{view.title||t("未命名主题","Untitled topic")}</small></div>
      <button aria-label={t("关闭","Close")} onClick={()=>{commit();}}><X size={16}/></button></header>
    <nav aria-label={t("详情分类","Detail sections")}>{(Object.keys(tabs) as TopicDetailKind[]).map(key=>{
      const [zh,en,Icon]=tabs[key];return <button key={key} title={t(zh,en)} aria-label={t(zh,en)} aria-pressed={tab===key} onClick={()=>setTab(key)}><Icon size={15}/><span>{t(zh,en)}</span></button>;
    })}</nav>
    <div className="td-body" key={tab}>
      {tab==="details"&&<>
        <TextField label={t("主题标题","Topic title")} value={view.title} onCommit={title=>stage({title})}/>
        <TextField label={t("标签","Labels")} value={view.labels.join(", ")} onCommit={value=>stage({labels:[...new Set(value.split(/[,，;；\n]/).map(s=>s.trim()).filter(Boolean))]})}/>
        <TextField label={t("标注","Callout")} value={view.callout??""} onCommit={value=>stage({callout:value||null})}/>
        {view.notes&&<NotesPreview notes={view.notes}/>}
      </>}
      {tab==="notes"&&<>
        <label>{t("Markdown 备注","Markdown notes")}<textarea value={view.notes} rows={6} onChange={e=>stage({notes:e.currentTarget.value})}/></label>
        <button className="td-switch" aria-pressed={preview} onClick={()=>setPreview(v=>!v)}>{t("显示预览","Show preview")}</button>
        {preview&&<NotesPreview notes={view.notes}/>}
      </>}
      {tab==="links"&&<>
        <label>{t("链接地址","Link address")}<input type="text" value={view.link??""} placeholder="https://… / xmind:#…" onChange={e=>stage({link:e.currentTarget.value||null})}/></label>
        {linkTargets?.length ? <label>{t("目标主题","Destination topic")}<select value={target?target.id:""} onChange={e=>stage({link:e.currentTarget.value?"xmind:#"+e.currentTarget.value:null})}>
          <option value="">{t("选择主题","Choose a topic")}</option>{linkTargets.filter(item=>item.id!==topic.id).map(item=><option key={item.id} value={item.id}>{item.title||item.id}</option>)}</select></label>:null}
        <div className="td-buttons">{/^https?:\/\/|^mailto:/i.test(link)&&<a href={link} target="_blank" rel="noreferrer">{t("打开链接","Open link")}</a>}
          {internal&&onFollowTopic&&<button disabled={!!linkTargets&&!target} onClick={()=>{if(commit())onFollowTopic(target?target.id:internal);}}>{t("应用并跳转","Apply and follow")}</button>}
          <button disabled={!link} onClick={()=>stage({link:null})}>{t("移除链接","Remove link")}</button></div>
      </>}
      {tab==="equation"&&<>
        <label>{t("LaTeX 公式","LaTeX equation")}<textarea rows={3} value={view.equation??""} onChange={e=>stage({equation:e.currentTarget.value||null})}/></label>
        <div className="td-equation" aria-label={t("公式预览","Equation preview")} dangerouslySetInnerHTML={{__html:formula}}/>
        <button disabled={!view.equation} onClick={()=>stage({equation:null})}>{t("移除公式","Remove equation")}</button>
      </>}
      {tab==="media"&&<>
        <div className="td-photo">{src?<img src={src} alt={view.title}/>:<span>{t("此主题尚无图片","No image on this topic")}</span>}</div>
        <input ref={file} type="file" hidden accept="image/png,image/jpeg,image/gif,image/webp,image/avif,image/bmp" onChange={e=>{const chosen=e.currentTarget.files?.[0];e.currentTarget.value="";if(chosen)void selectFile(chosen);}}/>
        <div className="td-buttons"><button disabled={busy} onClick={()=>file.current?.click()}>{busy?t("正在读取…","Reading…"):t("选择图片…","Choose image…")}</button>
          <button disabled={busy||(!view.image&&!record(view.extras.image).src)} onClick={()=>stage(projectedImage(view,null))}>{t("移除图片","Remove image")}</button></div>
        {src&&<label>{t("图片位置","Image placement")}<select value={view.imagePlacement??String(record(view.extras.aexus).imagePlacement??"top")} onChange={e=>stage({imagePlacement:e.currentTarget.value})}>
          {([["top","上","Top"],["bottom","下","Bottom"],["left","左","Left"],["right","右","Right"]] as const).map(([id,zh,en])=><option key={id} value={id}>{t(zh,en)}</option>)}</select></label>}
        {attachment&&<div>{t("附件","Attachment")} · {attachment.href?<a href={attachment.href} download={attachment.name}>{attachment.name}</a>:attachment.name}</div>}
      </>}
      {tab==="task"&&(view.task ? <>
        <TextField label={t("负责人","Assignee")} value={view.task.assignee} onCommit={assignee=>setTask({assignee})}/>
        <div className="td-dates">{(["start","due"] as const).map(key=><label key={key}>{key==="start"?t("开始日期","Start date"):t("截止日期","Due date")}
          <input type="date" value={view.task?.[key]?.slice(0,10)??""} onChange={e=>setTask({[key]:e.currentTarget.value||null})}/></label>)}</div>
        <label>{t("进度","Progress")} · {progress}%<input type="range" min="0" max="100" step="1" value={progress} onChange={e=>stage(taskPercent(view,Number(e.currentTarget.value)))}/></label>
        <div className="td-buttons">{[0,25,50,75,100].map(p=><button key={p} aria-pressed={progress===p} onClick={()=>stage(taskPercent(view,p))}>{p}%</button>)}</div>
        <button onClick={()=>stage({task:null})}>{t("移除任务","Remove task")}</button>
      </>:<button onClick={()=>setTask({})}>{t("添加任务","Add task")}</button>)}
      {tab==="marker"&&<>
        {markerGroups.map(([zh,en,ids])=><section className="td-marker-group" key={en}><h4>{t(zh,en)}</h4>
          <div>{ids.map(id=><button key={id} title={markerLabel(id,t)} aria-label={markerLabel(id,t)} aria-pressed={view.markers.some(v=>canonical(v)===id)} onClick={()=>stage({markers:toggleMarker(view.markers,id)})}><Glyph id={id}/></button>)}</div></section>)}
        <label>{t("自定义图标标识符","Custom marker identifier")}<input value={custom} onChange={e=>setCustom(e.currentTarget.value)} onKeyDown={e=>{if(e.key==="Enter"&&!e.nativeEvent.isComposing){e.preventDefault();intake();}}}/></label>
        <div className="td-buttons"><button disabled={!custom.trim()} onClick={intake}>{t("添加","Add")}</button><button disabled={!view.markers.length} onClick={()=>stage({markers:[]})}>{t("全部清除","Clear all")}</button></div>
        {view.markers.length>0&&<div className="td-selected">{view.markers.map((id,i)=><button key={i} title={t("移除","Remove")+" "+id} onClick={()=>stage({markers:view.markers.filter((_,j)=>j!==i)})}><Glyph id={id}/>{markerLabel(id,t)} ×</button>)}</div>}
      </>}
    </div>
    {(issue||dateOrder)&&<p role="alert">{issue||t("截止日期不能早于开始日期。","The due date cannot precede the start date.")}</p>}
    <footer><button onClick={cancel}>{t("取消","Cancel")}</button><button className="td-apply" disabled={busy||dateOrder} onClick={commit}>{t("应用","Apply")}</button></footer>
  </aside>;
});
