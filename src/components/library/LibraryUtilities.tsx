import { invalidateRestoredWorkbooks } from "../mindmap/WorkbookSession";
import { invalidateEpubAssetCache } from "../../api/epubAssetCache";
import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { confirm as confirmDialog, open, save } from "@tauri-apps/plugin-dialog";
import { homeDir, isAbsolute, join } from "@tauri-apps/api/path";
import { backup, type BackupRun, type RestorePreview, type RestoreReport } from "../../api/backup";
import { api } from "../../api/tauri";
import { useAexusFields, useAexusStore } from "../../store/useAexusStore";
import { hasPrimaryModifier } from "../common/ShortcutCatalog";
import { LibraryGlyph } from "./LibraryGlyph";
import type { BackupManifest, BackupScheduleConfig } from "../../types/aexus";
import { Archive, Check, ChevronLeft, Files, Folder, HardDrive, History, Library, NotepadText, RotateCcw, RotateCw } from "lucide-react";
import { useLibraryJob } from "./LibraryControls";
import type { TextPair } from "../../store/i18n";
import "./LibraryBackup.css";

type Mode = BackupScheduleConfig["mode"];
type Tab = "create" | "restore" | "schedule";
type Package = { path: string; manifest: BackupManifest };
type Receipt = Package & { tab: Tab; database?: string; active?: RestoreReport };

export function BackupLibrary({ t, goBack, onDirtyChange, discardRef, sidebarCollapsed, onExpandSidebar }: { t: TextPair; goBack: () => void; onDirtyChange?: (dirty: boolean) => void; discardRef?: MutableRefObject<(() => void) | null>; sidebarCollapsed?: boolean; onExpandSidebar?: () => void }) {
  const { dbPath, showToast, reloadWorkspace, setActiveFolderId, backupNeedsReload: needsReload, setBackupNeedsReload: setNeedsReload } =
    useAexusFields("dbPath", "showToast", "reloadWorkspace", "setActiveFolderId", "backupNeedsReload", "setBackupNeedsReload");
  const [tab, setTab] = useState<Tab>("create");
  const [mode, setMode] = useState<Mode>("full");
  const [output, setOutput] = useState("");
  const [input, setInput] = useState("");
  const [destination, setDestination] = useState("");
  const [verified, setVerified] = useState<Package & { packageDigest: string }>();
  const [confirmation, setConfirmation] = useState<"new" | RestorePreview | null>(null);
  const [result, setResult] = useState<Receipt>();
  const [status, setStatus] = useState<BackupRun>();
  const saved = status?.status;
  const [plan, setPlan] = useState<BackupScheduleConfig>();
  const [history, setHistory] = useState<Awaited<ReturnType<typeof api.listBackups>>>([]);
  const latest = history.find(item=>item.manifest);
  const [reading, setReading] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const [historyReload, setHistoryReload] = useState(0);
  const panel = useRef<HTMLDivElement>(null);
  const { busy, error, run, clearError } = useLibraryJob();
  const edited = Boolean(plan && saved && (plan.folder !== saved.folder || plan.frequency !== saved.frequency || plan.mode !== saved.mode));
  const editRevisionRef = useRef(0);
  const scheduleSeqRef = useRef(0);
  const lastHistoryFolderRef = useRef("");
  const editedRef = useRef(false);
  const confirmingCloseRef = useRef(false);
  const closingConfirmedRef = useRef(false);
  editedRef.current = edited;
  useEffect(() => {
    onDirtyChange?.(edited);
    useAexusStore.getState().setBackupScheduleUnsaved(edited);
    return () => {
      onDirtyChange?.(false);
      useAexusStore.getState().setBackupScheduleUnsaved(false);
    };
  }, [edited, onDirtyChange]);
  useEffect(() => {
    if (!discardRef) return;
    discardRef.current = () => {
      if (!saved) return;
      editRevisionRef.current++;
      setPlan(saved);
    };
    return () => { discardRef.current = null; };
  }, [discardRef, saved]);
  useEffect(() => {
    const { headlessHost } = useAexusStore.getState();
    if (!isTauri() || headlessHost) return;
    let active = true, detach: (() => void) | undefined;
    void getCurrentWindow().onCloseRequested(async event => {
      if (!active || closingConfirmedRef.current || !editedRef.current) return;
      event.preventDefault();
      if (confirmingCloseRef.current) return;
      confirmingCloseRef.current = true;
      try {
        const msg = t("本机备份计划有未保存的修改，关闭窗口将会丢失这些更改。确定放弃并关闭吗？", "You have unsaved backup schedule changes. Closing the window will discard them. Discard and close?");
        const ok = await confirmDialog(msg, { title: t("放弃未保存的备份计划", "Discard unsaved schedule"), kind: "warning", okLabel: t("放弃并关闭", "Discard & Close"), cancelLabel: t("取消", "Cancel") });
        if (ok && active) {
          closingConfirmedRef.current = true;
          editedRef.current = false;
          useAexusStore.getState().setBackupScheduleUnsaved(false);
          await getCurrentWindow().close();
        }
      } finally { confirmingCloseRef.current = false; }
    }).then(fn => { if (active) detach = fn; else fn(); }).catch(() => {});
    return () => { active = false; detach?.(); };
  }, [t]);
  const updatePlan = (next: BackupScheduleConfig) => { editRevisionRef.current++; setPlan(next); };
  const name = dbPath.split(/[\\/]/).at(-2);
  const library = !name || /^aexus/i.test(name) || name === "Application Support" ? t("Reader 默认文库","Default Reader library") : name;
  const tabs = [
    ["create",HardDrive,t("手动备份","Manual backup")],
    ["restore",RotateCcw,t("检查与恢复","Check and restore")],
    ["schedule",History,t("本机计划","Local schedule")],
  ] as const;
  const modes = {
    full:[Library,t("完整文库","Entire library"),t("文库记录、全部阅读原文件、附件与历史版本。","Library records, all original documents, attachments and versions.")],
    studyDocuments:[Files,t("学习集原文","Study documents"),t("整库笔记与附件，外加学习集引用的阅读原文件。","All notes and attachments plus originals used in study sets.")],
    notesAndHistory:[History,t("笔记与历史版本","Notes and versions"),t("整库笔记、自建附件与历史版本快照。","All notes, custom attachments and saved versions.")],
    notesOnly:[NotepadText,t("仅笔记","Notes only"),t("仅文库记录、脑图笔记与自建附件，体积最轻巧。","Just the records, mind map notes and custom attachments.")],
  } as const;
  const frequencies = {manual:t("手动","Manual"), hourly:t("每小时","Hourly"), "6h":t("每 6 小时","Every 6 hours"),
    "12h":t("每 12 小时","Every 12 hours"), daily:t("每天","Daily"), weekly:t("每周","Weekly")};
  const locale = t("zh-CN","en-US");
  const date = (value:string) => new Date(value).toLocaleString(locale);
  const formatBytes = (bytes: number) => {
    const power = Math.min(4, Math.floor(Math.log10(Math.max(1,bytes))/3));
    return (bytes/1000**power).toLocaleString(locale,{maximumFractionDigits:1})+" "+["B","KB","MB","GB","TB"][power];
  };
  const size = (manifest: BackupManifest) => formatBytes(manifest.entries.reduce((n, row) => n + row.size, 0));
  const refresh = useCallback(async () => {
    if (closingConfirmedRef.current) return;
    const startRev = editRevisionRef.current;
    const seq = ++scheduleSeqRef.current;
    const value = await backup.schedule();
    if (scheduleSeqRef.current !== seq) return;
    setStatus(prev => prev && JSON.stringify(prev) === JSON.stringify(value) ? prev : value);
    if (editRevisionRef.current === startRev && !editedRef.current) {
      setPlan(prev => prev && JSON.stringify(prev) === JSON.stringify(value.status) ? prev : value.status);
    }
  }, []);

  useEffect(()=>{
    if (tab !== "schedule") return;
    const reload = () => { void refresh().catch(() => {}); };
    window.addEventListener("focus",reload);
    return () => window.removeEventListener("focus",reload);
  },[tab,refresh]);
  useEffect(()=>{
    const folder = saved?.folder ?? "";
    if (tab !== "schedule") return;
    if (!folder) {
      lastHistoryFolderRef.current = "";
      setHistory([]);
      setHistoryError("");
      setReading(false);
      return;
    }
    let active = true;
    const folderChanged = lastHistoryFolderRef.current !== folder;
    lastHistoryFolderRef.current = folder;
    if (folderChanged) { setReading(true); setHistory([]); }
    else setReading(prev => prev || Boolean(historyError));
    setHistoryError("");
    api.listBackups().then(list=>{if(active)setHistory(list);},reason=>{if(active)setHistoryError(String(reason));})
      .finally(()=>{if(active)setReading(false);});
    return ()=>{active=false;};
  },[tab,saved?.folder,historyReload]);
  useEffect(()=>{panel.current?.scrollTo(0,0);},[tab,result,error]);
  useEffect(()=>{
    if (confirmation) panel.current?.querySelector('[data-control-id$=".confirm"]')?.scrollIntoView({block:"nearest"});
  },[confirmation]);

  async function location(value:string) {
    let path=value.trim();
    if (/^~[\\/]/.test(path)) path=await join(await homeDir(),path.slice(2));
    if (!await isAbsolute(path)) throw new Error(t("请选择位置，或输入绝对路径。","Choose a location or enter an absolute path."));
    return path;
  }
  async function create() {
    setResult(undefined);
    const path = await location(output);
    const bundle = /\.aexusbackup$/i.test(path) ? path : path + ".aexusbackup";
    const manifest = await api.exportBackup(mode,bundle);
    setOutput(bundle); setResult({path:bundle,manifest,tab:"create"});
  }
  function changeInput(value:string) {
    clearError(); setInput(value); setVerified(undefined); setConfirmation(null); setDestination("");
    if (result?.tab==="restore") setResult(undefined);
  }
  async function inspect(value:string) {
    changeInput(value); setTab("restore");
    const path = await location(value);
    const checked = await api.inspectBackupWithDigest(path);
    if (!/^[0-9a-f]{64}$/i.test(checked.packageDigest)) throw new Error(t("备份包摘要无效，请重新检查","Invalid backup digest. Check again."));
    setVerified({path,...checked});
  }
  async function restore() {
    if (!verified) return;
    const path = await location(destination);
    setDestination(path);
    if (confirmation!=="new") {setConfirmation("new");return;}
    setConfirmation(null);
    setVerified(undefined);
    const database = await api.restoreBackupIfPackage(verified.path,path,verified.packageDigest);
    setDestination("");
    setResult({...verified,tab:"restore",database});
  }
  async function savePlan() {
    if (!plan) return;
    const seq = ++scheduleSeqRef.current;
    const folder = plan.folder.trim() ? await location(plan.folder) : "";
    const config = await api.saveBackupSchedule({...plan,folder});
    scheduleSeqRef.current = Math.max(scheduleSeqRef.current, seq) + 1;
    setStatus({status:config,outcome:"saved"}); setPlan(config); showToast(t("本机备份计划已保存","Local schedule saved"));
  }
  async function backupNow() {
    if (!saved || edited) return;
    setResult(undefined);
    // Manual defaults can point to a folder that has not been created yet.
    if (saved.frequency === "manual") {
      const path = await join(saved.folder,"Aexus-"+new Date().toISOString().replace(/[:.]/g,"-")+".aexusbackup");
      const manifest = await api.exportBackup(saved.mode,path);
      setResult({path,manifest,tab:"schedule"});
      await refresh();
      setHistoryReload(n => n + 1);
      return;
    }
    try {
      const seq = ++scheduleSeqRef.current;
      const value = await backup.schedule(true);
      scheduleSeqRef.current = Math.max(scheduleSeqRef.current, seq) + 1;
      setStatus(value); setPlan(value.status);
      setHistoryReload(n => n + 1);
      if (value.report && value.status.lastBackupPath) {
        setResult({path:value.status.lastBackupPath,manifest:value.report,tab:"schedule"});
      } else showToast(value.outcome==="busy" ? t("另一个备份正在运行","A backup is already running") : t("本次未创建备份","No backup was created"));
    } catch(reason) {
      await refresh().catch(()=>{});
      throw reason;
    }
  }
  async function preview(action:RestorePreview["mode"]) {
    if (!verified) return;
    setConfirmation(null);
    try {
      const checked = await backup.preview(verified.path,action);
      if (checked.mode!==action || checked.packageDigest!==verified.packageDigest || !/^[0-9a-f]{64}$/i.test(checked.currentDigest))
        throw new Error(t("备份包已更改，请重新检查","The package changed. Check it again."));
      setConfirmation(checked);
    } catch(reason) {
      setVerified(undefined);
      throw reason;
    }
  }
  async function refreshRestoredLibrary() {
    await reloadWorkspace();
    setActiveFolderId(null);
    setNeedsReload(false);
  }
  async function apply() {
    if (!verified || !confirmation || confirmation==="new") return;
    setConfirmation(null);
    // Invalidate the inspection on both success and conflict. Only a fresh preview
    // may authorize another write, even if the library refresh fails after commit.
    setVerified(undefined);
    setNeedsReload(true);
    let active;
    try {
      active = await backup.apply(verified.path,confirmation);
    } catch (reason) {
      setNeedsReload(false);
      throw reason;
    }
    if (active.mode==="replace") invalidateRestoredWorkbooks();
    invalidateEpubAssetCache();
    scheduleSeqRef.current++;
    lastHistoryFolderRef.current = "";
    setResult({...verified,tab:"restore",active});
    setDestination("");
    if (active.mode === "replace") {
      editedRef.current = false;
      useAexusStore.getState().setBackupScheduleUnsaved(false);
      setStatus(undefined); setPlan(undefined); setHistory([]);
    }
    await refreshRestoredLibrary();
  }
  useEffect(()=>{
    const key = (e:KeyboardEvent) => {
      if (busy || needsReload || e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.repeat || document.querySelector("dialog[open],[role=menu]")) return;
      const mod = hasPrimaryModifier(e, useAexusStore.getState().platform);
      if (e.key==="Escape" && confirmation) { e.preventDefault();setConfirmation(null);return; }
      if (e.altKey || e.shiftKey) return;
      const id = tab==="schedule" && mod ? ({s:"schedule.save",i:"schedule.inspectLatest",enter:"schedule.run"} as Record<string,string>)[e.key.toLowerCase()]
        : e.key==="Enter" && tab==="create" && !mod ? "create"
        : e.key==="Enter" && tab==="restore" ? mod || e.target===document.getElementById("backup.path.input") ? "inspect" : confirmation==="new" ? "restore.confirm" : "restore" : null;
      if (!id || e.target instanceof Element && e.target.closest("button,select,summary")) return;
      const action = panel.current?.querySelector<HTMLButtonElement>('[data-control-id="backup.'+id+'"]');
      if (action && !action.disabled) { e.preventDefault();action.click(); }
    };
    window.addEventListener("keydown",key);
    return ()=>window.removeEventListener("keydown",key);
  },[tab,busy,confirmation,needsReload]);
  function pathRow(id:string,label:string,value:string,change:(path:string)=>void) {
    async function choose() {
      const name = t("文库-","Library-") + new Date().toLocaleDateString("sv-SE") + ".aexusbackup";
      const path = id==="output"
        ? await save({title:t("创建本地文库备份","Create a local backup"),canCreateDirectories:true,defaultPath:value || name,filters:[{name:"Aexus Reader",extensions:["aexusbackup"]}]})
        : await open({directory:true,canCreateDirectories:id!=="input",title:label,defaultPath:value || undefined});
      if (!path) return;
      if (id==="input") await inspect(path);
      else change(path);
    }
    return <div className="ab-path">
      <label htmlFor={"backup.path."+id}>{label}</label>
      <div className="ab-row">
        <input id={"backup.path."+id} data-control-id={"backup.path."+id} value={value} spellCheck={false}
          onChange={e=>change(e.target.value)} placeholder={t("选择位置，或粘贴绝对路径","Choose a location or paste an absolute path")}/>
        <button type="button" onClick={()=>void run(choose)} aria-label={t("选择","Choose ")+label}>{t("选择…","Choose…")}</button>
      </div>
    </div>;
  }
  const field=(label:string,value:string)=><div className="ab-pair"><span>{label}</span><span>{value}</span></div>;
  function receipt(title:string,{path,manifest}:Package,database?:string,active?:RestoreReport) {
    const openDatabase = database ?? (active?.mode==="replace" ? active.previousDatabasePath : null);
    const file = manifest.entries.find(e=>e.path==="Library/library.sqlite");
    const files = manifest.entries.filter(e=>e.kind!=="directory").length;
    return <section data-control-id="backup.receipt">
      <h3>{title}</h3>
      <div className="ab-counts">{[["documents",t("文档","Documents")],["studySets",t("学习集","Study sets")],["excerpts",t("摘录","Excerpts")],["versions",t("历史版本","Versions")]]
        .map(([key,label])=><div key={key}>{label}<strong>{manifest.counts[key]??0}</strong></div>)}</div>
      <hr/>
      {field(t("备份内容","Backup contents"),modes[manifest.mode][1])}
      {field(t("创建时间","Created"),date(manifest.createdAt))}
      {field(t("包内文件","Package files"),files+t(" 个 · "," files · ")+size(manifest))}
      {field(t("备份包","Package"),path)}
      {database && field(t("新文库数据库","Restored database"),database)}
      {active?.mode==="merge" && field(t("已加入","Imported"),Object.keys(active.documentIDs).length+t(" 份文档 · "," documents · ")+Object.keys(active.studyIDs).length+t(" 个学习集"," study sets"))}
      {active && field(t("原数据库安全副本","Safety copy"),active.previousDatabasePath)}
      {openDatabase && <footer><button disabled={needsReload} className="al-primary" data-control-id={database?"backup.openRestored":"backup.openPrevious"}
        onClick={()=>void run(()=>backup.openRestored(openDatabase))}>
        {database?t("打开新资料库","Open restored library"):t("打开替换前的资料库","Open previous library")}
      </button></footer>}
      <details><summary>{t("校验信息","Verification")}</summary>
        {file && field(t("数据库 SHA-256","Database SHA-256"),file.sha256)}
        {verified?.path===path && field(t("备份包 SHA-256","Package SHA-256"),verified.packageDigest)}
        {field(t("格式版本","Format version"),String(manifest.formatVersion))}
      </details>
    </section>;
  }

  return <div className="al-utility al-backup" data-ready={!busy && !error}>
    <header data-tauri-drag-region>
      {sidebarCollapsed && onExpandSidebar && <button className="ab-icon" data-control-id="reader.library.expandSidebarButton" aria-controls="library-sidebar" aria-expanded={false} aria-label={t("展开侧栏","Show sidebar")} disabled={busy||needsReload} onClick={onExpandSidebar}><LibraryGlyph name="sidebar" size={18.5}/></button>}
      <button className="ab-icon" title={t("返回资料库","Back to library")} disabled={busy||needsReload} onClick={goBack}><ChevronLeft size={16}/></button>
      <strong>{t("备份与恢复","Backup and restore")}</strong>
      <span>·</span><span title={dbPath}>{t("当前文库 · ","Current library · ")+library}</span>
      <button className="ab-icon" title={t("显示当前文库位置","Show library in file manager")} disabled={busy||needsReload} onClick={()=>void run(backup.reveal)}><Folder size={13}/></button>
      {busy && <progress aria-label={t("处理中","Working")}/>}
    </header>
    <nav data-control-id="backup.tabs">{tabs.map(([id,Icon,label])=><button key={id} disabled={busy||needsReload} aria-pressed={tab===id}
      onClick={()=>{clearError();setConfirmation(null);setTab(id);if(id==="schedule")void run(refresh);}}>
      <Icon size={15}/>{label}{id==="schedule" && edited && <i className="ab-dirty-dot" aria-label={t("有未保存的修改","Unsaved changes")}/>}
    </button>)}</nav>
    <div className="ab-scroll" ref={panel}>
      <fieldset disabled={busy}>
        {result?.tab===tab && receipt(result.active ? result.active.mode==="merge" ? t("已合并到当前资料库","Merged into this library") : t("当前资料库已替换","Library replaced") : tab==="create"?t("备份已创建","Backup created"):tab==="restore"?t("新文库已恢复","Library restored"):t("本机计划备份已完成","Local backup complete"),result,result.database,result.active)}
        {error && <p role="alert">{error}</p>}
        {needsReload && <section>
          <p>{t("恢复已写入数据库，请刷新资料库以载入新内容。","The restore was committed. Refresh the library to load the new data.")}</p>
          <footer><button onClick={()=>void run(refreshRestoredLibrary)}>{t("重新载入资料库","Reload library")}</button></footer>
        </section>}
        {tab==="create" && <section>
          <h3>{t("创建本地备份","Create a local backup")}</h3>
          <div className="ab-ranges">
            <strong>{t("备份范围","Backup scope")}</strong>
            <div>{(Object.keys(modes) as Mode[]).map(key=>{
              const [Icon,label,description]=modes[key];
              return <button key={key} className="ab-mode" aria-pressed={key===mode} aria-label={label} onClick={()=>setMode(key)}>
                <span><Icon size={16}/>{label}<i>{key===mode&&<Check size={11} strokeWidth={3}/>}</i></span>
                <small>{description}</small>
              </button>;
            })}</div>
          </div>
          {pathRow("output",t("备份包位置","Backup location"),output,setOutput)}
          <footer><button className="al-primary" data-control-id="backup.create" disabled={!output.trim()} onClick={()=>void run(create)}>{t("创建备份","Create backup")}</button></footer>
        </section>}
        {tab==="restore" && !needsReload && <>
          <section>
            <h3>{t("检查备份包","Check a backup")}</h3>
            {pathRow("input",t("本地 .aexusbackup 备份包","Local .aexusbackup package"),input,changeInput)}
            <footer><button data-control-id="backup.inspect" disabled={!input.trim()} onClick={()=>void run(()=>inspect(input))}>{t("检查备份","Check backup")}</button></footer>
          </section>
          {verified && <>
            <section>
              <h3>{t("恢复为新文库","Restore as a new library")}</h3>
              {pathRow("restore",t("新文库文件夹","New library folder"),destination,value=>{clearError();setConfirmation(null);setDestination(value);})}
              {confirmation==="new" ? <>
                <p>{t("已检查的备份将写入以下新建或空文件夹。","The checked backup will be written to this new or empty folder.")}</p>
                <code>{destination}</code>
                <footer><button onClick={()=>setConfirmation(null)}>{t("取消","Cancel")}</button>
                  <button className="al-primary" data-control-id="backup.restore.confirm" onClick={()=>void run(restore)}>{t("确认恢复","Restore")}</button></footer>
              </> : <footer><span>{t("恢复后可从新位置使用独立的文库数据库。","The restored database is independent of this library.")}</span>
                <button data-control-id="backup.restore" disabled={!destination.trim()||!!confirmation} onClick={()=>void run(restore)}>{t("恢复为新文库…","Restore as a new library…")}</button></footer>}
            </section>
            <section>
              <h3>{t("当前资料库","Current library")}</h3>
              {field(t("当前数据库","Current database"),dbPath)}
              {confirmation && confirmation!=="new" ? <>
                <p>{confirmation.mode==="merge" ? t("确认将检查过的备份合并到当前资料库？文档与学习集将作为导入项加入书架。","Merge the checked backup? Its documents and study sets will be imported.")
                  : t("确认用已检查的备份替换正在使用的资料库？原数据库将保留为安全副本。","Replace this library with the checked backup? A safety copy of the current database will be retained.")}</p>
                {field(t("已检查的备份","Checked package"),verified.path)}
                {field(t("备份内容","Backup contents"),modes[verified.manifest.mode][1]+" · "+date(verified.manifest.createdAt))}
                {confirmation.mode==="replace" && <p className="ab-warning">
                  {t("当前文库中未包含在备份内的内容将被移除。","Items missing from this backup will be removed from the current library.")}
                </p>}
                <footer>
                  <button onClick={()=>setConfirmation(null)}>{t("取消","Cancel")}</button>
                  <button className={confirmation.mode==="merge"?"al-primary":"al-danger"} data-control-id={"backup."+confirmation.mode+".confirm"} onClick={()=>void run(apply)}>
                    {confirmation.mode==="merge"?t("确认合并到当前资料库","Confirm merge"):t("确认替换当前资料库","Confirm replacement")}
                  </button>
                </footer>
              </> : <footer>
                <button data-control-id="backup.merge" disabled={!!confirmation} onClick={()=>void run(()=>preview("merge"))}>{t("合并到当前资料库…","Merge into current library…")}</button>
                <button className="al-danger" data-control-id="backup.replace" disabled={!!confirmation} onClick={()=>void run(()=>preview("replace"))}>{t("替换当前资料库…","Replace current library…")}</button>
              </footer>}
            </section>
            {result?.tab!=="restore" && receipt(t("备份检查完成","Backup checked"),verified)}
          </>}
        </>}
        {tab==="schedule" && <>
          <section>
            <h3>{t("本机备份计划","Local backup schedule")}</h3>
            {plan && saved && <>
              {pathRow("schedule",t("本地备份文件夹","Local backup folder"),plan.folder,folder=>updatePlan({...plan,folder}))}
              <div className="ab-row ab-options">
                <label>{t("频率","Frequency")}<select data-control-id="backup.schedule.frequency" value={plan.frequency}
                  onChange={e=>updatePlan({...plan,frequency:e.target.value as BackupScheduleConfig["frequency"]})}>
                  {(Object.keys(frequencies) as Array<keyof typeof frequencies>).map(f=><option key={f} value={f}>{frequencies[f]}</option>)}
                </select></label>
                <label><input type="checkbox" checked={plan.mode==="full" || plan.mode==="studyDocuments"}
                  onChange={e=>updatePlan({...plan,mode:e.target.checked?"full":"notesAndHistory"})}/>{t("包含阅读原文件","Include original documents")}</label>
              </div>
              <p>{modes[plan.mode][2]}</p>
              <footer>
                <button data-control-id="backup.schedule.save" disabled={!edited || (plan.frequency!=="manual"&&!plan.folder.trim())} onClick={()=>void run(savePlan)}>{t("保存计划","Save schedule")}</button>
                {edited && <button type="button" data-control-id="backup.schedule.discard" onClick={()=>{editRevisionRef.current++;setPlan(saved);}}>{t("放弃修改","Discard changes")}</button>}
                <button className="ab-icon" title={t("刷新本机计划","Refresh schedule")} onClick={()=>void run(async()=>{await refresh();setHistoryReload(n=>n+1);})}><RotateCw size={14}/></button>
                <button className="al-primary" data-control-id="backup.schedule.run" disabled={edited||!saved.folder} onClick={()=>void run(backupNow)}>{t("立即备份","Back up now")}</button>
              </footer>
              <hr/>
              {field(t("已保存的计划","Saved schedule"),frequencies[saved.frequency]+" · "+modes[saved.mode][1])}
              {saved.folder && field(t("备份位置","Location"),saved.folder)}
              {status?.lastAttempt && field(t("上次尝试","Last attempt"),date(status.lastAttempt))}
              {status?.lastError && <p role="alert">{status.lastError}</p>}
              {saved.lastBackupAt && field(t("上次成功","Last success"),date(saved.lastBackupAt))}
              {saved.lastBackupPath && field(t("上次备份","Latest backup"),saved.lastBackupPath)}
            </>}
            {!saved && error && <button onClick={()=>void run(refresh)}>{t("重试","Retry")}</button>}
          </section>
          {saved?.folder && <section data-control-id="backup.schedule.history">
            <h3>{t("计划目录中的备份","Backups in the scheduled folder")}</h3>
            {reading ? <progress/> : historyError ? <p role="alert">{historyError}</p> : history.length ? <>
              <footer><span>{history.length} {t("个备份包","backups")}</span>
                {latest && <button data-control-id="backup.schedule.inspectLatest" onClick={()=>void run(()=>inspect(latest.path))}>{t("检查最新备份","Check latest backup")}</button>}
              </footer>
              {history.map(item=><div className="ab-row ab-history" key={item.path}>
                <Archive size={15}/><div title={item.path}>{item.path.split(/[\\/]/).at(-1)}
                  {item.manifest ? <small>{date(item.manifest.createdAt)} · {modes[item.manifest.mode][1]} · {formatBytes(item.manifest.totalBytes)}</small>
                    : <small className="ab-warning">{item.error || t("备份包无法读取","Unreadable backup")}</small>}</div>
                {item.manifest && <button onClick={()=>void run(()=>inspect(item.path))}>{t("检查","Check")}</button>}
              </div>)}
            </> : <p>{t("此文件夹中尚无备份包。","No backups in this folder yet.")}</p>}
          </section>}
        </>}
      </fieldset>
    </div>
  </div>;
}
