import { useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { AlertCircle, BookOpenText, CalendarDays, Eye, Image as ImageIcon, Link as LinkIcon, Palette, Sigma, SquareDashed, StickyNote, X } from "lucide-react";
import { open as chooseFile } from "@tauri-apps/plugin-dialog";
import { open as openExternal } from "@tauri-apps/plugin-shell";
import katex from "katex";
import { api } from "../../api/tauri";
import { useText } from "../../store/i18n";
import { useAexusStore } from "../../store/useAexusStore";
import type { TaskInfo, Topic, Workbook } from "../../types/aexus";
import { entries } from "./workbookEditing";
import { canonical, decodeFile, Glyph, imageURL, markerGroups, markerLabel, NotesPreview, toggleMarker } from "./TopicDetailPanel";
import { TopicBoundaryDetails } from "./TopicBoundaryDetails";
import { taskProgressPercent } from "./TaskProgressValue";
import { createTopicDetailsDraft, resolveTopicDetailsLink, topicDetailsInvalidTaskDates, topicDetailsTaskProgress,
  type TopicDetailsDraft, type TopicDetailsSource, type TopicDetailsTab } from "./TopicDetailsDraft";
import "katex/dist/katex.min.css";
import "./TopicDetailsSheet.css";

export { applyTopicDetailsDraft } from "./TopicDetailsDraft";

export interface TopicDetailsSheetProps {
  source: Readonly<TopicDetailsSource>;
  initialTab: TopicDetailsTab;
  workbook: Workbook;
  onApply(draft: TopicDetailsDraft): boolean | Promise<boolean>;
  onClose(): void;
  onTabChange?(tab: TopicDetailsTab): void;
  registerFlush?(fn: (() => Promise<boolean>) | null): void;
}
const tabs = [
  ["notes", "备注", "Notes", StickyNote], ["markers", "图标", "Markers", Palette],
  ["links", "链接", "Links", LinkIcon], ["task", "任务", "Task", CalendarDays],
  ["media", "媒体", "Media", ImageIcon], ["boundaries", "外框", "Boundaries", SquareDashed],
] as const;
const emptyTask = (): TaskInfo => ({ progress: 0, assignee: "" });
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
function findSource(book: Workbook, source: TopicDetailsSource): Topic | undefined {
  const sheet = book.sheets.find(item => item.id === source.sheetID);
  return sheet ? entries(sheet).find(row => row.topic.id === source.topicID)?.topic : undefined;
}
function externalURL(value: string): string | null {
  const raw = value.trim();
  if (!raw || /^xmind:/i.test(raw)) return null;
  try {
    const url = new URL(raw);
    if (["http:", "https:"].includes(url.protocol)) return url.hostname ? url.href : null;
    if (["file:", "mailto:"].includes(url.protocol)) return url.pathname ? url.href : null;
  } catch { /* An incomplete draft stays editable. */ }
  return null;
}
function localDate(): string {
  const date = new Date();
  return date.getFullYear() + "-" + String(date.getMonth() + 1).padStart(2, "0") + "-" + String(date.getDate()).padStart(2, "0");
}
function imageIdentity(topic: Topic, resources: Workbook["resources"]) {
  return JSON.stringify(topic.image) + "\n" + (topic.image === null ? "" : imageURL(topic, resources));
}
function imageDisplaySize(draft: TopicDetailsDraft, decoded: { width: number; height: number } | null) {
  const object = (value: unknown): Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const dimension = (value: unknown) => {
    const number = typeof value === "number" ? value : typeof value === "string" ? Number(value.trim().replace(/(?:px|pt)$/i, "").trim()) : NaN;
    return Number.isFinite(number) && number > 0 ? number : undefined;
  };
  const raw: Record<string, unknown> = draft.imageWasEdited ? {} : { ...object(draft.originalTopic.image), ...object(draft.originalTopic.extras.image) };
  const width = dimension(raw.width), height = dimension(raw.height), intrinsic = draft.imageIntrinsicSize ?? decoded;
  let size = { width: 160, height: 100 };
  if (width && height) size = { width, height };
  else if (intrinsic && intrinsic.width > 0 && intrinsic.height > 0) {
    const ratio = intrinsic.width / intrinsic.height;
    if (width) size = { width, height: width / ratio };
    else if (height) size = { width: height * ratio, height };
    else {
      const scale = Math.min(1, 160 / intrinsic.width, 120 / intrinsic.height);
      size = { width: intrinsic.width * scale, height: intrinsic.height * scale };
    }
  } else if (width) size = { width, height: width * .625 };
  else if (height) size = { width: height * 1.6, height };
  // TopicMedia.swift: the displayed long edge is bounded to 24...2048 points.
  const ratio = size.width / size.height;
  if (!Number.isFinite(ratio) || ratio <= 0) return { width: 160, height: 100 };
  const edge = Math.min(2048, Math.max(24, Math.max(size.width, size.height)));
  const result = ratio >= 1 ? { width: edge, height: edge / ratio } : { width: edge * ratio, height: edge };
  return Number.isFinite(result.width) && Number.isFinite(result.height) && result.width > 0 && result.height > 0 ? result : { width: 160, height: 100 };
}
function imageByteLabel(source: string): string {
  const encoded = source.slice(source.indexOf(",") + 1).replace(/\s/g, "");
  const bytes = Math.max(0, Math.floor(encoded.length * 3 / 4) - (encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0));
  const units = ["B", "KB", "MB", "GB"], unit = bytes ? Math.min(3, Math.floor(Math.log(bytes) / Math.log(1000))) : 0;
  return new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(bytes / 1000 ** unit) + " " + units[unit];
}

function changed(draft: TopicDetailsDraft): boolean {
  const current = draft.topic, original = draft.originalTopic;
  return current.title !== original.title || current.notes !== original.notes
    || draft.labelsText !== original.labels.join(", ") || JSON.stringify(current.markers) !== JSON.stringify(original.markers)
    || (current.link ?? "") !== (original.link ?? "") || (current.equation ?? "") !== (original.equation ?? "")
    || (current.callout ?? "") !== (original.callout ?? "") || JSON.stringify(current.task) !== JSON.stringify(original.task)
    || draft.imageWasEdited || draft.backlink || JSON.stringify(draft.boundaries) !== JSON.stringify(draft.originalBoundaries);
}

/** A fixed source owns this draft even when the workspace selection changes underneath the sheet. */
export function TopicDetailsSheet(props: TopicDetailsSheetProps) {
  return <DetailsSession key={JSON.stringify([props.source.sheetID, props.source.topicID])} {...props}/>;
}

function DetailsSession(props: TopicDetailsSheetProps) {
  const t = useText(), titleID = useId(), panelID = useId();
  const [draft, setDraft] = useState<TopicDetailsDraft | null>(() => {
    try { return createTopicDetailsDraft(props.workbook, props.source, props.initialTab); } catch { return null; }
  });
  const [tab, setTab] = useState(props.initialTab), [issue, setIssue] = useState("");
  const [custom, setCustom] = useState(""), [applying, setApplying] = useState(false);
  const [imageBusy, setImageBusy] = useState(false), [linkBusy, setLinkBusy] = useState(false);
  const [composing, setComposing] = useState(false), [failedImage, setFailedImage] = useState("");
  const [decodedSize, setDecodedSize] = useState<{ source: string; width: number; height: number } | null>(null);
  const dialog = useRef<HTMLDialogElement>(null), imageInput = useRef<HTMLInputElement>(null);
  const draftRef = useRef(draft), customRef = useRef(custom), latest = useRef(props);
  const alive = useRef(true), marked = useRef(false), applyingRef = useRef(false);
  const imageRequest = useRef(0), linkRequest = useRef(0), linkPending = useRef(false), imeCancel = useRef(false);
  const initialImage = useRef(draft?.topic.image === null || !draft ? "" : imageURL(draft.topic, props.workbook.resources));
  latest.current = props;
  const groups = useMemo(() => props.workbook.sheets.map(sheet => ({ sheet, topics: entries(sheet).map(row => row.topic) })), [props.workbook]);
  const sourceSheet = groups.find(group => group.sheet.id === props.source.sheetID);
  const liveTopic = sourceSheet?.topics.find(topic => topic.id === props.source.topicID);
  const validSource = !!draft && !!liveTopic;
  const invalidDates = !!draft && topicDetailsInvalidTaskDates(props.workbook, draft);
  const locked = applying || imageBusy || linkBusy;
  const dirty = !!draft && changed(draft) || !!custom.trim() || composing;

  useLayoutEffect(() => {
    const node = dialog.current, previous = document.activeElement;
    alive.current = true;
    if (node && !node.open) node.showModal();
    return () => {
      alive.current = false; imageRequest.current++; linkRequest.current++;
      if (node?.open) node.close();
      if (previous instanceof HTMLElement && previous.isConnected && document.activeElement === document.body) previous.focus({ preventScroll: true });
    };
  }, []);

  function stage(transform: (value: TopicDetailsDraft) => TopicDetailsDraft) {
    if (!alive.current || applyingRef.current || !draftRef.current) return;
    const next = transform(draftRef.current); draftRef.current = next; setDraft(next);
  }
  function updateTopic(patch: Partial<Topic>) {
    stage(value => ({ ...value, topic: { ...value.topic, ...patch } }));
  }
  function inputCommitted(): boolean {
    if (marked.current || dialog.current?.querySelector('[data-composing="true"]')) return false;
    const active = document.activeElement;
    if (active instanceof HTMLElement && dialog.current?.contains(active)) active.blur();
    return !marked.current;
  }
  function close() {
    if (applyingRef.current) return;
    alive.current = false; imageRequest.current++; linkRequest.current++;
    if (dialog.current?.open) dialog.current.close();
    latest.current.onClose();
  }
  function selectTab(next: TopicDetailsTab): boolean {
    if (next === tab || applyingRef.current || !inputCommitted()) return false;
    setTab(next); setIssue(""); latest.current.onTabChange?.(next); return true;
  }
  function addCustom() {
    if (!inputCommitted()) return;
    const value = customRef.current.trim(); if (!value) return;
    updateTopic({ markers: toggleMarker(draftRef.current?.topic.markers ?? [], canonical(value)) });
    customRef.current = ""; setCustom("");
  }
  async function apply(revealTopicID: string | null = null): Promise<boolean> {
    if (applyingRef.current || imageBusy || linkPending.current || !inputCommitted()) return false;
    const current = draftRef.current, book = latest.current.workbook;
    if (!current || !findSource(book, current.source) || topicDetailsInvalidTaskDates(book, current)) return false;
    let next = current;
    const marker = customRef.current.trim();
    if (marker) next = { ...next, topic: { ...next.topic, markers: toggleMarker(next.topic.markers, canonical(marker)) } };
    if (revealTopicID && !book.sheets.some(sheet => entries(sheet).some(row => row.topic.id === revealTopicID))) return false;
    next = { ...next, revealTopicID };
    applyingRef.current = true; setApplying(true); setIssue("");
    try {
      const accepted = await latest.current.onApply(next);
      if (accepted && alive.current) { alive.current = false; if (dialog.current?.open) dialog.current.close(); latest.current.onClose(); return true; }
      return !!accepted;
    } catch (error) { if (alive.current) setIssue(message(error)); return false; }
    finally { if (alive.current) { applyingRef.current = false; setApplying(false); } }
  }
  const flushRef = useRef<() => Promise<boolean>>(async () => false);
  flushRef.current = async () => {
    if (!alive.current) return true;
    const current = draftRef.current;
    if (!current) { close(); return true; }
    const hasEdit = changed(current) || !!customRef.current.trim();
    if (!hasEdit) { close(); return true; }
    return apply();
  };
  useLayoutEffect(() => {
    latest.current.registerFlush?.(() => flushRef.current());
    return () => { latest.current.registerFlush?.(null); };
  }, []);
  function keys(event: KeyboardEvent<HTMLDialogElement>) {
    imeCancel.current = marked.current || event.nativeEvent.isComposing || event.keyCode === 229;
    if (imeCancel.current) { event.stopPropagation(); return; }
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); return; }
    if (event.key !== "Enter" || event.defaultPrevented || event.shiftKey || event.altKey) return;
    const target = event.target;
    if (target instanceof HTMLTextAreaElement || target instanceof HTMLButtonElement || target instanceof HTMLSelectElement) return;
    if (target === dialog.current?.querySelector("[data-custom-marker]")) {
      event.preventDefault(); event.stopPropagation(); addCustom(); return;
    }
    event.preventDefault(); event.stopPropagation(); void apply();
  }
  function setLink(link: string) {
    stage(value => ({ ...value, topic: { ...value.topic, link },
      backlink: resolveTopicDetailsLink(latest.current.workbook, link) === resolveTopicDetailsLink(latest.current.workbook, value.topic.link ?? "") ? value.backlink : false }));
  }
  function ownsLink(request: number, source: TopicDetailsSource, original: Topic["link"]): boolean {
    const current = draftRef.current;
    return alive.current && request === linkRequest.current && !!current &&
      current.source.sheetID === source.sheetID && current.source.topicID === source.topicID &&
      current.topic.link === original && !!findSource(latest.current.workbook, source);
  }
  async function selectLinkFile() {
    if (applyingRef.current || linkPending.current || !inputCommitted() || !draftRef.current) return;
    if (useAexusStore.getState().headlessHost) { setIssue(t("当前环境无法选择本地文件。", "Local file selection is unavailable in this environment.")); return; }
    const request = ++linkRequest.current, original = draftRef.current.topic.link, source = draftRef.current.source;
    linkPending.current = true; setLinkBusy(true); setIssue("");
    try {
      const path = await chooseFile({ multiple: false, directory: false, title: t("选择文件", "Choose File") });
      if (!path || !ownsLink(request, source, original)) return;
      const url = await api.topicFileUrl(path);
      if (ownsLink(request, source, original)) setLink(url);
    } catch (error) { if (ownsLink(request, source, original)) setIssue(message(error)); }
    finally { if (alive.current && request === linkRequest.current) { linkPending.current = false; setLinkBusy(false); } }
  }
  async function followLink() {
    if (applyingRef.current || linkPending.current || imageBusy || !inputCommitted() || !draftRef.current) return;
    const original = draftRef.current.topic.link, source = draftRef.current.source;
    const link = original ?? "", target = resolveTopicDetailsLink(latest.current.workbook, link);
    if (target) { await apply(target); return; }
    const url = externalURL(link); if (!url || !findSource(latest.current.workbook, source)) return;
    const request = ++linkRequest.current;
    linkPending.current = true; setLinkBusy(true); setIssue("");
    try {
      if (new URL(url).protocol === "file:") await api.openTopicFileLink(url);
      else await openExternal(url);
    } catch (error) { if (ownsLink(request, source, original)) setIssue(message(error)); }
    finally { if (alive.current && request === linkRequest.current) { linkPending.current = false; setLinkBusy(false); } }
  }
  async function selectImage(file: File) {
    if (!inputCommitted() || !draftRef.current) return;
    const source = draftRef.current.source, live = findSource(latest.current.workbook, source);
    if (!live) return;
    const request = ++imageRequest.current, baseline = imageIdentity(live, latest.current.workbook.resources);
    const original = draftRef.current.topic.image;
    setImageBusy(true); setIssue("");
    try {
      const result = await decodeFile(file), current = draftRef.current, now = findSource(latest.current.workbook, source);
      if (!alive.current || request !== imageRequest.current || !current) return;
      if (!now || current.topic.image !== original || imageIdentity(now, latest.current.workbook.resources) !== baseline) {
        setIssue(t("解码期间原图片已变化，请重新选择。", "The source image changed while decoding. Choose the image again.")); return;
      }
      const originalBytes = initialImage.current.slice(initialImage.current.indexOf(",") + 1);
      const restored = !!originalBytes && originalBytes === result.bytes;
      stage(value => ({ ...value, topic: { ...value.topic, image: restored ? value.originalTopic.image : result.bytes },
        imageWasEdited: !restored, imageIntrinsicSize: { width: result.width, height: result.height } }));
    } catch (error) { if (alive.current && request === imageRequest.current) setIssue(message(error)); }
    finally { if (alive.current && request === imageRequest.current) setImageBusy(false); }
  }

  const topic = draft?.topic, task = topic?.task;
  const progress = taskProgressPercent(draft?.taskProgressWasEdited ? task?.progress ?? 0
    : liveTopic ? topicDetailsTaskProgress(liveTopic) ?? task?.progress ?? 0 : task?.progress ?? 0);
  const linkID = resolveTopicDetailsLink(props.workbook, topic?.link ?? "");
  const linkedTopic = linkID ? groups.flatMap(group => group.topics).find(item => item.id === linkID) : undefined;
  const followable = !!linkedTopic && linkedTopic.id !== props.source.topicID;
  const imageSource = !draft || draft.topic.image === null ? "" : draft.imageWasEdited
    ? imageURL({ ...draft.topic, extras: {} }) : initialImage.current;
  const imagePresent = !!imageSource || topic?.image != null;
  const displaySize = draft && imagePresent ? imageDisplaySize(draft, decodedSize?.source === imageSource ? decodedSize : null) : null;
  const equation = useMemo(() => {
    if (!topic?.equation?.trim()) return { html: "", error: "" };
    try { return { html: katex.renderToString(topic.equation, { displayMode: true, throwOnError: true, trust: false, strict: "ignore", maxExpand: 1000 }), error: "" }; }
    catch (error) { return { html: "", error: message(error) }; }
  }, [topic?.equation]);
  const footer = !validSource ? t("此主题已不在当前工作簿中。", "This topic is no longer in the workbook.")
    : invalidDates ? t("请检查任务中的开始和截止日期。", "Check the start and due dates in Task.")
    : tab === "boundaries" ? t("更改将应用到这些外框。", "Changes apply to these boundaries.") : t("更改将应用到此主题。", "Changes apply to this topic.");
  function updateTask(patch: Partial<Pick<TaskInfo, "assignee" | "start" | "due">>) {
    stage(value => ({ ...value, topic: { ...value.topic, task: { ...(value.topic.task ?? emptyTask()), ...patch } }, taskWasRemoved: false }));
  }
  function setProgress(value: number) {
    const percent = taskProgressPercent(Math.trunc(value));
    stage(current => ({ ...current, topic: { ...current.topic, task: { ...(current.topic.task ?? emptyTask()), progress: percent } },
      taskWasRemoved: false, taskProgressWasEdited: true }));
  }

  return <dialog ref={dialog} className="tds-sheet" aria-labelledby={titleID}
    data-map-topic-details="true" data-map-details-tab={tab} data-workbook-editing={dirty ? "true" : undefined}
    data-composing={composing ? "true" : undefined} aria-busy={locked}
    onCancel={event => { event.preventDefault(); if (!marked.current && !imeCancel.current) close(); }}
    onCompositionStartCapture={() => { marked.current = true; setComposing(true); }}
    onCompositionEndCapture={() => { marked.current = false; setComposing(false); }}
    onKeyDown={keys}>
    <header className="tds-header"><span className="tds-heading-icon"><BookOpenText size={18} strokeWidth={1.45}/></span>
      <div className="tds-heading"><strong id={titleID}>{t("主题详情", "Topic Details")}</strong>
        <small>{topic?.title || t("已选主题", "Selected topic")}</small></div>
      <button className="tds-close" type="button" aria-label={t("关闭主题详情", "Close topic details")}
        title={t("关闭 (Esc)", "Close (Esc)")} disabled={applying} onClick={close}><X size={18} strokeWidth={1.45}/></button>
    </header>
    <nav className="tds-tabs" aria-label={t("主题详情分区", "Topic detail sections")} role="tablist">
      {tabs.map(([id, zh, en, Icon]) => <button key={id} id={panelID + "-" + id} type="button" role="tab"
        aria-selected={tab === id} aria-controls={panelID} tabIndex={tab === id ? 0 : -1} disabled={applying}
        onClick={() => selectTab(id)} onKeyDown={event => {
          const direction = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
          if (!direction || marked.current || event.nativeEvent.isComposing || event.keyCode === 229 || !inputCommitted()) return;
          event.preventDefault(); event.stopPropagation();
          const next = tabs[(tabs.findIndex(([key]) => key === id) + direction + tabs.length) % tabs.length][0];
          if (selectTab(next)) dialog.current?.querySelector<HTMLButtonElement>('[id="' + panelID + "-" + next + '"]')?.focus();
        }}><Icon size={16} strokeWidth={1.45}/><span>{t(zh, en)}</span></button>)}
    </nav>
    <fieldset className="tds-body" disabled={!validSource || applying} id={panelID} role="tabpanel" aria-labelledby={panelID + "-" + tab}>
      {draft && topic && tab === "notes" && <div className="tds-notes">
        <input className="tds-title" autoFocus aria-label={t("主题标题", "Topic title")} placeholder={t("主题标题", "Topic title")}
          value={topic.title} onChange={event => updateTopic({ title: event.currentTarget.value })}/>
        <div className="tds-note-columns"><div className="tds-note-column">
          <h3><StickyNote size={16}/>{t("Markdown 备注", "Markdown notes")}</h3>
          <textarea className="tds-card tds-note-editor" aria-label={t("Markdown 备注", "Markdown notes")} value={topic.notes}
            onChange={event => updateTopic({ notes: event.currentTarget.value })}/></div>
          <div className="tds-note-column"><h3><Eye size={16}/>{t("实时预览", "Live preview")}</h3>
            <div className="tds-card tds-note-preview" tabIndex={0}>{topic.notes.trim() ? <NotesPreview notes={topic.notes}/> :
              <p>{t("格式化后的备注将显示在此处。", "Your formatted notes appear here.")}</p>}</div></div></div>
        <div className="tds-note-fields"><label className="tds-field"><span>{t("标签", "Labels")}</span>
          <input aria-label={t("标签", "Labels")} placeholder={t("用逗号、分号或换行分隔", "Commas, semicolons or line breaks")}
            value={draft.labelsText} onChange={event => { const labelsText = event.currentTarget.value; stage(value => ({ ...value, labelsText })); }}/></label>
          <label className="tds-field"><span>{t("标注", "Callout")}</span><input aria-label={t("标注", "Callout")}
            placeholder={t("添加标注", "Add a callout")} value={topic.callout ?? ""} onChange={event => updateTopic({ callout: event.currentTarget.value })}/></label>
        </div></div>}
      {draft && topic && tab === "markers" && <div className="tds-stack">
        <div className="tds-row"><div className="tds-heading"><strong>{t("添加图标", "Add a Marker")}</strong>
          <small>{t("选择同组中的图标可替换当前图标。", "Choose a marker in the same group to replace it.")}</small></div>
          {!!topic.markers.length && <button type="button" onClick={() => updateTopic({ markers: [] })}>{t("全部清除", "Clear All")}</button>}</div>
        <div className="tds-card tds-marker-picker">{markerGroups.map(([zh, en, ids]) => <section key={en}>
          <h3>{t(zh, en)}</h3><div>{ids.map(id => <button key={id} type="button" aria-label={markerLabel(id, t)} title={markerLabel(id, t)}
            aria-pressed={topic.markers.some(value => canonical(value) === id)}
            onClick={() => updateTopic({ markers: toggleMarker(topic.markers, id) })}><Glyph id={id}/></button>)}</div></section>)}</div>
        <div className="tds-row tds-custom-row"><h3><Palette size={16}/>{t("已选图标", "Selected")} <small>{topic.markers.length}</small></h3>
          <input data-custom-marker="true" aria-label={t("自定义图标标识符", "Custom marker identifier")}
            placeholder={t("自定义图标标识符", "Custom marker identifier")} value={custom}
            onChange={event => { customRef.current = event.currentTarget.value; setCustom(event.currentTarget.value); }}/>
          <button type="button" disabled={!custom.trim()} onClick={addCustom}>{t("添加", "Add")}</button></div>
        {topic.markers.length ? <div className="tds-selected-markers">{topic.markers.map((id, index) =>
          <button type="button" key={id + "-" + index} title={t("移除 ", "Remove ") + markerLabel(id, t)}
            aria-label={t("移除 ", "Remove ") + markerLabel(id, t)}
            onClick={() => updateTopic({ markers: topic.markers.filter((_, position) => position !== index) })}>
            <Glyph id={id}/><span>{markerLabel(id, t)}</span><X size={12}/></button>)}</div>
          : <small>{t("此主题暂无图标", "No markers on this topic")}</small>}
      </div>}
      {draft && topic && tab === "links" && <div className="tds-stack">
        <section className="tds-card tds-padded"><h3><LinkIcon size={16}/>{t("网页或文件链接", "Web or file link")}</h3>
          <input aria-label={t("链接", "Link")} placeholder="https://… / file://…" value={topic.link ?? ""}
            onChange={event => setLink(event.currentTarget.value)}/>
          <div className="tds-row"><button type="button" disabled={linkBusy} onClick={() => void selectLinkFile()}>{t("选择文件…", "Choose File…")}</button>
            <small>{t("链接到网页、本地文件或电子邮件。", "Link to a web page, local file or email.")}</small></div>
          {!!topic.link?.trim() && !linkID && !externalURL(topic.link) &&
            <small>{t("请输入网址、文件路径、电子邮箱，或当前工作簿中的已有主题。", "Enter a URL, file path, email address or an existing topic in this workbook.")}</small>}
        </section>
        <section className="tds-card tds-padded"><h3>{t("链接到其他主题", "Link to another topic")}</h3>
          <select aria-label={t("链接到其他主题", "Link to another topic")} value={linkID ?? ""} onChange={event => {
            const target = event.currentTarget.value;
            if (target) setLink("xmind:#" + target);
            else if (/^xmind:/i.test(topic.link ?? "")) setLink("");
          }}><option value="">{t("无", "None")}</option>
            {linkID && !followable && <option value={linkID} disabled>{t("不可用的主题", "Unavailable topic")}</option>}
            {groups.map(group => <optgroup key={group.sheet.id} label={group.sheet.title}>
              {group.topics.filter(item => item.id !== props.source.topicID).map(item => <option key={item.id} value={item.id}>{item.title || t("未命名主题", "Untitled topic")}</option>)}
            </optgroup>)}</select>
          <label className="tds-toggle"><input type="checkbox" checked={draft.backlink} disabled={!followable}
            onChange={event => { const backlink = event.currentTarget.checked; stage(value => ({ ...value, backlink })); }}/>{t("添加返回此主题的链接", "Add a link back to this topic")}</label>
          <small>{t("这会替换目标主题已有的链接。", "This replaces any existing link on the destination topic.")}</small>
        </section>
        <div className="tds-row tds-actions"><button type="button" disabled={locked || (linkID ? !followable || invalidDates : !externalURL(topic.link ?? ""))}
          onClick={() => void followLink()}>{linkID ? t("应用并跳转", "Apply & Follow") : t("打开链接", "Open Link")}</button>
          <button type="button" disabled={!topic.link} onClick={() => setLink("")}>{t("移除链接", "Remove Link")}</button></div>
      </div>}
      {draft && topic && tab === "task" && <div className="tds-stack">
        {task ? <><div className="tds-row"><div className="tds-heading"><strong>{t("任务详情", "Task Details")}</strong>
          <small>{t("设置此主题的进度、负责人和日期。", "Set this topic’s progress, assignee and dates.")}</small></div>
          <button type="button" onClick={() => stage(value => ({ ...value, topic: { ...value.topic, task: null }, taskWasRemoved: true, taskProgressWasEdited: false }))}>{t("移除任务", "Remove Task")}</button></div>
          <div className="tds-card tds-padded tds-task-card">
            <div className="tds-progress"><span className="tds-task-marker">{progress === 100 ? <Glyph id="task-done"/> : <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><circle cx="9" cy="9" r="7" fill="none" stroke="currentColor" strokeWidth="1.45"/><circle cx="9" cy="9" r="4.25" fill="none" stroke="currentColor" strokeWidth="5.5" pathLength="100" strokeDasharray={progress + " 100"} transform="rotate(-90 9 9)"/></svg>}</span>
              <div className="tds-progress-track"><i style={{ width: progress + "%" }}/></div><strong>{Math.trunc(progress)}%</strong></div>
            <input type="range" min="0" max="100" step="1" aria-label={t("任务进度", "Task progress")} value={progress}
              onChange={event => setProgress(Number(event.currentTarget.value))}/>
            <div className="tds-progress-steps">{[0, 25, 50, 75, 100].map(value => <button key={value} type="button" aria-pressed={progress === value}
              onClick={() => setProgress(value)}>{value}%</button>)}</div>
            <div className="tds-hairline"/>
            <label className="tds-field"><span>{t("负责人", "Assignee")}</span><input aria-label={t("负责人", "Assignee")} value={task.assignee}
              placeholder={t("添加负责人", "Add an assignee")} onChange={event => updateTask({ assignee: event.currentTarget.value })}/></label>
            {(["start", "due"] as const).map(field => <div className="tds-date-row" key={field}>
              <label className="tds-toggle"><input type="checkbox" checked={!!task[field]} onChange={event => { const value = event.currentTarget.checked ? localDate() : null; updateTask(field === "start" ? { start: value } : { due: value }); }}/>
                {field === "start" ? t("开始日期", "Start date") : t("截止日期", "Due date")}</label>
              {task[field] ? <input type="date" aria-label={field === "start" ? t("开始日期", "Start date") : t("截止日期", "Due date")}
                value={task[field]?.slice(0, 10) ?? ""} onChange={event => { const value = event.currentTarget.value || null; updateTask(field === "start" ? { start: value } : { due: value }); }}/>
                : <small>{t("未设置", "Not set")}</small>}</div>)}
            {invalidDates && <small className="tds-warning">{t("截止日期不能早于开始日期。", "The due date must not precede the start date.")}</small>}
          </div></> : <div className="tds-card tds-empty"><span className="tds-empty-icon"><CalendarDays size={18}/></span>
            <h3>{t("此主题暂无任务", "No task on this topic")}</h3><p>{t("添加进度、负责人和日期，将主题变成任务。", "Add progress, an assignee and dates to turn this topic into a task.")}</p>
            <button type="button" className="tds-primary" onClick={() => stage(value => ({ ...value,
              topic: { ...value.topic, task: { ...emptyTask(), progress: liveTopic ? topicDetailsTaskProgress(liveTopic) ?? 0 : 0 } },
              taskWasRemoved: false, taskProgressWasEdited: false }))}>{t("添加任务", "Add Task")}</button></div>}
      </div>}
      {draft && topic && tab === "media" && <div className="tds-media">
        <section className="tds-card tds-padded tds-image-card"><h3><ImageIcon size={16}/>{t("本地图片", "Local image")}</h3>
          <div className="tds-image-preview">{imageSource && failedImage !== imageSource ? <img src={imageSource}
            alt={t("主题图片预览", "Topic image preview")} style={displaySize ? { width: Math.min(displaySize.width, 144 * displaySize.width / displaySize.height), height: "auto", aspectRatio: displaySize.width / displaySize.height } : undefined}
            onLoad={event => { const image = event.currentTarget; setDecodedSize({ source: imageSource, width: image.naturalWidth, height: image.naturalHeight }); }}
            onError={() => setFailedImage(imageSource)}/> :
            <div>{imagePresent ? <AlertCircle size={28}/> : <ImageIcon size={28}/>}<small>{imagePresent ? t("无法预览", "Preview unavailable") : t("添加图片", "Add an image")}</small></div>}</div>
          <div className="tds-actions"><button type="button" disabled={imageBusy} onClick={() => { if (!inputCommitted()) return; if (useAexusStore.getState().headlessHost) { setIssue(t("隐藏渲染期间无法选择图片。", "Choosing an image is unavailable during hidden rendering.")); return; } imageInput.current?.click(); }}>{t("选择图片…", "Choose Image…")}</button>
            <button type="button" disabled={!imagePresent || imageBusy} onClick={() => { imageRequest.current++; stage(value => ({ ...value, topic: { ...value.topic, image: null }, imageWasEdited: true, imageIntrinsicSize: null })); }}>{t("移除", "Remove")}</button></div>
          <input ref={imageInput} type="file" hidden accept="image/*" onChange={event => {
            const file = event.currentTarget.files?.[0]; event.currentTarget.value = ""; if (file) void selectImage(file);
          }}/>
          {displaySize && <div className="tds-row"><small>{Number(displaySize.width.toFixed(1))} × {Number(displaySize.height.toFixed(1))} pt</small>{imageSource && <small>{imageByteLabel(imageSource)}</small>}</div>}
          {imageBusy && <small role="status">{t("正在读取图片…", "Reading image…")}</small>}
          {imagePresent && (!imageSource || failedImage === imageSource) &&
            <small>{t("无法预览此图片，请选择其他图片替换。", "This image cannot be previewed. Choose another image to replace it.")}</small>}
        </section>
        <section className="tds-card tds-padded tds-equation-card"><div className="tds-row"><h3><Sigma size={16}/>{t("数学公式", "Equation")}</h3><small>{t("实时预览", "Live preview")}</small></div>
          <input className="tds-equation-input" aria-label={t("数学公式", "Equation")} placeholder={t("输入 LaTeX 公式", "Enter formula text")}
            value={topic.equation ?? ""} onChange={event => updateTopic({ equation: event.currentTarget.value })}/>
          <div className="tds-equation-preview">{equation.html ? <div dangerouslySetInnerHTML={{ __html: equation.html }}/> :
            <small>{equation.error ? t("无法预览此公式", "Formula preview unavailable") : t("公式预览", "Equation preview")}</small>}</div>
          <small title={equation.error || undefined}>{equation.error || t("支持分数、根号、幂次与希腊字母等常用语法。", "Fractions, roots, powers and Greek letters are supported.")}</small>
        </section></div>}
      {draft && tab === "boundaries" && <TopicBoundaryDetails boundaries={draft.boundaries} originalBoundaries={draft.originalBoundaries}
        available={new Set(sourceSheet?.sheet.boundaries.map(boundary => boundary.id))} onChange={(id, patch) =>
          stage(value => ({ ...value, boundaries: value.boundaries.map(boundary => boundary.id === id ? { ...boundary, ...patch } : boundary) }))}/>}
    </fieldset>
    {issue && <p className="tds-issue" role="alert">{issue}</p>}
    <footer className="tds-footer">{(!validSource || invalidDates) && <AlertCircle size={16} className="tds-warning"/>}<small>{footer}</small>
      <button type="button" disabled={applying} onClick={close}>{t("取消", "Cancel")}</button>
      <button type="button" className="tds-primary" disabled={!validSource || invalidDates || locked || composing}
        onClick={() => void apply()}>{t("应用", "Apply")}</button></footer>
  </dialog>;
}
