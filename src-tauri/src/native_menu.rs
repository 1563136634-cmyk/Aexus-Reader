use crate::menu_context;
use tauri::menu::{MenuBuilder, MenuItemBuilder, SubmenuBuilder, HELP_SUBMENU_ID, WINDOW_SUBMENU_ID};
#[cfg(not(target_os = "windows"))]
use tauri::menu::PredefinedMenuItem;
#[cfg(target_os = "windows")]
use tauri::Manager;

// Win32 renders a tab-separated shortcut column independently of its accelerator table.
// These captions keep the shortcuts owned by DOM keyboard routing.
fn dom_shortcut_caption(label: &'static str, shortcut: &str) -> std::borrow::Cow<'static, str> {
    if cfg!(target_os = "windows") {
        format!("{label}\t{shortcut}").into()
    } else {
        label.into()
    }
}

pub(crate) fn install_native_menu<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>, language: &str,
) -> tauri::Result<()> {
    let label = |zh: &'static str, en: &'static str| if language.starts_with("en") { en } else { zh };
    #[cfg(target_os = "macos")]
    let app_submenu = SubmenuBuilder::new(app, "Aexus Reader")
        .about(None)
        .text("help.check_updates", label("检查更新…", "Check for Updates…"))
        .separator()
        .services()
        .separator()
        .hide()
        .hide_others()
        .show_all()
        .separator()
        .text("app.quit", label("退出 Aexus Reader", "Quit Aexus Reader"))
        .build()?;

    let export_submenu = SubmenuBuilder::with_id(app, "context.exports", label("导出学习集", "Export Study Set"))
        .text("export.md", label("导出到 Markdown / Obsidian (.md)…", "Markdown / Obsidian (.md)…"))
        .text("export.apkg", label("导出卡片到 Anki (.apkg)…", "Anki Deck (.apkg)…"))
        .text("export.opml", label("导出到 OPML 大纲 (.opml)…", "OPML Outline (.opml)…"))
        .separator()
        .text("export.pdf", label("导出带批注 PDF (.pdf)…", "Annotated PDF (.pdf)…"))
        .text("export.mind_png", label("导出高清脑图长图 (.png)…", "High-resolution Mind Map (.png)…"))
        .text("export.xmind", label("导出脑图工作簿 (.xmind)…", "XMind Workbook (.xmind)…"))
        .text("export.svg", label("导出矢量脑图 (.svg)…", "Vector Map (.svg)…"))
        .text("export.opkg", label("导出开放学习包 (.opkg)…", "Open Study Package (.opkg)…"))
        .build()?;

    let file_submenu = SubmenuBuilder::new(app, label("文件", "File"))
        .text("file.new_study", label("新建脑图笔记本…", "New Study Set…"))
        .text("file.new_folder", label("新建文件夹…", "New Folder…"))
        .text("file.open_mindmap", label("打开独立脑图…", "Open Mind Map…"))
        .text("file.new_notebook", label("新建空白笔记本…", "New Blank Notebook…"))
        .separator()
        .text("file.import_docs", label("导入文档 (PDF / EPUB / Markdown / Office / 图片)…", "Import Documents…"))
        .text("file.import_pkg", label("导入学习包 (.xmind / .opkg / .marginpkg)…", "Import Study Package…"))
        .separator()
        .item(&export_submenu)
        .text("file.export_document_pdf", label("导出文档批注 PDF…", "Export Annotated Document PDF…"))
        .separator()
        .close_window()
        .build()?;

    let select_all = MenuItemBuilder::with_id(
        "edit.select_all",
        dom_shortcut_caption(label("全选", "Select All"), "Ctrl+A"),
    );
    #[cfg(target_os = "macos")]
    let select_all = select_all.accelerator("CmdOrCtrl+A");
    let edit_submenu = SubmenuBuilder::with_id(app, label("edit.zh", "edit.en"), label("编辑", "Edit"))
        .undo_with_text(label("撤销", "Undo"))
        .redo_with_text(label("重做", "Redo"))
        .separator()
        .cut_with_text(label("剪切", "Cut"))
        .copy_with_text(label("复制", "Copy"))
        .paste_with_text(label("粘贴", "Paste"))
        .item(&select_all.build(app)?)
        .build()?;

    let theme_picker_submenu = SubmenuBuilder::new(app, label("界面模板", "Appearance"))
        .check("theme.lightWhite", label("白色", "Light"))
        .check("theme.warmParchment", label("棕褐色", "Sepia"))
        .check("theme.softGray", label("灰色", "Gray"))
        .check("theme.darkBlack", label("暗黑", "Dark"))
        .check("theme.eyeCareGreen", label("绿色", "Green"))
        .separator()
        .check("reader.preserve_image_colors", label("暗黑模式下图片颜色校正", "Preserve Image Colors in Dark Mode"))
        .build()?;

    #[cfg(target_os = "windows")]
    let fullscreen = MenuItemBuilder::with_id("window.fullscreen", label("切换全屏", "Toggle Full Screen"))
        .handler(|item: &tauri::menu::MenuItem<R>, _| {
            if let Some(window) = item.app_handle().get_webview_window("main") {
                if let Err(error) = window.is_fullscreen().and_then(|active| window.set_fullscreen(!active)) {
                    eprintln!("Could not change full-screen mode: {error}");
                }
            }
        })
        .build(app)?;
    #[cfg(not(target_os = "windows"))]
    let fullscreen = PredefinedMenuItem::fullscreen(app, Some(label("进入全屏", "Enter Full Screen")))?;

    let split_menu = SubmenuBuilder::with_id(app, "context.split", label("对照与分屏方向", "Split Orientation"))
        .check("study.split.leftMapRightDoc", label("左脑图 · 右文档（经典）", "Map Left, Document Right (Classic)"))
        .check("study.split.leftDocRightMap", label("左文档 · 右脑图", "Document Left, Map Right"))
        .check("study.split.topDocBottomMap", label("上文档 · 下脑图", "Document Above, Map Below"))
        .check("study.split.topMapBottomDoc", label("上脑图 · 下文档", "Map Above, Document Below"))
        .build()?;

    let view_submenu = SubmenuBuilder::new(app, label("显示", "View"))
        .text("nav.documents", dom_shortcut_caption(label("文档", "Documents"), "Ctrl+1"))
        .text("nav.study_sets", dom_shortcut_caption(label("学习集", "Study Sets"), "Ctrl+2"))
        .text("nav.review", dom_shortcut_caption(label("复习卡片组", "Review Decks"), "Ctrl+3"))
        .text("nav.versions", dom_shortcut_caption(label("本地版本库", "Version History"), "Ctrl+4"))
        .text("nav.backup", dom_shortcut_caption(label("备份与恢复", "Backup and Restore"), "Ctrl+5"))
        .separator()
        .item(&theme_picker_submenu)
        .text("theme.cycle", label("切换界面模板", "Cycle Appearance"))
        .text("study.toggle_inspector", label("格式与骨架检查器", "Format and Structure Inspector"))
        .text("study.toggle_card_inspector", label("卡片编辑器", "Card Editor"))
        .item(&split_menu)
        .text("study.cycle_split", label("切换四向分屏方向", "Rotate Split View"))
        .text("view.toggle_sidebar", label("显示 / 隐藏左侧栏", "Toggle Sidebar"))
        .item(&fullscreen)
        .build()?;

    let review_submenu = SubmenuBuilder::new(app, label("复习与搜索", "Review and Search"))
        .text("review.sync_current", label("添加到复习（同步当前学习集卡片）", "Add to Review (Sync Current Study Set Cards)"))
        .separator()
        .check("review.algorithm.fsrs", "FSRS v5")
        .check("review.algorithm.sm2", "SM-2")
        .separator()
        .text("search.omni", label("搜索全文、OCR 与卡片批注…", "Search Full Text, OCR and Card Notes…"))
        .text("search.advanced", label("高级联合搜索…", "Advanced Search…"))
        .separator()
        .text("review.start_all", label("开始 FSRS 科学复习", "Review Due Cards"))
        .build()?;

    let topic_submenu = SubmenuBuilder::with_id(app, "context.topics", label("主题", "Topic"))
        .text("study.add_sibling", label("新建同级主题", "New Sibling Topic"))
        .text("study.add_child", label("新建子主题", "New Child Topic"))
        .separator()
        .text("study.add_relationship", label("联系", "Relationship"))
        .text("study.add_boundary", label("外框", "Boundary"))
        .text("study.add_summary", label("概要", "Summary"))
        .build()?;

    let mind_modes_submenu = SubmenuBuilder::with_id(app, "context.mind_modes", label("思维导图", "Mind Map"))
        .text("mind.mode_map", label("思维导图画布", "Map Canvas"))
        .text("mind.mode_outline", label("大纲视图", "Outline"))
        .text("mind.mode_tasks", label("任务看板", "Task Board"))
        .text("mind.mode_code", label("Markdown / Mermaid 实时代码", "Markdown / Mermaid Live Code"))
        .build()?;

    let minimize = MenuItemBuilder::with_id("window.minimize", label("最小化窗口", "Minimize Window"));
    #[cfg(target_os = "macos")]
    let minimize = minimize.accelerator("Ctrl+Super+M");
    let window_submenu = SubmenuBuilder::with_id(app, WINDOW_SUBMENU_ID, label("窗口", "Window"))
        .item(&minimize.build(app)?)
        .maximize_with_text(label("缩放窗口", "Zoom"))
        .build()?;

    let help_submenu = SubmenuBuilder::with_id(app, HELP_SUBMENU_ID, label("帮助", "Help"))
        .text("help.shortcuts", dom_shortcut_caption(label("快捷键指南", "Keyboard Shortcuts"), "Ctrl+/"))
        .separator()
        .text("help.check_updates", label("检查更新…", "Check for Updates…"))
        .build()?;

    let builder = MenuBuilder::new(app);
    #[cfg(target_os = "macos")]
    let builder = builder.item(&app_submenu);

    let menu = builder
        .item(&file_submenu)
        .item(&edit_submenu)
        .item(&view_submenu)
        .item(&review_submenu)
        .item(&topic_submenu)
        .item(&mind_modes_submenu)
        .item(&window_submenu)
        .item(&help_submenu)
        .build()?;
    menu_context::install(menu)
}
