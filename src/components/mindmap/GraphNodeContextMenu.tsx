import { Fragment, useId, useLayoutEffect, useState, type KeyboardEvent } from "react";
import type { LayoutNode, SkeletonDescriptor, SkeletonKey, Topic } from "../../types/aexus";
import type { NativeMenuSpec } from "../../api/nativeContextMenu";
import { GraphContextSubmenu } from "./GraphContextMenu";
import "./GraphNodeContextMenu.css";

type MenuAction = () => void;
export type GraphCopyFormat = "markdown" | "mermaid" | "png" | "svg";
export type GraphTopicSortOrder = "titleAsc" | "titleDesc" | "priority" | "dueDate" | "progress";

/** Only real owner capabilities appear; clipboard writes and workbook transactions stay with the owner. */
export interface GraphNodeMenuActions {
  child?: MenuAction;
  sibling?: MenuAction;
  siblingBefore?: MenuAction;
  parent?: MenuAction;
  callout?: MenuAction;
  boundary?: MenuAction;
  summary?: MenuAction;
  relationship?: MenuAction;
  notes?: MenuAction;
  labels?: MenuAction;
  link?: MenuAction;
  task?: MenuAction;
  cut?: MenuAction;
  copy?: MenuAction;
  paste?: MenuAction;
  duplicate?: MenuAction;
  delete?: MenuAction;
  copyStyle?: MenuAction;
  pasteStyle?: MenuAction;
  resetStyle?: MenuAction;
  focus?: MenuAction;
  collapse?: MenuAction;
  expandSubtree?: MenuAction;
  collapseSubtree?: MenuAction;
  expandAll?: MenuAction;
  collapseAll?: MenuAction;
  detachFloating?: MenuAction;
  newSheetFromBranch?: MenuAction;
  copyAs?: Partial<Record<GraphCopyFormat, MenuAction>>;
  sortSubtopics?: (order: GraphTopicSortOrder) => void;
  structure?: (value: SkeletonKey | null) => void;
}

export interface GraphNodeContextMenuProps {
  menuNode: LayoutNode;
  topic?: Topic;
  selectionCount: number;
  rootID: string;
  sheetSkeleton: SkeletonKey;
  skeletons?: readonly SkeletonDescriptor[];
  readOnly: boolean;
  focusID?: string | null;
  text: (zh: string, en: string) => string;
  command?: "⌘" | "Ctrl+";
  actions: GraphNodeMenuActions;
  onDismiss: () => void;
  selectionGuard?: () => boolean;
}

interface Command {
  kind: "command";
  id: string;
  label: string;
  action: MenuAction | undefined;
  shortcut?: string;
  checked?: boolean;
  disabled?: boolean;
}
interface Submenu { kind: "submenu"; id: string; label: string; groups: Command[][] }
type Item = Command | Submenu;

function command(id: string, label: string, action?: MenuAction, shortcut?: string): Command | null {
  return action ? { kind: "command", id, label, action, shortcut } : null;
}
function group(...items: (Command | null)[]): Command[] {
  return items.filter((item): item is Command => item !== null);
}
function submenu(id: string, label: string, groups: Command[][]): Submenu | null {
  const populated = groups.filter(items => items.length > 0);
  return populated.length ? { kind: "submenu", id, label, groups: populated } : null;
}
function menuGroup(...items: (Item | null)[]): Item[] {
  return items.filter((item): item is Item => item !== null);
}

// Menu-local translations follow active MapCanvasInteraction; available structures come from the owner's catalog.
const structureLabels: Record<SkeletonKey, readonly [string, string]> = {
  mindmap: ["思维导图", "Mind Map"], clockwise: ["顺时针导图", "Mind Map · Clockwise"],
  counterclockwise: ["逆时针导图", "Mind Map · Counterclockwise"], right: ["向右导图", "Mind Map · Right"],
  left: ["向左导图", "Mind Map · Left"], logic: ["向右逻辑图", "Logic Chart · Right"],
  logicLeft: ["向左逻辑图", "Logic Chart · Left"], bracket: ["向右括号图", "Brace Map · Right"],
  bracketLeft: ["向左括号图", "Brace Map · Left"], organization: ["组织结构图（向下）", "Org Chart · Down"],
  organizationUp: ["组织结构图（向上）", "Org Chart · Up"], tree: ["向右树形图", "Tree Chart · Right"],
  treeLeft: ["向左树形图", "Tree Chart · Left"], timelineHorizontal: ["水平时间轴", "Timeline · Horizontal"],
  timelineHorizontalUp: ["向上时间轴", "Timeline · Up"], timelineHorizontalDown: ["向下时间轴", "Timeline · Down"],
  timelineVertical: ["垂直时间轴", "Timeline · Vertical"], fishboneRight: ["向右鱼骨图", "Fishbone · Right"],
  fishboneLeft: ["向左鱼骨图", "Fishbone · Left"], matrix: ["矩阵（行优先）", "Matrix · Rows"],
  matrixColumn: ["矩阵（列优先）", "Matrix · Columns"], treeTable: ["水平树形表格", "Tree Table · Horizontal"],
  treeTableVertical: ["垂直树形表格", "Tree Table · Vertical"],
};
const sortLabels: readonly [GraphTopicSortOrder, string, string][] = [
  ["titleAsc", "按标题升序 (A–Z)", "Title (A-Z)"], ["titleDesc", "按标题降序 (Z–A)", "Title (Z-A)"],
  ["priority", "按优先级", "Priority"], ["dueDate", "按截止日期", "Due Date"], ["progress", "按任务进度", "Task Progress"],
];

function Checkmark() {
  return <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.4"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false"><path d="M2 6L4.6 8.5L10 3"/></svg>;
}
function Chevron() {
  return <svg width="8" height="12" viewBox="0 0 8 12" fill="none" stroke="currentColor" strokeWidth="1.2"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false"><path d="M2 2L6 6L2 10"/></svg>;
}

function buildGraphNodeMenuGroups(props: GraphNodeContextMenuProps): Item[][] {
  const { menuNode, topic, actions, readOnly, text } = props;
  const cmd = props.command ?? "⌘", shift = cmd === "⌘" ? "⇧" : "Shift+";
  const enter = cmd === "⌘" ? "↩" : "Enter", tab = cmd === "⌘" ? "⇥" : "Tab";
  const modified = (key: string, modifier: "shift" | "option") => cmd === "⌘"
    ? (modifier === "shift" ? "⇧" : "⌥") + cmd + key : cmd + (modifier === "shift" ? "Shift+" : "Alt+") + key;
  const isRoot = menuNode.id === props.rootID;
  const multiple = props.selectionCount > 1;
  const hasChildren = topic ? topic.children.length > 0 : menuNode.childCount > 0;
  const edit = (action?: MenuAction) => readOnly ? undefined : action;

  const cut = command("cut", text("剪切", "Cut"), edit(actions.cut), cmd + "X");
  if (cut && isRoot && !multiple) cut.disabled = true;
  const copy = command("copy", text("复制", "Copy"), actions.copy, cmd + "C");
  const pasteStyle = command("paste-style", text("粘贴样式", "Paste Style"), edit(actions.pasteStyle), modified("V", "option"));
  const resetStyle = command("reset-style", text("重置样式", "Reset Style"), edit(actions.resetStyle));
  const boundary = command("boundary", text("外框", "Boundary"), edit(actions.boundary), modified("B", "shift"));
  const summary = command("summary", text("概要", "Summary"), edit(actions.summary), cmd + "]");
  const relationship = command("relationship", text("联系", "Relationship"), edit(actions.relationship), modified("R", "shift"));

  if (multiple) {
    return [
      menuGroup(
        boundary ? { ...boundary, label: text("插入外框", "Insert Boundary") } : null,
        summary ? { ...summary, label: text("插入概要", "Insert Summary") } : null,
        props.selectionCount === 2 && relationship ? { ...relationship, label: text("插入联系", "Insert Relationship") } : null,
      ),
      menuGroup(cut, copy, command("delete", text(`删除 ${props.selectionCount} 个主题`, `Delete ${props.selectionCount} Topics`), edit(actions.delete))),
      menuGroup(pasteStyle, resetStyle),
    ];
  }
  const insert = submenu("insert", text("插入", "Insert"), [
    group(
      command("child", text("子主题", "Subtopic"), edit(actions.child), tab),
      command("sibling", text("下方主题", "Topic After"), edit(!isRoot ? actions.sibling : undefined), enter),
      command("sibling-before", text("上方主题", "Topic Before"), edit(!isRoot ? actions.siblingBefore : undefined), shift + enter),
      command("parent", text("父主题", "Parent Topic"), edit(!isRoot ? actions.parent : undefined), cmd + enter),
    ),
    group(command("callout", text("标注", "Callout"), edit(actions.callout)), boundary, summary, relationship),
    group(
      command("notes", text("笔记", "Note"), edit(actions.notes)),
      command("labels", text("标签", "Label"), edit(actions.labels)),
      command("link", text("超链接", "Hyperlink"), edit(actions.link)),
      command("task", text("任务", "Task"), edit(actions.task)),
    ),
  ]);
  const copyAs = submenu("copy-as", text("复制为", "Copy As"), [
    group(
      command("copy-markdown", text("复制分支为 Markdown", "Copy Branch as Markdown"), actions.copyAs?.markdown),
      command("copy-mermaid", text("复制分支为 Mermaid", "Copy Branch as Mermaid"), actions.copyAs?.mermaid),
    ),
    group(
      command("copy-png", text("复制分支为 PNG 图片 (2×)", "Copy Branch as PNG Image (2×)"), actions.copyAs?.png),
      command("copy-svg", text("复制分支为 SVG", "Copy Branch as SVG"), actions.copyAs?.svg),
    ),
  ]);
  const sort = submenu("sort", text("排序子主题", "Sort Subtopics"), [group(...sortLabels.map(([order, zh, en]) =>
    command("sort-" + order, text(zh, en), !readOnly && hasChildren && actions.sortSubtopics ? () => actions.sortSubtopics?.(order) : undefined)))]);
  const inherit = command("inherit", text("继承父级结构", "Inherit Parent Structure"),
    !readOnly && !isRoot && actions.structure ? () => actions.structure?.(null) : undefined);
  if (inherit) inherit.checked = Boolean(topic && topic.skeleton == null);
  const structures = group(...(props.skeletons ?? []).map(({ key }) => {
    const labels = structureLabels[key];
    const entry = command("structure-" + key, text(labels[0], labels[1]),
      !readOnly && actions.structure ? () => actions.structure?.(key) : undefined);
    if (entry) entry.checked = isRoot ? props.sheetSkeleton === key : topic?.skeleton === key;
    return entry;
  }));
  const structure = submenu("structure", isRoot ? text("导图结构", "Map Structure") : text("分支结构", "Branch Structure"),
    [group(inherit), structures]);
  return [
    menuGroup(insert),
    menuGroup(cut, copy, copyAs,
      { kind: "command", id: "paste", label: text("粘贴", "Paste"), action: edit(actions.paste), shortcut: cmd + "V" },
      command("duplicate", text("创建副本", "Duplicate"), edit(!isRoot ? actions.duplicate : undefined), cmd + "D"),
      command("delete", text("删除", "Delete"), edit(!isRoot ? actions.delete : undefined))),
    menuGroup(command("copy-style", text("复制样式", "Copy Style"), actions.copyStyle, modified("C", "option")), pasteStyle, resetStyle),
    menuGroup(
      command("focus", props.focusID === menuNode.id ? text("显示完整导图", "Show Full Map") : text("仅显示此分支", "Show Branch Only"), actions.focus, cmd + ";"),
      command("collapse", (topic?.collapsed ?? menuNode.collapsed) ? text("展开分支", "Unfold Branch") : text("折叠分支", "Fold Branch"),
        edit(hasChildren ? actions.collapse : undefined), cmd + "/"),
      command("expand-subtree", text("展开全部子主题", "Expand All Subtopics"), edit(hasChildren ? actions.expandSubtree : undefined)),
      command("collapse-subtree", text("折叠全部子主题", "Collapse All Subtopics"), edit(hasChildren ? actions.collapseSubtree : undefined)),
      hasChildren ? sort : null,
    ),
    menuGroup(
      command("detach", text("转为自由主题", "Detach to Floating Topic"), edit(!isRoot ? actions.detachFloating : undefined)),
      command("new-sheet", text("从分支新建工作表", "New Sheet from Branch"), edit(!isRoot ? actions.newSheetFromBranch : undefined))),
    menuGroup(structure),
  ];
}

function groupsToNativeSpecs(sections: Item[][], handlers: Map<string, MenuAction>): NativeMenuSpec[] {
  const out: NativeMenuSpec[] = [];
  sections.filter(section => section.length > 0).forEach((section, sectionIndex) => {
    if (sectionIndex > 0) out.push({ kind: "separator" });
    for (const item of section) {
      if (item.kind === "submenu") {
        const subItems = groupsToNativeSpecs(item.groups, handlers);
        if (subItems.length > 0) {
          out.push({ kind: "submenu", label: item.label, enabled: true, items: subItems });
        }
      } else {
        const disabled = Boolean(item.disabled || !item.action);
        if (!disabled && item.action) handlers.set(item.id, item.action);
        out.push({
          kind: "item",
          id: item.id,
          label: item.label,
          enabled: !disabled,
          checked: item.checked,
          accelerator: item.shortcut,
        });
      }
    }
  });
  return out;
}

export function buildGraphNodeNativeMenu(props: GraphNodeContextMenuProps): {
  specs: NativeMenuSpec[];
  handlers: Map<string, MenuAction>;
} {
  const handlers = new Map<string, MenuAction>();
  const specs = groupsToNativeSpecs(buildGraphNodeMenuGroups(props), handlers);
  return { specs, handlers };
}

/** The mounted MindMapCanvas uses the same NSMenu hierarchy in study and standalone workspaces. */
export function GraphNodeContextMenu(props: GraphNodeContextMenuProps) {
  const { menuNode, readOnly } = props;
  const idPrefix = useId();
  const [open, setOpen] = useState<{ id: string; anchor: HTMLButtonElement } | null>(null);
  useLayoutEffect(() => { setOpen(null); }, [menuNode.id, props.selectionCount, readOnly]);
  const groups = buildGraphNodeMenuGroups(props);

  const entries = groups.flat(), current = open ? entries.find(item => item.id === open.id && item.kind === "submenu") : undefined;
  const opened = current?.kind === "submenu" ? current : null;
  function openSubmenu(item: Submenu, anchor: HTMLButtonElement) {
    setOpen(old => old?.id === item.id && old.anchor === anchor ? old : { id: item.id, anchor });
  }
  function closeSubmenu() {
    open?.anchor.focus({ preventScroll: true });
    setOpen(null);
  }
  function keyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    const button = event.target;
    if (event.key === "ArrowRight" && button instanceof HTMLButtonElement) {
      const target = entries.find(item => item.id === button.dataset.menuCommand);
      if (target?.kind === "submenu") {
        event.preventDefault(); event.stopPropagation(); openSubmenu(target, button);
      }
    } else if (open && (event.key === "ArrowLeft" || event.key === "Escape")) {
      event.preventDefault(); event.stopPropagation(); closeSubmenu();
    }
  }
  function perform(action: MenuAction) {
    props.onDismiss();
    if (props.selectionGuard?.() === false) return;
    action();
  }
  function renderGroups(sections: Item[][], side = false) {
    return sections.filter(section => section.length > 0).map((section, sectionIndex) => <Fragment key={section[0].id}>
      {sectionIndex > 0 && <div role="separator" className="gnc-separator"/>}
      <div role="group" className="gnc-group">{section.map(item => {
        const nested = item.kind === "submenu";
        const checked = !nested ? item.checked : undefined;
        const disabled = !nested && (item.disabled || !item.action);
        return <button key={item.id} type="button" role={checked === undefined ? "menuitem" : "menuitemradio"}
          tabIndex={-1} className="gnc-item" data-menu-command={item.id} disabled={disabled}
          aria-checked={checked} aria-haspopup={nested ? "menu" : undefined}
          aria-expanded={nested ? opened?.id === item.id : undefined}
          aria-controls={nested && opened?.id === item.id ? idPrefix + "-" + item.id : undefined}
          onPointerEnter={event => {
            if (nested) openSubmenu(item, event.currentTarget);
            else { if (!side) setOpen(null); if (!disabled) event.currentTarget.focus({ preventScroll: true }); }
          }}
          onClick={event => {
            if (nested) openSubmenu(item, event.currentTarget);
            else if (!disabled && item.action) perform(item.action);
          }}>
          <span className="gnc-check" aria-hidden="true">{checked && <Checkmark/>}</span>
          <span className="gnc-label">{item.label}</span>
          {!nested && item.shortcut && <span className="gnc-shortcut" aria-hidden="true">{item.shortcut}</span>}
          {nested && <span className="gnc-chevron"><Chevron/></span>}
        </button>;
      })}</div>
    </Fragment>);
  }

  return <div className="gnc-menu" onKeyDown={keyDown}>
    {renderGroups(groups)}
    {opened && open && <GraphContextSubmenu id={idPrefix + "-" + opened.id} label={opened.label} anchor={open.anchor} onBack={closeSubmenu}>
      <div className="gnc-menu">{renderGroups(opened.groups, true)}</div>
    </GraphContextSubmenu>}
  </div>;
}
