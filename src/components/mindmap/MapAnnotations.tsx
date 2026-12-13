import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { ArrowLeftRight, Braces, GitMerge, Plus, Search, SquareDashed, Trash2, X } from "lucide-react";
import type { Boundary, Relationship, Sheet, Summary } from "../../types/aexus";
import { useText } from "../../store/i18n";
import { entries, fixedBoundaryRect } from "./workbookEditing";
import "./MapAnnotations.css";

type Group = "boundaries" | "summaries" | "relationships";
type Rel = Relationship & { lineShape?: string | null };
interface Props {
  sheet: Sheet;
  selectedIds: string[];
  initialGroup?: Group;
  initialItemId?: string | null;
  onEdit(mutate: (sheet: Sheet) => void): void;
  onClose(): void;
}
type Choice = readonly [string, string, string];

const patterns: Choice[] = [["solid","实线","Solid"],["dashed","虚线","Dashed"],["dotted","点线","Dotted"]];
const arrows: Choice[] = [["none","无","None"],["arrow","箭头","Arrow"],["dot","圆点","Dot"],["diamond","菱形","Diamond"]];
const shapes: Choice[] = [["rounded","圆角","Rounded"],["rectangle","矩形","Rectangle"],["wave","波浪","Wave"],["scallop","扇贝","Scallop"],["tension","张力","Tension"]];
const rectKey = "aexus.margin.frameRect";
const rectangleFields = [["x","横坐标","X"],["y","纵坐标","Y"],["width","矩形宽度","Frame width"],["height","矩形高度","Frame height"]] as const;
const braces: Choice[] = [["curly","花括号","Curly"],["square","方括号","Square"],["round","圆括号","Round"],["angled","折角括号","Angled"]];

function Field({label, children}: {label: string; children: ReactNode}) {
  return <label className="ma-field"><span>{label}</span>{children}</label>;
}

function Options({value, onChange, choices}: {value: string; onChange(value: string): void; choices: Choice[]}) {
  const t = useText();
  return <select value={value} onChange={event => onChange(event.target.value)}>
    {!choices.some(([key]) => key === value) && <option value={value}>{value}</option>}
    {choices.map(([key, zh, en]) => <option key={key} value={key}>{t(zh,en)}</option>)}
  </select>;
}

function colorParts(css: string): [string, number] {
  const hex = /^#([a-f\d]{6})([a-f\d]{2})?$/i.exec(css);
  if (hex) return ["#" + hex[1], hex[2] ? parseInt(hex[2], 16) / 255 : 1];
  const rgba = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)$/i.exec(css);
  if (rgba) return ["#" + rgba.slice(1,4).map(n => Number(n).toString(16).padStart(2, "0")).join(""), Number(rgba[4] ?? 1)];
  return ["#609ceb", 1];
}

function ColorField({label, color, change, alpha = false}: {label: string; color: string; change(value:string): void; alpha?: boolean}) {
  const [hex, opacity] = colorParts(color);
  const t = useText();
  const withOpacity = (v: string, a: number) => alpha ? v + Math.round(a * 255).toString(16).padStart(2, "0") : v;
  return <>
    <Field label={label}><input type="color" value={hex} onChange={e => change(withOpacity(e.target.value, opacity))}/></Field>
    {alpha && <Field label={t("填充不透明度","Fill opacity")}><span className="ma-range">
      <input type="range" min="0" max="100" value={Math.round(opacity * 100)} onChange={e => change(withOpacity(hex, Number(e.target.value)/100))}/>
      {Math.round(opacity * 100)}%
    </span></Field>}
  </>;
}

interface FormProps extends Props { group: Group; itemId: string | null; onSaved(id: string | null): void }
function AnnotationForm({sheet, group, itemId, selectedIds, onEdit, onSaved}: FormProps) {
  const t = useText();
  const nodes = useMemo(() => entries(sheet), [sheet]);
  const boundary = group === "boundaries" ? sheet.boundaries.find(item => item.id === itemId) : undefined;
  const summary = group === "summaries" ? sheet.summaries.find(item => item.id === itemId) : undefined;
  const relationship: Rel | undefined = group === "relationships" ? sheet.relationships.find(item => item.id === itemId) : undefined;
  const item = boundary ?? summary ?? relationship;
  const isRel = group === "relationships";
  const isBoundary = group === "boundaries";
  const groupName = isRel ? t("联系","Relationship") : isBoundary ? t("外框","Boundary") : t("概要","Summary");
  const members = boundary?.topics ?? summary?.topics ?? selectedIds.filter(id => nodes.some(n => n.topic.id === id));
  const savedRect = boundary ? fixedBoundaryRect(boundary) : undefined;
  const rect = savedRect ?? {x:100,y:100,width:420,height:260};
  const initial = useRef({
    title: item?.title ?? groupName,
    topics: members,
    fixed: !!savedRect || (isBoundary && !itemId && !members.length),
    rectangle: {x:String(rect.x),y:String(rect.y),width:String(rect.width),height:String(rect.height)},
    source: relationship?.source ?? selectedIds[0] ?? nodes[0]?.topic.id ?? "",
    target: relationship?.target ?? selectedIds[1] ?? nodes.find(n => n.topic.id !== (selectedIds[0] ?? nodes[0]?.topic.id))?.topic.id ?? "",
    pattern: boundary?.lineStyle ?? relationship?.lineStyle ?? "dashed",
    width: boundary?.borderWidth ?? relationship?.lineWidth ?? (isBoundary ? 1.4 : 1.6),
    color: boundary?.borderColor ?? relationship?.lineColor ?? summary?.lineColor ?? (isRel ? "#E06C75" : "#609CEB"),
    fill: boundary?.fillColor ?? "#609ceb14",
    shape: isBoundary ? boundary?.shape ?? "rounded" : summary?.braceShape ?? "curly",
    lineShape: relationship?.lineShape === "curved" ? "curve" : relationship?.lineShape ?? "curve",
    start: relationship?.startArrow ?? "none", end: relationship?.endArrow ?? "arrow"
  });
  const [form, setForm] = useState(initial.current);
  const [query, setQuery] = useState("");
  const [resetControls, setResetControls] = useState(false);
  function set<K extends keyof typeof form>(key: K, val: typeof form[K]) {
    setForm(old => ({...old, [key]: val}));
  }
  function dirty(key: keyof typeof form) { return itemId === null || form[key] !== initial.current[key]; }
  const known = new Set(nodes.map(n => n.topic.id));
  const box = {x:Number(form.rectangle.x),y:Number(form.rectangle.y),width:Number(form.rectangle.width),height:Number(form.rectangle.height)};
  const validBox = rectangleFields.every(([key]) => !!form.rectangle[key].trim() && Number.isFinite(box[key])) && box.width > 0 && box.height > 0;
  const hasMember = form.topics.some(id => known.has(id));
  const valid = (!itemId || !!item) && (isRel ? known.has(form.source) && known.has(form.target) && form.source !== form.target
    : isBoundary && form.fixed ? validBox : hasMember);
  function save() {
    if (!valid) return;
    const id = itemId ?? crypto.randomUUID();
    onEdit(draft => {
      if (isRel) {
        let rel: Rel | undefined = draft.relationships.find(x => x.id === id);
        if (!rel) {
          if (itemId) return;
          rel = {id, title: form.title, source: form.source, target: form.target};
          draft.relationships.push(rel);
        }
        if (dirty("source")) rel.source = form.source;
        if (dirty("target")) rel.target = form.target;
        if (dirty("pattern")) rel.lineStyle = form.pattern;
        if (dirty("lineShape")) rel.lineShape = form.lineShape;
        if (dirty("width")) rel.lineWidth = form.width;
        if (dirty("color")) rel.lineColor = form.color;
        if (dirty("start")) rel.startArrow = form.start;
        if (dirty("end")) rel.endArrow = form.end;
        if (resetControls || dirty("source") || dirty("target")) { rel.control1 = null; rel.control2 = null; }
        if (dirty("title")) rel.title = form.title;
      } else if (isBoundary) {
        let b: Boundary | undefined = draft.boundaries.find(x => x.id === id);
        if (!b) {
          if (itemId) return;
          b = {id, title: form.title, topics: form.topics.slice()};
          draft.boundaries.push(b);
        }
        if (dirty("title")) b.title = form.title;
        if (dirty("topics")) b.topics = form.topics.slice();
        if (dirty("shape")) b.shape = form.shape;
        if (dirty("pattern")) b.lineStyle = form.pattern;
        if (dirty("width")) b.borderWidth = form.width;
        if (dirty("color")) b.borderColor = form.color;
        if (dirty("fill")) b.fillColor = form.fill;
        if (form.fixed && (dirty("fixed") || dirty("rectangle"))) Object.assign(b,{[rectKey]:box});
        else if (!form.fixed && dirty("fixed")) Reflect.deleteProperty(b,rectKey);
      } else {
        let s: Summary | undefined = draft.summaries.find(x => x.id === id);
        if (!s) {
          if (itemId) return;
          s = {id, title: form.title, topics: form.topics.slice()};
          draft.summaries.push(s);
        }
        if (dirty("title")) s.title = form.title;
        if (dirty("topics")) s.topics = form.topics.slice();
        if (dirty("shape")) s.braceShape = form.shape;
        if (dirty("color")) s.lineColor = form.color;
      }
    });
    onSaved(id);
  }

  const topicOption = (other: string) => nodes.map(({topic,depth}) => <option key={topic.id}
    value={topic.id} disabled={topic.id === other}>{"　".repeat(Math.min(5,depth))}{topic.title || t("无标题主题","Untitled topic")}</option>);
  return <form className="ma-form" onSubmit={e => { e.preventDefault(); save(); }}>
    <div className="ma-body">
      <Field label={t("标题","Title")}><input type="text" value={form.title} onChange={e => set("title", e.target.value)}/></Field>
      {isRel ? <>
        <Field label={t("起点","From")}><select value={form.source} onChange={e => set("source",e.target.value)}>{topicOption(form.target)}</select></Field>
        <Field label={t("终点","To")}><select value={form.target} onChange={e => set("target",e.target.value)}>{topicOption(form.source)}</select></Field>
        <button type="button" className="ma-swap" disabled={!known.has(form.source) || !known.has(form.target)} onClick={() =>
          setForm(old => ({...old, source: old.target, target: old.source}))}><ArrowLeftRight size={13}/>{t("交换起点和终点","Reverse direction")}</button>
        {nodes.length < 2 && <p>{t("联系需要两个不同的主题。","A relationship needs two different topics.")}</p>}
        <Field label={t("线形","Shape")}><Options value={form.lineShape} onChange={v => set("lineShape",v)} choices={[["curve","曲线","Curve"],["straight","直线","Straight"]]}/></Field>
      </> : <fieldset className="ma-members">
        <legend>{t("包含主题","Included topics")} · {form.topics.length}</legend>
        <label className="ma-search"><Search size={13}/><input aria-label={t("查找主题","Find topic")} value={query} onChange={e => setQuery(e.target.value)} placeholder={t("查找主题","Find topic")}/></label>
        <div className="ma-tree">{nodes.filter(({topic}) => topic.title.toLowerCase().includes(query.trim().toLowerCase())).map(({topic,depth}) =>
          <label key={topic.id} style={{paddingInlineStart:Math.min(6,depth)*10+3}}>
            <input type="checkbox" checked={form.topics.includes(topic.id)} onChange={e => set("topics",
              e.target.checked ? [...form.topics, topic.id] : form.topics.filter(id => id !== topic.id))}/>
            <span>{topic.title || t("无标题主题","Untitled topic")}</span>
          </label>)}</div>
      </fieldset>}
      {isBoundary && <>
        <Field label={t("固定位置和尺寸","Fixed position and size")}><input type="checkbox" checked={form.fixed} onChange={e=>set("fixed",e.target.checked)}/></Field>
        {form.fixed && rectangleFields.map(([key,zh,en])=><Field key={key} label={t(zh,en)}>
          <input type="number" step="any" required value={form.rectangle[key]}
            onChange={e=>set("rectangle",{...form.rectangle,[key]:e.target.value})}/>
        </Field>)}
        {form.fixed && !validBox && <p role="alert">{t("请输入有效坐标，矩形宽度和高度必须大于零。","Enter finite coordinates and positive frame dimensions.")}</p>}
      </>}
      {!isRel && <Field label={isBoundary ? t("形状","Shape") : t("括号","Brace")}><Options value={form.shape}
        onChange={v => set("shape",v)} choices={isBoundary ? shapes : braces}/></Field>}
      {(isRel || isBoundary) && <>
        <Field label={t("线型","Pattern")}><Options value={form.pattern} onChange={v => set("pattern",v)} choices={patterns}/></Field>
        <Field label={t("线宽","Width")}><input type="number" min="0.25" max="32" step="any" required value={form.width}
          onChange={e => set("width",e.target.valueAsNumber || 0)}/></Field>
      </>}
      <ColorField label={isBoundary ? t("边框颜色","Border color") : t("线条颜色","Line color")} color={form.color} change={v => set("color",v)}/>
      {isBoundary && <ColorField alpha label={t("填充","Fill")} color={form.fill} change={v => set("fill",v)}/>}
      {isRel && <>
        <Field label={t("起点箭头","Start arrow")}><Options value={form.start} onChange={v => set("start",v)} choices={arrows}/></Field>
        <Field label={t("终点箭头","End arrow")}><Options value={form.end} onChange={v => set("end",v)} choices={arrows}/></Field>
        {(relationship?.control1 || relationship?.control2) && <label className="ma-reset"><input type="checkbox" checked={resetControls} onChange={e => setResetControls(e.target.checked)}/>{t("重置控制点","Reset control points")}</label>}
      </>}
    </div>
    <footer>
      {itemId && <button type="button" className="ma-delete" onClick={() => {
        onEdit(draft => { const list = draft[group]; const ix = list.findIndex(x => x.id === itemId); if (ix >= 0) list.splice(ix,1); });
        onSaved(null);
      }}><Trash2 size={13}/>{t("删除","Delete")}</button>}
      <button type="submit" className="ma-save" disabled={!valid || (!!itemId && form === initial.current && !resetControls)}>
        {itemId ? t("保存","Save") : t("创建","Create")}
      </button>
    </footer>
  </form>;
}

export function MapAnnotations(props: Props) {
  const t = useText();
  const dialog = useRef<HTMLDialogElement>(null);
  const [group, setGroup] = useState<Group>(props.initialGroup ?? "boundaries");
  const [itemId, setItemId] = useState<string | null>(props.initialItemId ?? null);
  const [revision, setRevision] = useState(0);
  useEffect(() => { setGroup(props.initialGroup ?? "boundaries"); setItemId(props.initialItemId ?? null); }, [props.initialGroup, props.initialItemId]);
  const groupLabels = { boundaries:t("外框","Boundaries"), summaries:t("概要","Summaries"), relationships:t("联系","Relationships") };
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => { if (element?.open) element.close(); };
  }, []);
  return <dialog ref={dialog} role="dialog" className="ma-dialog" data-map-annotation={group} aria-label={t("外框、概要与联系","Boundaries, summaries and relationships")}
    onKeyDown={e => { if (e.key === "Escape" && (e.nativeEvent.isComposing || e.keyCode === 229)) { e.preventDefault(); e.stopPropagation(); } }}
    onCancel={e => { e.preventDefault(); props.onClose(); }}
    onClick={e => { if (e.target === dialog.current) {
      const box = e.currentTarget.getBoundingClientRect();
      if (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom) props.onClose();
    }}}>
    <header><h2>{t("外框、概要与联系","Boundaries, summaries and relationships")}</h2>
      <button type="button" aria-label={t("关闭","Close")} onClick={props.onClose}><X size={16}/></button></header>
    <nav aria-label={t("标注类型","Annotation type")}>{(["boundaries","summaries","relationships"] as const).map(kind => {
      const Icon = kind === "boundaries" ? SquareDashed : kind === "summaries" ? Braces : GitMerge;
      return <button type="button" key={kind} aria-pressed={group === kind} onClick={() => {setGroup(kind); setItemId(null);}}>
        <Icon size={14}/>{groupLabels[kind]}</button>;
    })}</nav>
    <div className="ma-layout">
      <aside>
        <button type="button" className="ma-new" aria-pressed={!itemId} onClick={() => {setItemId(null); setRevision(n => n+1);}}><Plus size={13}/>{t("新建","New")}</button>
        {props.sheet[group].map(item => <button type="button" key={item.id} aria-pressed={itemId === item.id} title={item.title}
          onClick={() => setItemId(item.id)}>{item.title || t("无标题","Untitled")}</button>)}
      </aside>
      <AnnotationForm key={[props.sheet.id,group,itemId,revision].join(":")} {...props} itemId={itemId} group={group}
        onSaved={id => {setItemId(id); setRevision(n => n+1);}}/>
    </div>
  </dialog>;
}
