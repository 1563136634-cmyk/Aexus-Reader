import { useInspectorText } from "./InspectorStrings";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { AlignCenter, AlignLeft, AlignRight, Bold, ClipboardPaste, Copy, Italic, RotateCcw, Strikethrough, Underline } from "lucide-react";
import type { Sheet, SheetLayout, SkeletonKey, Topic, TopicStyle } from "../../types/aexus";
import type { InspectorColorError } from "../../api/inspectorColors";
import { useText } from "../../store/i18n";
import { useAexusStore } from "../../store/useAexusStore";
import { ColorRow, Menu, Row, Section, ShapeGrid, TextField, Toggle, type Options } from "./InspectorControls";
import { inspectorColorIdentity } from "./InspectorColorSwatch";
import { fontChoices, MapSettings, StructureSettings, themeFor, useNativeThemeCatalog } from "./InspectorMap";
import { useInspectorAutomaticColors } from "./useInspectorAutomaticColors";
import { entries } from "./workbookEditing";
import { taskProgressPercent } from "./TaskProgressValue";
import { topicTaskProgressState } from "./TopicTaskProgress";
import { AnnotationInspector, type GraphAnnotationPatch } from "./AnnotationInspector";
import { annotationExists, type GraphAnnotationHit } from "./GraphAnnotationHit";
export type { GraphAnnotationPatch } from "./AnnotationInspector";
import "./Inspector.css";

interface Props {
  initialTab?:"style"|"map"|"structure"|"theme";
  sheet: Sheet;
  darkAdaptationRequested: boolean;
  selectedTopics: Topic[];
  selectedAnnotation?:GraphAnnotationHit|null;
  onUpdateAnnotation?:(annotation:GraphAnnotationHit,patch:GraphAnnotationPatch)=>void;
  onDeleteAnnotation?:(annotation:GraphAnnotationHit)=>void;
  floating:boolean;
  onSetStructure:(value:SkeletonKey|null,branch:boolean)=>void;
  layout?: SheetLayout | null;
  onUpdateTopics: (topicIds: readonly string[], patch: Partial<Topic>) => void;
  onUpdateTopicStyles: (topicIds: readonly string[], patch: Partial<TopicStyle>) => void;
  onUpdateSheet: (patch: Partial<Sheet>) => void;
  onFitMap?: () => void;
}

type Tab = "style" | "map" | "structure";
const quickStyles = [
  {id:"veryImportant", label:"紧急", patch:{fill:"#E64733",border:"#C93825",textColor:"#FFFFFF",bold:true,strikethrough:false,fillOpacity:null}},
  {id:"important", label:"重要", patch:{fill:"#F59E0A",border:"#D97706",textColor:"#17171C",bold:true,strikethrough:false,fillOpacity:null}},
  {id:"crossOut", label:"删除线", patch:{textColor:"#8C939E",fillOpacity:0.6,strikethrough:true}},
] as const;
const clearQuickStylePatch: Partial<TopicStyle> = {
  fill: null, border: null, textColor: null, bold: undefined, fontWeight: null, strikethrough: false, fillOpacity: null, quickStyle: null,
};
const defaultStyle: TopicStyle = {shape:"rounded", lineWidth:2,lineStyle:"curve",tapered:false,handDrawn:false};
const traits = [
  ["bold","加粗",Bold], ["italic","斜体",Italic], ["underline","下划线",Underline], ["strikethrough","删除线",Strikethrough],
] as const;
const alignments = [["left","左对齐",AlignLeft],["center","居中对齐",AlignCenter],["right","右对齐",AlignRight]] as const;
const cases = [["","Aa","常规大小写"],["uppercase","AA","全部大写"],["lowercase","aa","全部小写"]] as const;
const weights: Options = [["","自动"],["light","细体"],["regular","常规"],["medium","中等"],["semibold","半粗"],["bold","粗体"],["heavy","特粗"]];
const patterns: Options = [["","自动"],["solid","实线"],["dashed","虚线"],["dotted","点线"]];
const branchPatterns: Options = [["","实线"],["dashed","虚线"],["dotted","点线"]];
const lengths = [0.5,1,1.5,2,3,4,5,6,8,10,12];
const numeric = (values: number[], unit = "", auto = true): Options => [
  ...(auto ? [["","自动"] as const] : []),
  ...values.map(v => [String(v),v+unit] as const),
];
const fonts: Options = [["","系统默认"], ...fontChoices.map(font => [font,font] as const)];
const opacity: Options = [["","自动"], ...[0,0.1,0.2,0.3,0.4,0.5,0.6,0.7,0.8,0.9,1].map(v=>[String(v),Math.round(v*100)+"%"] as const)];
const optionalNumber = (value: string) => value === "" ? null : Number(value);
const list = (value: string) => [...new Set(value.split(/[,，;；、\n]/).map(text=>text.trim()).filter(Boolean))];

function AutomaticColorError({error,retry}: {error:InspectorColorError; retry:()=>void}) {
  const t = useText();
  const code = error.detail?.code;
  const message = code === "topicNotFound" ? t("找不到所选主题。", "The selected topic could not be found.")
    : code === "ambiguousTopic" ? t("多个主题使用了相同的标识。", "Multiple topics share the same ID.")
    : code === "invalidPaletteColor" ? t("配色主题中有无效的颜色。", "The theme contains an invalid color.")
    : t("无法加载自动颜色。", "Could not load automatic colors.");
  return <div role="alert" title={error.message}>
    {message} <button type="button" onClick={retry}>{t("重试", "Retry")}</button>
  </div>;
}

// Inspector.swift normalizes imported shape aliases for display only.
function displayShape(raw: string) {
  const value=raw.toLowerCase();
  if (value==="line" || value.includes("underline")) return "underline";
  if (value==="text" || value==="plain" || value.includes("none")) return "none";
  if (/ellipse|oval|circle/.test(value)) return "ellipse";
  if (/diamond|rhombus/.test(value)) return "diamond";
  if (["bracket","parallelogram","hexagon","cloud","callout"].includes(value)) return value;
  if (value.includes("rect") && !value.includes("round")) return "rectangle";
  return /pill|capsule/.test(value) ? "pill" : "rounded";
}
function displayBranch(raw: string) {
  const value=raw.toLowerCase();
  return value==="straight" || value==="elbow" ? value : "curve";
}
function displayAlignment(raw?: string | null) {
  const value=raw?.toLowerCase();
  return value==="left" || value==="right" ? value : "center";
}

function TopicSettings({ sheet, topic, selectedTopics, styleChange, replaceStyle, change, copiedStyle, setCopiedStyle, updateSheet, darkAdaptationRequested, paletteSwatches }: {
  sheet: Sheet; topic: Topic; selectedTopics: Topic[]; styleChange: (patch: Partial<TopicStyle>)=>void; change: (patch: Partial<Topic>)=>void;
  replaceStyle: (style: TopicStyle) => void; updateSheet: (patch: Partial<Sheet>) => void;
  darkAdaptationRequested: boolean;
  copiedStyle: TopicStyle | null; setCopiedStyle: (value: TopicStyle)=>void;
  paletteSwatches?: readonly string[];
}) {
  const tr = useInspectorText();
  const s = topic.style;
  const styles = selectedTopics.map(item => item.style), multiple = selectedTopics.length > 1;
  const shape = displayShape(s.shape), mixedShape = styles.some(style=>displayShape(style.shape)!==shape);
  const width = Math.round(s.fixedWidth ?? 220);
  const stepWidth = (by:number) => styleChange({fixedWidth:Math.min(800,Math.max(60,width+by))});
  const mixed = (key: keyof TopicStyle) => styles.some(style => (style[key] ?? null) !== (s[key] ?? null));
  const automatic = useInspectorAutomaticColors(sheet, topic.id, darkAdaptationRequested);
  const colorState = (key: "fill" | "border" | "textColor" | "branchColor") => {
    const values = styles.map(style => inspectorColorIdentity(style[key]));
    const source = key === "branchColor" ? "border" : key === "textColor" ? "text" : key;
    return {
      mixed: values.some(value => value !== values[0]),
      canReset: values.some(value => value !== null),
      fallback: automatic.colors?.[source] ?? null,
      fallbackStatus: automatic.fallbackStatus,
    };
  };
  const root = topic.id === sheet.root.id;
  const rows = useMemo(() => entries(sheet), [sheet]);
  const inherited = useMemo(() => {
    const byId = new Map<string,SkeletonKey>();
    // entries visits parents first, so a large selection needs only one inheritance pass.
    for (const {topic:item,parent} of rows) {
      byId.set(item.id, item.skeleton || (parent && byId.get(parent.id)) || sheet.skeleton);
    }
    return selectedTopics.map(selected => byId.get(selected.id) ?? sheet.skeleton);
  }, [rows, sheet.skeleton, selectedTopics]);
  const skeletons = useAexusStore(state=>state.skeletons);
  const supportsTapered = inherited.every(branch => skeletons.find(item=>item.key===branch)?.supportsTapered ?? false);
  const [dateError, setDateError] = useState("");
  const task = topic.task;
  const progress = useMemo(() => {
    const summary = topicTaskProgressState([topic]).summaries.get(topic.id);
    return summary?.count ? Math.floor(summary.total/summary.count) : 0;
  }, [topic]);
  const changeProgress = (value: number) => {
    if (!task) return;
    const subtree = structuredClone(topic);
    const { updates } = topicTaskProgressState([subtree], { id: subtree.id, progress: taskProgressPercent(Math.trunc(value)) });
    for (const {topic:item} of entries({...sheet,root:subtree,floating:[]})) {
      const updated = updates.get(item.id);
      if (updated) item.task = updated;
    }
    change({task:subtree.task,children:subtree.children});
  };
  const setLevelStyle = () => {
    const copy = structuredClone(sheet);
    const all = entries(copy);
    // Floating topics are first-level peers in the format inspector.
    const levels = new Map<string,number>();
    for (const {topic:item,parent} of all) {
      levels.set(item.id, parent ? (levels.get(parent.id) ?? 0) + 1 : Number(item.id !== copy.root.id));
    }
    const level = levels.get(topic.id);
    for (const {topic:item} of all) if (levels.get(item.id) === level) item.style = {...s};
    updateSheet({root:copy.root,floating:copy.floating});
  };
  const dateValue = (raw?: string | null) => {
    const s = raw?.trim().slice(0, 10) ?? "";
    return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : "";
  };
  const updateDate = (field: "start" | "due", value: string) => {
    if (!task) return;
    const next = {...task, [field]:value || null};
    const startDay = dateValue(next.start), dueDay = dateValue(next.due);
    if (startDay && dueDay && startDay > dueDay) {
      setDateError("截止日期不能早于开始日期。"); return;
    }
    setDateError(""); change({task:next});
  };

  return <>
    <section className="mi-heading"><small>{multiple ? tr("已选中 {count} 个主题").replace("{count}", String(selectedTopics.length)) : tr(root ? "中心主题" : "主题")}</small><strong>{topic.title || tr("未命名主题")}</strong>
      {automatic.error && <AutomaticColorError error={automatic.error} retry={automatic.retry}/>}
    </section>
    <Section title="快捷样式"><div className="mi-quick">
      {quickStyles.map(p=><button key={p.id} data-preset={p.id} aria-pressed={styles.every(style=>style.quickStyle === p.id)} onClick={()=>styleChange({...p.patch,quickStyle:p.id})}>{tr(p.label)}</button>)}
      <button aria-pressed={styles.every(style=>!style.quickStyle)} onClick={()=>styleChange(clearQuickStylePatch)}>{tr("默认")}</button>
    </div></Section>
    <Section title="形状"><ShapeGrid shape={mixedShape ? "" : shape} onChange={shape=>styleChange({shape})}/>
      {mixedShape && <small>{tr("多种形状")}</small>}
      <ColorRow title="填充" value={s.fill} {...colorState("fill")} paletteSwatches={paletteSwatches} onChange={fill=>styleChange({fill})}/>
      <Row title="不透明度"><Menu label="填充不透明度" value={s.fillOpacity} mixed={mixed("fillOpacity")} options={opacity} onChange={v=>styleChange({fillOpacity:optionalNumber(v)})}/></Row>
      <ColorRow title="边框" value={s.border} {...colorState("border")} paletteSwatches={paletteSwatches} onChange={border=>styleChange({border})}/>
      <Row title="线宽"><Menu label="边框线宽" value={s.borderWidth} mixed={mixed("borderWidth")} options={numeric([0,...lengths]," pt")} onChange={v=>styleChange({borderWidth:optionalNumber(v)})}/></Row>
      <Row title="线型"><Menu label="边框线型" value={s.borderDash} mixed={mixed("borderDash")} options={patterns} onChange={v=>styleChange({borderDash:v || null})}/></Row>
      {!multiple && <>
        <div className="mi-width-toggle">
          <Toggle label="固定宽度" checked={s.fixedWidth != null} onChange={checked=>styleChange({fixedWidth:checked ? 220 : null})}/>
          {s.fixedWidth != null && <button type="button" className="mi-auto-width" onClick={()=>styleChange({fixedWidth:null})}>{tr("自动")}</button>}
        </div>
        {s.fixedWidth != null && <div className="mi-width-step" role="group" aria-label={tr("主题宽度")}>
          <span aria-live="polite">{width} pt</span>
          <button type="button" aria-label={tr("主题宽度")+" −10 pt"} disabled={width<=60} onClick={()=>stepWidth(-10)}>−</button>
          <button type="button" aria-label={tr("主题宽度")+" +10 pt"} disabled={width>=800} onClick={()=>stepWidth(10)}>+</button>
        </div>}
      </>}
    </Section>
    <Section title="文字"><div className="mi-font">
      <Menu label="字体" value={s.fontName} mixed={mixed("fontName")} options={fonts} onChange={v=>styleChange({fontName:v || null})}/>
      <Menu label="字号" value={s.fontSize} mixed={mixed("fontSize")} options={numeric([8,9,10,11,12,13,14,15,16,18,20,22,24,28,32,36,48,64,72])} onChange={v=>styleChange({fontSize:optionalNumber(v)})}/>
    </div>
      <Row title="字重"><Menu label="字重" value={s.fontWeight} mixed={mixed("fontWeight")} options={weights} onChange={v=>styleChange({fontWeight:v || null})}/></Row>
      <div className="mi-traits">{traits.map(([key,label,Icon])=>{
        const active=styles.every(style=>Boolean(style[key])), partial=styles.some(style=>Boolean(style[key]))&&!active;
        return <button key={key} aria-label={tr(label)} title={tr(label)} aria-pressed={partial ? "mixed" : active} onClick={()=>styleChange({[key]:!active})}><Icon size={16} strokeWidth={1.65}/></button>;
      })}</div>
      <Row title="对齐"><div className="mi-inline">{alignments.map(([key,label,Icon])=><button key={key} aria-label={tr(label)} title={tr(label)} aria-pressed={styles.every(style=>displayAlignment(style.textAlignment) === key)} onClick={()=>styleChange({textAlignment:key})}><Icon size={15} strokeWidth={1.6}/></button>)}</div></Row>
      <Row title="大小写"><div className="mi-inline">{cases.map(([key,text,label])=><button key={key} aria-label={tr(label)} title={tr(label)} aria-pressed={styles.every(style=>(style.textCase || "") === key)} onClick={()=>styleChange({textCase:key || null})}>{text}</button>)}</div></Row>
      <ColorRow title="文字颜色" value={s.textColor} {...colorState("textColor")} paletteSwatches={paletteSwatches} onChange={textColor=>styleChange({textColor})}/>
    </Section>
    <Section title="分支"><div className="mi-lines">{[["curve","曲线","M4 17C20 17 20 5 36 5",4,17,36,5],["straight","直线","M4 17 36 5",4,17,36,5],["elbow","折线","M4 17h16V5h16",4,17,36,5]].map(([key,label,d,x1,y1,x2,y2])=>
      <button key={key as string} aria-pressed={styles.every(style=>displayBranch(style.lineStyle) === key)} onClick={()=>styleChange({lineStyle:key as string})}>
        <svg width="36" height="20" viewBox="0 0 40 22" aria-hidden="true">
          <path d={d as string} stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" fill="none"/>
          <circle cx={x1 as number} cy={y1 as number} r="1.7" fill="currentColor"/>
          <circle cx={x2 as number} cy={y2 as number} r="1.7" fill="currentColor"/>
        </svg>
        <span>{tr(label as string)}</span>
      </button>)}</div>
      <ColorRow title="分支颜色" value={s.branchColor} {...colorState("branchColor")} paletteSwatches={paletteSwatches} onChange={branchColor=>styleChange({branchColor})}/>
      <Row title="线型"><Menu label="分支线型" value={s.branchDash === "solid" ? "" : s.branchDash} mixed={mixed("branchDash")} options={branchPatterns} onChange={v=>styleChange({branchDash:v || null})}/></Row>
      <Row title="线宽"><Menu label="分支线宽" value={s.lineWidth} mixed={mixed("lineWidth")} options={numeric(lengths," pt",false)} onChange={v=>styleChange({lineWidth:Number(v)})}/></Row>
      <Toggle label="渐细分支" checked={styles.every(style=>style.tapered)} mixed={mixed("tapered")} disabled={!supportsTapered} onChange={tapered=>styleChange({tapered})}/>
      <Toggle label="手绘风格" checked={styles.every(style=>style.handDrawn)} mixed={mixed("handDrawn")} onChange={handDrawn=>styleChange({handDrawn})}/>
    </Section>
    <details className="mi-group"><summary>{tr("详情")}</summary>
      {multiple ? <small>{tr("选中单个主题以编辑内容，样式控件将应用到全部已选主题。")}</small> : <><TextField label="标题" value={topic.title} onCommit={v=>change({title:v.trim()})} required/>
      <TextField label="标签" value={topic.labels.join("，")} onCommit={v=>change({labels:list(v)})}/>
      <TextField label="标记" value={topic.markers.join("，")} onCommit={v=>change({markers:list(v)})}/>
      <TextField label="链接" value={topic.link ?? ""} onCommit={v=>change({link:v.trim() || null})}/>
      <TextField label="公式" value={topic.equation ?? ""} onCommit={v=>change({equation:v || null})}/>
      <TextField label="批注框" value={topic.callout ?? ""} onCommit={v=>change({callout:v || null})}/>
      <TextField label="备注" multiline value={topic.notes} onCommit={notes=>change({notes})}/></>}
    </details>
    {!multiple && <Section title="任务"><Toggle label="启用任务" checked={Boolean(task)} onChange={enabled=>change({task:enabled ? {assignee:"",progress:0} : null})}/>
      {task && <><TextField label="负责人" value={task.assignee} onCommit={assignee=>change({task:{...task,assignee}})}/>
        <Row title="进度"><Menu label="任务进度" value={progress} options={numeric([...new Set([...Array.from({length:11},(_,i)=>i*10),progress])].sort((a,b)=>a-b),"%",false)} onChange={v=>changeProgress(Number(v))}/></Row>
        <Row title="开始日期"><input type="date" aria-label={tr("开始日期")} max={dateValue(task.due) || undefined} value={dateValue(task.start)} onChange={e=>updateDate("start",e.currentTarget.value)}/></Row>
        <Row title="截止日期"><input type="date" aria-label={tr("截止日期")} min={dateValue(task.start) || undefined} value={dateValue(task.due)} onChange={e=>updateDate("due",e.currentTarget.value)}/></Row>
        {dateError && <p role="alert">{tr(dateError)}</p>}</>}
    </Section>}
    <div className="mi-actions mi-pair">
      <button onClick={()=>setCopiedStyle({...s})}><Copy size={13} strokeWidth={1.6} aria-hidden="true"/>{tr("复制样式")}</button>
      <button disabled={!copiedStyle} onClick={()=>{if(copiedStyle)replaceStyle({...copiedStyle});}}><ClipboardPaste size={13} strokeWidth={1.6} aria-hidden="true"/>{tr("粘贴样式")}</button>
      <button className="mi-wide" onClick={setLevelStyle}>{tr("更新同级样式")}</button>
      <button className="mi-wide mi-reset-style" onClick={()=>replaceStyle({...defaultStyle})}><RotateCcw size={13} strokeWidth={1.6} aria-hidden="true"/>{tr("重置样式")}</button>
    </div>
  </>;
}

export function FormatInspector({initialTab="style",sheet,darkAdaptationRequested,layout,selectedTopics,selectedAnnotation,onUpdateAnnotation,onDeleteAnnotation,floating,onSetStructure,onUpdateSheet,onUpdateTopics,onUpdateTopicStyles,onFitMap}: Props) {
  const tr = useInspectorText();
  const catalog = useNativeThemeCatalog();
  const activePalette = themeFor(catalog.themes, sheet.theme);
  const paletteSwatches = activePalette
    ? [activePalette.rootFill, activePalette.lightCanvasBg ?? "#FFFFFF", ...(activePalette.rainbow ?? [])]
    : undefined;
  const selectedTopic = selectedTopics.find(topic => topic.id === sheet.root.id) ?? selectedTopics[0];
  const topics=useMemo(()=>new Map(entries(sheet).map(({topic})=>[topic.id,topic])),[sheet]);
  const annotation=selectedAnnotation&&annotationExists(sheet,topics,selectedAnnotation)?selectedAnnotation:null;
  const selectedIds=useMemo(()=>selectedTopics.map(topic=>topic.id),[selectedTopics]);
  const branches=useMemo(()=>selectedTopics.filter(topic=>topic.id!==sheet.root.id),[selectedTopics,sheet.root.id]);
  const selection=useMemo(()=>JSON.stringify([sheet.id,selectedTopics.map(topic=>topic.id).sort(),annotation?.kind,annotation?.id]),[sheet.id,selectedTopics,annotation?.kind,annotation?.id]);
  const previousSelection=useRef(selection);
  const [tab,setTab] = useState<Tab>(initialTab==="theme" || (initialTab==="style" && !selectedTopic && !annotation)?"map":initialTab);
  const [themesOnly,setThemesOnly]=useState(initialTab==="theme");
  const [branchScope,setBranchScope] = useState(false);
  const [copied,setCopied] = useState<TopicStyle | null>(null);
  const skeletons = useAexusStore(state=>state.skeletons);
  useLayoutEffect(()=>{
    if(previousSelection.current===selection)return;
    previousSelection.current=selection;
    setThemesOnly(false);
    setBranchScope(false);
    setTab(selectedTopic||annotation?"style":"map");
  },[selection,selectedTopic,annotation]);
  const choose = (next: Tab) => {
    setThemesOnly(false);
    if (next === "structure" && tab !== "structure") setBranchScope(tab==="style" && branches.length>0);
    setTab(next);
  };
  return <aside className="mi-panel" data-placement={floating?"floating":"inline"} data-map-inspector={themesOnly?"theme":tab} aria-label={tr("格式检查器")} onPointerDown={e=>e.stopPropagation()} onDoubleClick={e=>e.stopPropagation()}>
    <div className="mi-header"><div className="mi-tabs" aria-label={tr("检查器页面")}>
      {([["style","样式"],["map","导图"],["structure","结构"]] as const).map(([id,label])=>{
        const disabled=id==="style"&&!selectedTopic&&!annotation;
        return <button key={id} data-control-id={"inspector.tab."+(id==="structure"?"skeleton":id)}
          disabled={disabled} title={tr(disabled?"选择一个主题以编辑样式":label)}
          aria-pressed={tab===id} onClick={()=>choose(id)}>{tr(label)}</button>;
      })}
    </div></div>
    <div className="mi-scroll" key={sheet.id+"/"+tab}>
      {tab === "style" && annotation && onUpdateAnnotation && <AnnotationInspector key={selection} annotation={annotation} sheet={sheet} topics={topics} layout={layout} paletteSwatches={paletteSwatches} onChange={onUpdateAnnotation} onDelete={onDeleteAnnotation}/>}
      {tab === "style" && !annotation && selectedTopic && <TopicSettings key={selection} sheet={sheet} topic={selectedTopic} selectedTopics={selectedTopics} darkAdaptationRequested={darkAdaptationRequested} copiedStyle={copied} setCopiedStyle={setCopied} updateSheet={onUpdateSheet} paletteSwatches={paletteSwatches}
        change={patch=>onUpdateTopics([selectedTopic.id],patch)} styleChange={patch=>onUpdateTopicStyles(selectedIds,patch)}
        replaceStyle={style=>onUpdateTopics(selectedIds,{style})}/>}
      {tab === "style" && !annotation && !selectedTopic && <div className="mi-empty-hint"><p>{tr("在画布中选择主题或批注以编辑样式。")}</p></div>}
      {tab === "map" && <MapSettings sheet={sheet} update={onUpdateSheet} catalog={catalog} themesOnly={themesOnly} onFitMap={onFitMap}/>}
      {tab === "structure" && <StructureSettings sheet={sheet} branches={branches} skeletons={skeletons} branch={branchScope}
        setBranch={setBranchScope} setStructure={onSetStructure}/>}
    </div>
  </aside>;
}
