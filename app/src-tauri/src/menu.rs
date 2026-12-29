//! Native macOS application menu. Menu items only carry a `menu:`-prefixed
//! id — `lib.rs` forwards it to the front end over `menu://action` and the web
//! UI runs the matching action, so all behavior stays in `main.ts` and this
//! file only describes the structure (spec: thin IPC shell).

#[cfg(target_os = "macos")]
use tauri::menu::{AboutMetadata, SubmenuBuilder};
use tauri::menu::{Menu, MenuItem, MenuItemBuilder};
use tauri::{AppHandle, Runtime};

/// Menu item with an optional accelerator, bound to a `menu:`-prefixed id.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn mi<R: Runtime>(
    app: &AppHandle<R>,
    id: &str,
    label: &str,
    accel: Option<&str>,
) -> tauri::Result<MenuItem<R>> {
    let mut b = MenuItemBuilder::with_id(id, label);
    if let Some(a) = accel {
        b = b.accelerator(a);
    }
    b.build(app)
}

#[cfg(target_os = "macos")]
pub fn build<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let about = AboutMetadata {
        name: Some("LogLume".into()),
        version: Some(env!("CARGO_PKG_VERSION").into()),
        ..Default::default()
    };

    // App menu (LogLume): About / Services / Hide / Quit. Predefined items
    // follow the system locale by default, so Chinese labels are forced via
    // the `_with_text` variants (no system language change required).
    let app_menu = SubmenuBuilder::new(app, "LogLume")
        .about_with_text("关于 LogLume", Some(about))
        .separator()
        .services_with_text("服务")
        .separator()
        .hide_with_text("隐藏 LogLume")
        .hide_others_with_text("隐藏其他")
        .show_all_with_text("全部显示")
        .separator()
        .item(&mi(app, "menu:quit", "退出 LogLume", Some("CmdOrCtrl+Q"))?)
        .build()?;

    // 文件: open / save / close / recents. Accelerators mirror the default
    // keymap (keymap.ts DEFAULT_BINDINGS; macOS consumes menu keys before the
    // webview sees them, so there is no double dispatch).
    let file = SubmenuBuilder::new(app, "文件")
        .item(&mi(app, "menu:new", "新建文档", Some("CmdOrCtrl+N"))?)
        .item(&mi(app, "menu:open", "打开文件…", Some("CmdOrCtrl+O"))?)
        .item(&mi(
            app,
            "menu:quick-open",
            "快速打开…",
            Some("CmdOrCtrl+P"),
        )?)
        .item(&mi(app, "menu:open-monitor", "打开并监控日志…", None)?)
        .item(&mi(app, "menu:open-mf4", "打开 MF4 测量数据…", None)?)
        .item(&mi(app, "menu:open-blf", "打开 BLF 报文记录…", None)?)
        .item(&mi(app, "menu:viewer", "打开文档查看器…", None)?)
        .item(&mi(app, "menu:ocr-image", "图片转文字…（本地 OCR）", None)?)
        .separator()
        .item(&mi(app, "menu:save", "保存", Some("CmdOrCtrl+S"))?)
        .item(&mi(
            app,
            "menu:save-as",
            "另存为…",
            Some("CmdOrCtrl+Shift+S"),
        )?)
        .separator()
        .item(&mi(
            app,
            "menu:save-all",
            "全部保存",
            Some("CmdOrCtrl+Alt+S"),
        )?)
        .separator()
        .item(&mi(app, "menu:close", "关闭当前文档", Some("CmdOrCtrl+W"))?)
        .item(&mi(
            app,
            "menu:reopen",
            "重新打开关闭的标签",
            Some("CmdOrCtrl+Shift+T"),
        )?)
        .separator()
        .item(&mi(app, "menu:recent-clear", "清除最近文件记录", None)?)
        .build()?;

    // 编辑: native clipboard / text-editing items (drive the webview).
    let edit = SubmenuBuilder::new(app, "编辑")
        .undo_with_text("撤销")
        .redo_with_text("重做")
        .separator()
        .cut_with_text("剪切")
        .copy_with_text("复制")
        .paste_with_text("粘贴")
        .select_all_with_text("全选")
        .build()?;

    // 查看: search/jump, font zoom, layout toggles, fullscreen.
    let view = SubmenuBuilder::new(app, "查看")
        .item(&mi(
            app,
            "menu:palette",
            "命令面板…",
            Some("CmdOrCtrl+Shift+P"),
        )?)
        .item(&mi(
            app,
            "menu:query",
            "行过滤 / 高亮命中…",
            Some("CmdOrCtrl+Shift+F"),
        )?)
        .item(&mi(app, "menu:jump", "跳转到行…", Some("CmdOrCtrl+G"))?)
        .separator()
        .item(&mi(app, "menu:nav-back", "后退到上一个位置", None)?)
        .item(&mi(app, "menu:nav-forward", "前进到下一个位置", None)?)
        .item(&mi(app, "menu:nav-edit", "回到上次编辑位置", None)?)
        .item(&mi(app, "menu:nav-list", "跳转历史…", None)?)
        .item(&mi(app, "menu:symbol-list", "函数列表…", None)?)
        .separator()
        // WebView handles the configurable F2 bindings.
        .item(&mi(app, "menu:bookmark-list", "书签列表…", None)?)
        .item(&mi(app, "menu:bookmark-toggle", "切换当前行书签", None)?)
        .item(&mi(app, "menu:bookmark-next", "下一条书签", None)?)
        .item(&mi(app, "menu:bookmark-prev", "上一条书签", None)?)
        .item(&mi(app, "menu:bookmark-clear", "清除当前文档书签", None)?)
        .separator()
        .item(&mi(
            app,
            "menu:replace-preview",
            "查找并替换（预览）…",
            None,
        )?)
        .item(&mi(
            app,
            "menu:replace-tabs",
            "在多个文档中替换（预览）…",
            None,
        )?)
        .item(&mi(app, "menu:replace-undo", "撤销上次多文档替换…", None)?)
        .item(&mi(app, "menu:replace-redo", "重做上次多文档替换…", None)?)
        .item(&mi(app, "menu:compare", "文件对比…", None)?)
        .item(&mi(
            app,
            "menu:fif",
            "在文件中查找…",
            Some("CmdOrCtrl+Shift+H"),
        )?)
        .item(&mi(app, "menu:fif-tabs", "在已打开文档中查找…", None)?)
        .item(&mi(app, "menu:fif-next", "下一处文件查找结果", Some("F4"))?)
        .item(&mi(
            app,
            "menu:fif-prev",
            "上一处文件查找结果",
            Some("Shift+F4"),
        )?)
        .separator()
        .item(&mi(app, "menu:wrap", "切换自动换行", None)?)
        .item(&mi(app, "menu:font-in", "放大字体", None)?)
        .item(&mi(app, "menu:font-out", "缩小字体", None)?)
        .item(&mi(app, "menu:font-reset", "重置字体", None)?)
        .separator()
        .item(&mi(app, "menu:sidebar", "显示 / 隐藏侧栏", None)?)
        .item(&mi(app, "menu:inspector", "显示 / 隐藏文档信息栏", None)?)
        .separator()
        .fullscreen_with_text("进入全屏")
        .build()?;

    // 数据: CAN dock / DBC / CAN export / parser dock / scripts.
    let data = SubmenuBuilder::new(app, "数据")
        .item(&mi(app, "menu:toggle-monitor", "切换当前日志监控", None)?)
        .item(&mi(app, "menu:monitor-alerts", "日志实时提醒…", None)?)
        .item(&mi(app, "menu:monitor-overview", "日志监控总览…", None)?)
        .item(&mi(app, "menu:can-panel", "报文面板：显示 / 隐藏", None)?)
        .item(&mi(app, "menu:can-trace", "CAN 趋势图…", None)?)
        .item(&mi(app, "menu:can-timing", "CAN 周期检查…", None)?)
        .item(&mi(app, "menu:can-limits", "CAN 信号越界检查…", None)?)
        .item(&mi(app, "menu:can-regex", "CAN 正则试跑与规则…", None)?)
        .item(&mi(app, "menu:can-import", "导入 DBC…", None)?)
        .item(&mi(app, "menu:dbc-browser", "DBC 浏览器与导入告警…", None)?)
        .item(&mi(app, "menu:can-parse", "解析当前文档为报文", None)?)
        .item(&mi(app, "menu:can-snippet", "识别选中为报文", None)?)
        .separator()
        .item(&mi(app, "menu:can-export-csv", "导出报文 CSV…", None)?)
        .item(&mi(app, "menu:can-export-jsonl", "导出报文 JSONL…", None)?)
        .separator()
        .item(&mi(app, "menu:csv-view", "分隔符表格…", None)?)
        .item(&mi(app, "menu:issue-summary", "离线错误汇总…", None)?)
        .item(&mi(
            app,
            "menu:parser-panel",
            "日志和插件解析为表格…",
            None,
        )?)
        .item(&mi(app, "menu:regex-table", "自定义正则解析为表格…", None)?)
        .item(&mi(app, "menu:script", "脚本管理器…", None)?)
        .build()?;

    // 设置: themes + keymap UI.
    let settings = SubmenuBuilder::new(app, "设置")
        .item(&mi(app, "menu:theme-light", "主题：浅色", None)?)
        .item(&mi(app, "menu:theme-dark", "主题：暗黑", None)?)
        .item(&mi(
            app,
            "menu:theme-vampire",
            "主题：吸血鬼 (Dracula)",
            None,
        )?)
        .item(&mi(app, "menu:theme-auto", "主题：跟随系统", None)?)
        .separator()
        .item(&mi(app, "menu:keymap", "快捷键设置…", None)?)
        .build()?;

    // 窗口: native window management.
    let window = SubmenuBuilder::new(app, "窗口")
        .minimize_with_text("最小化")
        .maximize_with_text("缩放")
        .separator()
        .item(&mi(app, "menu:tab-next", "下一个标签", None)?)
        .item(&mi(app, "menu:tab-prev", "上一个标签", None)?)
        .item(&mi(app, "menu:tab-left", "向左移动标签", None)?)
        .item(&mi(app, "menu:tab-right", "向右移动标签", None)?)
        .separator()
        .bring_all_to_front_with_text("前置全部窗口")
        .build()?;

    Menu::with_items(
        app,
        &[&app_menu, &file, &edit, &view, &data, &settings, &window],
    )
}

#[cfg(not(target_os = "macos"))]
pub fn build<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    Menu::new(app)
}

/// macOS injects AutoFill / Start Dictation… / Emoji & Symbols into any menu
/// carrying text-editing items, labelled in the *bundle's* localization (this
/// app ships none, so they came up English next to our Chinese items). Drop
/// them once the menu is installed so the Edit menu stays fully Chinese.
#[cfg(target_os = "macos")]
pub fn strip_system_edit_items() {
    use objc2::MainThreadMarker;
    use objc2_app_kit::NSApplication;

    let Some(mtm) = MainThreadMarker::new() else {
        return;
    };
    let app = NSApplication::sharedApplication(mtm);
    let Some(main_menu) = app.mainMenu() else {
        return;
    };
    for i in 0..main_menu.numberOfItems() {
        let Some(top) = main_menu.itemAtIndex(i) else {
            continue;
        };
        let Some(submenu) = top.submenu() else {
            continue;
        };
        // Walk backwards so removing items never shifts the pending indices.
        for j in (0..submenu.numberOfItems()).rev() {
            let Some(item) = submenu.itemAtIndex(j) else {
                continue;
            };
            let action = item
                .action()
                .map(|sel| sel.name().to_string_lossy().into_owned())
                .unwrap_or_default();
            let title = item.title().to_string();
            if action == "startDictation:"
                || action == "orderFrontCharacterPalette:"
                || title == "AutoFill"
                || title.starts_with("Start Dictation")
                || title.starts_with("Emoji")
            {
                #[cfg(debug_assertions)]
                eprintln!("[menu] removed system item: {title}");
                submenu.removeItemAtIndex(j);
            }
        }
    }
}
