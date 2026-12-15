import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { BookOpen, Brain, ChevronDown, FileText, MessageSquare, Minimize2, Network, RefreshCw } from "lucide-react";
import { useText } from "../../store/i18n";
import { useAexusFields } from "../../store/useAexusStore";
import type { AexusDocument, ReaderToolMode } from "../../types/aexus";
import { nextThemePreset, THEME_OPTIONS } from "../../types/themePresets";
import { ActionMenu, type ActionItem } from "../common/ActionMenu";
import { ReaderGlyph } from "../common/ReaderGlyph";
import { StudyReaderGlyph } from "../study/StudyReaderGlyph";
import { toolsForReader } from "../study/StudyControls";
import type { DirectReaderActions } from "./DocumentReaderPane";
import "./ReaderImmersiveChrome.css";

type Mode = "reading" | "writing" | "recall";
export function ReaderImmersiveChrome({ documents, document, actions, tool, supportedTools, appearanceOpen, onTool, onHome, onExit, onOpen, onAttach, onAppearance, onDockVisible }: {
  documents: AexusDocument[]; document: AexusDocument; actions: DirectReaderActions; tool: ReaderToolMode;
  supportedTools: ReaderToolMode[]; appearanceOpen: boolean; onTool: (tool: ReaderToolMode) => void;
  onHome: () => void; onExit: () => void; onOpen: (id: string) => void; onAttach: () => void;
  onAppearance: () => void; onDockVisible: (visible: boolean) => void;
}) {
  const t = useText(), store = useAexusFields("settings", "theme", "headlessHost", "setSetting", "setTheme", "showToast", "setShowOmniSearch");
  const recall = store.settings["excerpt.recall-mask"] === "true";
  const mode: Mode = recall ? "recall" : actions.penOpen || ["pen", "highlighter", "eraser", "shapeRect", "shapeArrow"].includes(tool) ? "writing" : "reading";
  const [collapsed, setCollapsed] = useState(false), [visible, setVisible] = useState(true);
  const [menu, setMenu] = useState<{anchor: DOMRect; items: ActionItem[]; trigger: HTMLButtonElement | null} | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  const dock = useRef<HTMLDivElement>(null), hover = useRef(false), timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const guarded = useRef(false); guarded.current = !!menu || appearanceOpen || actions.navigatorOpen || actions.findOpen;
  const stop = () => {if (timer.current) clearTimeout(timer.current); timer.current = undefined;};
  const schedule = useRef(() => {});
  schedule.current = () => {
    stop();
    if (store.headlessHost || hover.current || guarded.current || dock.current?.contains(window.document.activeElement)) return;
    timer.current = setTimeout(() => setVisible(false), 2200);
  };
  useEffect(() => {onDockVisible(visible);}, [visible, onDockVisible]);
  useEffect(() => {if (guarded.current) {stop(); setVisible(true);} else schedule.current();}, [menu, appearanceOpen, actions.navigatorOpen, actions.findOpen, store.headlessHost]);
  useEffect(() => {
    const move = (event: PointerEvent) => {
      const near = event.clientY >= window.innerHeight - 72;
      if (near) {hover.current = true; stop(); setVisible(true);}
      else if (hover.current) {hover.current = false; schedule.current();}
    };
    const scroll = () => {if (!store.headlessHost && !hover.current && !guarded.current && !dock.current?.contains(window.document.activeElement)) {stop();setVisible(false);}};
    window.addEventListener("pointermove", move, {passive: true}); window.addEventListener("wheel", scroll, {passive: true});
    schedule.current();
    return () => {stop();window.removeEventListener("pointermove", move);window.removeEventListener("wheel", scroll);};
  }, [store.headlessHost]);
  const changeMode = async (next: Mode) => {
    try {
      await store.setSetting("excerpt.recall-mask", String(next === "recall"));
      onTool(next === "writing" ? "pen" : "hand");
      actions.setPenOpen(next === "writing");
    } catch (error) {store.showToast(String(error));}
  };
  const showMenu = (event: React.MouseEvent<HTMLButtonElement>, items: ActionItem[]) => {
    const trigger = event.type === "contextmenu" ? null : event.currentTarget;
    if (trigger && menu?.trigger === trigger) { setMenu(null); return; }
    setMenu({anchor: trigger ? trigger.getBoundingClientRect() : new DOMRect(event.clientX, event.clientY, 0, 0), items, trigger});
  };
  const button = (label: string, id: string, glyph: ReactNode, run: () => void, selected = false, disabled = false, cls = "") =>
    <button type="button" className={cls} aria-label={label} title={label} data-control-id={id} aria-pressed={selected} disabled={disabled} onClick={run}>{glyph}</button>;
  const divider = <span className="reader-immersive-divider" aria-hidden="true"/>;
  const finderLabels = [["目录", "Contents", 0], ["缩略图", "Thumbnails", 5], ["书签", "Bookmarks", 1], ["标注", "Annotations", 3], ["卡片", "Cards", 2]] as const;
  const themeMenu = (): ActionItem[] => [...THEME_OPTIONS.map(option => ({title: t(option.label, option.preset === "lightWhite" ? "White" : option.englishLabel), checked: store.theme === option.preset,
    run: () => {void store.setTheme(option.preset).catch(error => store.showToast(String(error)));}})), {title:t("阅读设置…", "Reader settings…"), run: onAppearance}];
  const themeButton = <button type="button" aria-label={t("切换阅读主题", "Cycle reading theme")} title={t("切换阅读主题；右键打开阅读设置", "Cycle theme; right-click for reader settings")} data-control-id="document.immersive.theme"
    onClick={() => {void store.setTheme(nextThemePreset(store.theme)).catch(error => store.showToast(String(error)));}}
    onContextMenu={e => {e.preventDefault();showMenu(e, themeMenu());}}><svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><circle cx="10" cy="10" r="7.7" fill="none" stroke="currentColor" strokeWidth="1.3"/><path d="M10 2.3a7.7 7.7 0 0 0 0 15.4Z" fill="currentColor"/></svg></button>;
  return <>
    <div className="reader-immersive-capsule reader-immersive-top" data-mode={mode} data-control-id="document.immersive.navigation" role="toolbar" aria-label={t("沉浸阅读导航", "Immersive reading navigation")}>
      {button(t("返回文档资料库", "Back to document library"), "document.immersive.home", <ReaderGlyph kind="home" size={20}/>, onHome)}{divider}
      {button(t("退出沉浸阅读", "Exit immersive reading"), "document.immersive.exit", <Minimize2 size={20}/>, onExit, false, false, "doc-immersive-exit")}{divider}
      <button type="button" className="reader-immersive-document-menu" aria-label={t("切换文档或查看书页", "Switch document or find a page")} title={t("切换文档、目录、缩略图与书签", "Documents, contents, thumbnails and bookmarks")} data-control-id="document.immersive.documents" aria-haspopup="menu" onClick={e=>showMenu(e,[
        ...documents.map(doc => ({title:doc.title,checked:doc.id===document.id,run:()=>onOpen(doc.id)})),
        ...finderLabels.map(([zh,en,index]) => ({title:t(zh,en),run:()=>actions.selectNavigatorTab(index)}))
      ])}><FileText size={19}/><ChevronDown size={8}/></button>{divider}
      {button(t("加入学习集", "Add to study set"), "document.immersive.studySet", <Network size={20}/>, onAttach)}{divider}
      <button type="button" disabled={document.format === "media"} aria-label={t("文档内查找", "Find in document")} title={t("文档内查找", "Find in document")} data-control-id="document.immersive.search" onClick={actions.openFind}
        onContextMenu={e=>{e.preventDefault();showMenu(e,[{title:t("书页查找", "Page finder"),run:()=>actions.selectNavigatorTab(0)},{title:t("搜索全部文档与摘录", "Search all documents and excerpts"),run:()=>store.setShowOmniSearch(true)}]);}}><ReaderGlyph kind="search" size={20}/></button>
    </div>
    <div ref={dock} className="reader-immersive-capsule reader-immersive-bottom" data-visible={visible} data-control-id="document.immersive.tools" role="toolbar" aria-label={t("沉浸阅读工具", "Immersive reading tools")}
      inert={!visible} onFocusCapture={()=>{stop();setVisible(true);}} onBlurCapture={e=>{if(!e.currentTarget.contains(e.relatedTarget))schedule.current();}}>
      {!collapsed && <>
        {button(t("阅读模式", "Reading mode"), "document.immersive.mode.reading", <BookOpen size={20}/>, ()=>void changeMode("reading"), mode==="reading")}
        {button(t("书写与编辑模式", "Writing and editing mode"), "document.immersive.mode.writing", <ReaderGlyph kind="pen" size={20}/>, ()=>void changeMode("writing"), mode==="writing", document.format === "media")}
        {button(t("回忆模式", "Recall mode"), "document.immersive.mode.recall", <Brain size={20}/>, ()=>void changeMode("recall"), mode==="recall")}{divider}
        {mode==="reading" && <>{themeButton}
          {button(t("标题摘录", "Title excerpt"), "document.immersive.titleLink", <MessageSquare size={20}/>, ()=>onTool(tool==="selectText"?"hand":"selectText"), tool==="selectText", !supportedTools.includes("selectText"))}
          <button type="button" aria-label={t("套索摘录（自由 / 矩形）", "Lasso excerpt (freehand / rectangle)")} title={t("套索摘录（点击选择自由套索或矩形套索）", "Lasso excerpt (click to choose freehand or rectangle)")}
            data-control-id="document.immersive.excerpt" aria-pressed={tool==="lassoExcerpt"||tool==="rectExcerpt"} aria-haspopup="menu" disabled={!supportedTools.includes("lassoExcerpt")}
            onClick={e=>showMenu(e,[
              {title:t("自由套索摘录","Freehand Lasso"),checked:tool==="lassoExcerpt",run:()=>onTool("lassoExcerpt")},
              {title:t("矩形套索摘录","Rectangle Lasso"),checked:tool==="rectExcerpt",run:()=>onTool("rectExcerpt")},
            ])}>{tool==="rectExcerpt"?<StudyReaderGlyph kind="marqueeSelect" size={20}/>:<ReaderGlyph kind="lasso" size={20}/>}</button>
        </>}
        {mode==="writing" && <><button type="button" aria-label={t("选择摘录或手写工具", "Choose excerpt or drawing tool")} data-control-id="document.immersive.writing.tools" onClick={e=>showMenu(e,[
          ...toolsForReader.filter(([kind])=>supportedTools.includes(kind)).map(([kind,,zh,en])=>({title:t(zh,en),checked:tool===kind,run:()=>onTool(kind)})),{title:t("阅读设置…","Reader settings…"),run:onAppearance}
        ])}><ReaderGlyph kind={tool==="eraser"?"eraser":tool==="highlighter"?"highlighter":"pen"} size={20}/></button>
          {button(t("撤销", "Undo"), "document.immersive.undo", <ReaderGlyph kind="undo" size={20}/>, actions.undoInk, false, !actions.canUndoInk)}
          {button(t("重做", "Redo"), "document.immersive.redo", <ReaderGlyph kind="redo" size={20}/>, actions.redoInk, false, !actions.canRedoInk)}
        </>}
        {mode==="recall" && <>{button(t("重新遮挡已揭示的摘录", "Mask revealed excerpts again"), "document.immersive.recall.reset", <RefreshCw size={20}/>, actions.resetRecall)}{themeButton}</>}
      </>}
      {button(collapsed?t("展开沉浸工具栏", "Expand immersive toolbar"):t("收起沉浸工具栏", "Collapse immersive toolbar"), "document.immersive.tools.collapse", <ReaderGlyph kind="ellipsis" size={20}/>, ()=>setCollapsed(v=>!v))}
    </div>
    {menu && <ActionMenu anchor={menu.anchor} items={menu.items} trigger={menu.trigger} close={closeMenu}/>}
  </>;
}
