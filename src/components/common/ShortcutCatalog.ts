import { THEME_OPTIONS } from "../../types/themePresets";

export type ShortcutText = readonly [zh: string, en: string];

const themeNames: ShortcutText = [
  THEME_OPTIONS.map(option => option.label).join(" / "),
  THEME_OPTIONS.map(option => option.preset === "lightWhite" ? "White" : option.englishLabel).join(" / "),
];

export interface ShortcutEntry {
  id: string;
  keys: string;
  title: ShortcutText;
  detail: ShortcutText;
  windowsDetail?: ShortcutText;
}

export interface ShortcutGroup {
  id: string;
  title: ShortcutText;
  entries: readonly ShortcutEntry[];
}

// Layout follows ShortcutCheatSheetHUDView; map bindings follow the active MapCanvasInteraction route.
// Keep each description tied to an implemented action, including platform context.
export const SHORTCUT_GROUPS: readonly ShortcutGroup[] = [
  {
    id: "navigation", title: ["全局与导航", "Navigation"],
    entries: [
      { id: "nav.lib", keys: "Mod+1 / Mod+2 / Mod+3",
        title: ["切换主库核心分区", "Switch library sections"],
        detail: ["切换文档、学习集和复习", "Open documents, study sets, or review"],
        windowsDetail: ["在主库切换文档、学习集和复习；学习视图内 Ctrl+1–6 切换工作区模式", "Switch library sections; inside a study workspace, Ctrl+1–6 selects its view mode"] },
      { id: "nav.new", keys: "Mod+N / Mod+Shift+N",
        title: ["新建学习集 / 文件夹", "New study set / folder"],
        detail: ["新建学习集，或在文库创建分类文件夹", "Create a study set, or add a folder in the library"] },
      { id: "nav.import", keys: "Mod+O",
        title: ["导入文档或学习集备份", "Import documents or study backups"],
        detail: ["导入 PDF / EPUB / Markdown / 图片或学习集备份", "Import PDF, EPUB, Markdown, images, or a study backup"] },
      { id: "nav.search", keys: "Mod+K / Mod+Shift+F",
        title: ["全局搜索文档与卡片", "Search documents and cards"],
        detail: ["搜索文档、摘录、卡片和批注", "Find documents, excerpts, cards, and annotations"] },
      { id: "nav.hud", keys: "Mod+/",
        title: ["快捷键指南面板", "Keyboard shortcut guide"],
        detail: ["打开或关闭速查；脑图画布中同一按键用于折叠分支", "Toggle this guide; in the map canvas, the same keys fold branches"] },
    ],
  },
  {
    id: "workspace", title: ["学习工作区", "Study workspace"],
    entries: [
      { id: "ws.modes", keys: "Ctrl+1 ~ Ctrl+6",
        title: ["学习视图与分屏切换", "Switch study views and split layout"],
        detail: ["脑图分屏 / 纯阅读 / 纯脑图 / 文档+大纲 / 纯大纲 / 复习", "Split map, reader, map, document and outline, outline, or review"] },
      { id: "ws.bidoc", keys: "Mod+Alt+S",
        title: ["双文并排对照", "Compare two documents"],
        detail: ["并排对照精读当前学习集中的两篇关联文档", "Read two linked documents side by side in the current study set"] },
      { id: "ws.theme", keys: "Mod+Shift+T",
        title: ["切换 5 套界面主题", "Cycle the five interface themes"],
        detail: themeNames },
      { id: "ws.drawer", keys: "Mod+0",
        title: ["文档抽屉 / 脑图适应窗口", "Page finder / fit mind map"],
        detail: ["阅读时展开或收起文档抽屉；纯脑图时缩放适应全图", "Toggle the page finder while reading, or fit the complete map in map-only view"] },
      { id: "ws.inspector", keys: "Mod+Alt+I",
        title: ["打开/关闭卡片编辑器", "Toggle the card editor"],
        detail: ["编辑卡片标题、合并摘录、填空遮罩、公式批注与 #标签", "Edit card titles, merged excerpts, cloze masks, formulas, and tags"] },
      { id: "ws.research", keys: "Shift+S / Mod+Shift+D",
        title: ["研究浏览器与词典侧栏", "Research browser and dictionary"],
        detail: ["网页研究、词典、术语引用与全库关联", "Research the web, look up terms, and follow library references"] },
      { id: "ws.recall", keys: "Shift+Z / Mod+Shift+M",
        title: ["回忆模式（遮挡荧光笔）", "Recall mode (hide highlights)"],
        detail: ["遮盖文档高亮与卡片重点挖空进行主动回忆自测", "Mask highlighted excerpts and cloze content for active recall"] },
      { id: "ws.page", keys: "Mod+G",
        title: ["快速页码与书签跳转", "Jump to a page or bookmark"],
        detail: ["输入目标页码，快速定位到原文", "Enter a page number to navigate directly to the source"] },
      { id: "ws.history", keys: "Mod+[ / Mod+]",
        title: ["阅读位置后退 / 前进", "Go back / forward in reading history"],
        detail: ["跨页回源跳转后一键返回原精读位置", "Return to earlier reading positions after following a source"] },
    ],
  },
  {
    id: "excerpts", title: ["摘录与 OCR", "Excerpts and OCR"],
    entries: [
      { id: "ex.quick", keys: "Mod+E",
        title: ["一键摘录并加入脑图", "Create an excerpt and add it to the map"],
        detail: ["将当前选中文本或框选区域摘录并挂载到脑图", "Excerpt the selected text or region and attach it to the map"] },
      { id: "ex.ocr", keys: "Mod+Shift+O",
        title: ["识别框选文字", "Recognize text in a selected region"],
        detail: ["将框选区域的文字转为可编辑摘录", "Turn text in the selected region into an editable excerpt"] },
      { id: "ex.cloze", keys: "Mod+Shift+C",
        title: ["划重点 / 设为填空", "Highlight / create a cloze"],
        detail: ["遮挡选中的重点，复习时逐项揭示", "Mask important content and reveal it during review"] },
    ],
  },
  {
    id: "mindmap", title: ["脑图与大纲", "Mind map and outline"],
    entries: [
      { id: "mm.sibling", keys: "Return",
        title: ["新建同级卡片", "Create a sibling card"],
        detail: ["在当前选中脑图卡片或大纲行下方新建同级卡片", "Add a sibling below the selected map card or outline row"] },
      { id: "mm.child", keys: "Tab",
        title: ["新建子卡片 / 大纲缩进", "Create a child / indent an outline row"],
        detail: ["脑图中创建子卡片；大纲缩进当前行，根节点则创建子节点", "Create a child in the map; indent an outline row, or add a child to its root"] },
      { id: "mm.parent", keys: "Shift+Tab / Mod+Return",
        title: ["插入父节点 / 大纲提升", "Insert a parent / outdent an outline row"],
        detail: ["画布两键均插入父节点；大纲 Shift+Tab 提升层级，组合回车插入父节点", "Both insert a parent in the canvas; in the outline, Shift+Tab outdents and modified Return inserts a parent"] },
      { id: "mm.edit", keys: "Space / F2",
        title: ["编辑当前节点标题", "Edit the selected topic title"],
        detail: ["选中节点后进入行内编辑；按住空格拖动画布后松开保持浏览", "Edit the selected topic inline; releasing Space after panning keeps the canvas in browse mode"] },
      { id: "mm.focusbranch", keys: "Mod+;",
        title: ["聚焦分支 / 退出焦点", "Focus a branch / exit focus"],
        detail: ["仅展示选中分支子树，并可返回完整脑图", "Show the selected branch, then return to the full map"] },
      { id: "mm.frame", keys: "Mod+Shift+B",
        title: ["新建脑图外框", "Create a map boundary"],
        detail: ["在脑图画布中用外框聚合选中的知识分支", "Group selected branches inside a boundary in the map canvas"] },
      { id: "mm.relationship", keys: "Mod+L",
        title: ["建立节点联系", "Create a relationship"],
        detail: ["脑图画布中从选中节点开始交互式连接", "Start an interactive relationship from the selected topic in the map canvas"] },
      { id: "mm.fold", keys: "Mod+/ / Mod+Shift+/",
        title: ["折叠 / 展开分支", "Collapse / expand a branch"],
        detail: ["画布中折叠当前分支；加 Shift 切换全部后代，大纲支持当前分支", "Toggle the branch in the canvas; add Shift for all descendants. The outline supports the current branch"] },
    ],
  },
  {
    id: "review", title: ["间隔重复复习", "Spaced repetition"],
    entries: [
      { id: "ws.genflash", keys: "Mod+Shift+R",
        title: ["加入复习卡片组", "Sync the study set to review"],
        detail: ["扫描当前学习集脑图与填空摘录，同步至复习队列", "Sync map cards and cloze excerpts from the current study set"] },
      { id: "rv.flip", keys: "Space / Tab",
        title: ["显示答案 / 逐项揭示填空", "Show answers / reveal cloze groups"],
        detail: ["Space 翻面或按当前模式揭示填空；未翻面时 Tab 揭示下一组", "Space flips the card or reveals cloze content in the current mode; before flipping, Tab reveals the next group"] },
      { id: "rv.rate", keys: "1 / 2 / 3 / 4",
        title: ["为复习卡片评分", "Rate the review card"],
        detail: ["1 重来 · 2 困难 · 3 良好 · 4 简单", "1 Again · 2 Hard · 3 Good · 4 Easy"] },
    ],
  },
];

export function hasPrimaryModifier(
  e: Pick<KeyboardEvent, "metaKey" | "ctrlKey">,
  platform: string,
): boolean {
  return platform === "macos" ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
}

export function shortcutKeyLabel(keys: string, mac: boolean) {
  if (!mac) return keys.replace(/Mod/g, "Ctrl").replace(/Return/g, "Enter");
  return keys.replace(/(?:(?:Mod|Ctrl|Shift|Alt)\+)+/g, modifiers =>
    (modifiers.includes("Ctrl+") ? "⌃" : "") +
    (modifiers.includes("Alt+") ? "⌥" : "") +
    (modifiers.includes("Shift+") ? "⇧" : "") +
    (modifiers.includes("Mod+") ? "⌘" : ""));
}
