//! The native menu bar (macOS only). Orchid's own items are forwarded to the
//! UI as a `menu` event carrying the item id; the UI runs the matching command.

use std::collections::HashMap;

use tauri::menu::MenuItemKind;
#[cfg(target_os = "macos")]
use tauri::menu::{CheckMenuItemBuilder, Menu, MenuBuilder, MenuItemBuilder, SubmenuBuilder};
use tauri::{AppHandle, Runtime};

pub const EVENT: &str = "menu";

#[cfg(target_os = "macos")]
pub fn build<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    // An empty accelerator means "no shortcut".
    let item = |id: &str, label: &str, accelerator: &str| {
        let builder = MenuItemBuilder::with_id(id, label);
        if accelerator.is_empty() {
            builder.build(app)
        } else {
            builder.accelerator(accelerator).build(app)
        }
    };
    // One that shows a state with a tick (the view showing, a panel open),
    // set by the UI as it changes (`set_menu_state`).
    let check = |id: &str, label: &str, accelerator: &str| {
        let builder = CheckMenuItemBuilder::with_id(id, label);
        if accelerator.is_empty() {
            builder.build(app)
        } else {
            builder.accelerator(accelerator).build(app)
        }
    };
    let orchid = SubmenuBuilder::new(app, "Orchid")
        .about(None)
        .separator()
        .item(&item("check-for-updates", "Check for Updates…", "")?)
        .item(&item("settings", "Settings…", "CmdOrCtrl+Comma")?)
        .separator()
        .services()
        .separator()
        .hide()
        .hide_others()
        .show_all()
        .separator()
        // Our own Quit, so unsaved notes are saved first (see `quit.rs`).
        .item(&item("quit", "Quit Orchid", "CmdOrCtrl+Q")?)
        .build()?;
    let file = SubmenuBuilder::new(app, "File")
        .item(&item("open-vault", "Open Vault…", "CmdOrCtrl+Shift+O")?)
        .separator()
        .item(&item("new-note", "New Note", "CmdOrCtrl+N")?)
        .item(&item("new-notebook", "New Notebook…", "")?)
        .item(&item("new-source-file", "New Source File…", "")?)
        .item(&item("new-drawing", "New Drawing", "")?)
        .item(&item("new-language", "New Language…", "")?)
        .item(&item("new-web-link", "New Website…", "")?)
        .item(&item("new-tab", "New Tab", "CmdOrCtrl+T")?)
        .item(&item("new-folder", "New Folder", "CmdOrCtrl+Shift+N")?)
        .item(&item("open-web-viewer", "Open Web Viewer…", "")?)
        .item(&item("quick-open", "Quick Open…", "CmdOrCtrl+O")?)
        .item(&item("save", "Save", "CmdOrCtrl+S")?)
        .item(&item("run-file", "Run File", "CmdOrCtrl+R")?)
        .item(&item("compile-file", "Compile to Executable…", "")?)
        .item(&item("rename-note", "Rename File…", "")?)
        .item(&item("delete-note", "Delete File", "")?)
        .item(&item("note-history", "Note History…", "")?)
        .item(&item("export-pdf", "Export as PDF…", "")?)
        .item(&item("export-jupyter", "Export as Jupyter Notebook…", "")?)
        .separator()
        .item(&item(
            "daily-today",
            "Today's Daily Note",
            "CmdOrCtrl+Shift+D",
        )?)
        .separator()
        .item(&item("close-tab", "Close Tab", "CmdOrCtrl+W")?)
        .item(&item(
            "reopen-closed-tab",
            "Reopen Closed Tab",
            "CmdOrCtrl+Shift+T",
        )?)
        .item(&item("close-vault", "Close Vault", "")?)
        .build()?;
    // The web view only gets copy/paste/undo when these items exist.
    let edit = SubmenuBuilder::new(app, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .item(&item(
            "paste-plain",
            "Paste as Plain Text",
            "CmdOrCtrl+Shift+V",
        )?)
        .select_all()
        .separator()
        // Accelerators fire before the web view sees the key, so ⌘F / ⌘G
        // reach the editor only through these items (no double handling).
        .item(&item("find", "Find…", "CmdOrCtrl+F")?)
        .item(&item(
            "find-replace",
            "Find and Replace…",
            "CmdOrCtrl+Alt+F",
        )?)
        .item(&item("find-next", "Find Next", "CmdOrCtrl+G")?)
        .item(&item(
            "find-previous",
            "Find Previous",
            "CmdOrCtrl+Shift+G",
        )?)
        .separator()
        .item(&item(
            "insert-code-block",
            "Insert Code Block",
            "CmdOrCtrl+Shift+C",
        )?)
        .item(&item(
            "fold-all-headings",
            "Fold All Headings",
            "CmdOrCtrl+Shift+[",
        )?)
        .item(&item(
            "unfold-all-headings",
            "Unfold All Headings",
            "CmdOrCtrl+Shift+]",
        )?)
        .item(&item("lint-note", "Format File", "CmdOrCtrl+Alt+L")?)
        .item(&item("lint-vault", "Format Vault", "")?)
        .build()?;
    let view = SubmenuBuilder::new(app, "View")
        .item(&item("command-palette", "Command Palette…", "CmdOrCtrl+P")?)
        .item(&item("search", "Search in Vault", "CmdOrCtrl+Shift+F")?)
        .separator()
        .item(&check("editing-view", "Editing View", "")?)
        .item(&check("toggle-reading", "Reading View", "CmdOrCtrl+E")?)
        .item(&check("toggle-raw", "Raw View", "CmdOrCtrl+Shift+E")?)
        .item(&check(
            "toggle-split-view",
            "Split View",
            "CmdOrCtrl+Alt+E",
        )?)
        .item(&check("toggle-lock", "Lock File", "")?)
        .separator()
        .item(&check("toggle-left-sidebar", "Sidebar", "CmdOrCtrl+B")?)
        .item(&check("toggle-copilot", "Copilot", "CmdOrCtrl+L")?)
        .item(&item("float-copilot", "Float or Dock Copilot", "")?)
        .item(&check("toggle-terminal", "Terminal", "")?)
        .separator()
        .item(&item("split-right", "Split Right", "CmdOrCtrl+\\")?)
        .item(&item("show-outline", "Show Outline", "CmdOrCtrl+Shift+I")?)
        .separator()
        .item(&item("zoom-reset", "Actual Size", "CmdOrCtrl+0")?)
        .item(&item("zoom-in", "Zoom In", "CmdOrCtrl+=")?)
        .item(&item("zoom-out", "Zoom Out", "CmdOrCtrl+-")?)
        .separator()
        .fullscreen()
        .build()?;
    let notebook = SubmenuBuilder::new(app, "Notebook")
        .item(&item("run-all-cells", "Run All Cells", "")?)
        .item(&item("stop-cell", "Stop Cell", "")?)
        .item(&item("clear-outputs", "Clear Outputs", "")?)
        .item(&item("restart-sessions", "Restart Sessions", "")?)
        .build()?;
    let go = SubmenuBuilder::new(app, "Go")
        .item(&item("go-back", "Back", "CmdOrCtrl+[")?)
        .item(&item("go-forward", "Forward", "CmdOrCtrl+]")?)
        .separator()
        .item(&item("show-in-pdf-beside", "Show in PDF Beside", "")?)
        .item(&item(
            "pdf-next-page-beside",
            "Next Page in PDF Beside",
            "CmdOrCtrl+Alt+Shift+Down",
        )?)
        .item(&item(
            "pdf-previous-page-beside",
            "Previous Page in PDF Beside",
            "CmdOrCtrl+Alt+Shift+Up",
        )?)
        .build()?;
    // No "Close Window" item: ⌘W closes the tab, and the red button hides the window.
    // Tauri makes the submenu with this id macOS's Window menu, which lists
    // the open windows, as the Dock's menu does.
    let window = SubmenuBuilder::with_id(app, tauri::menu::WINDOW_SUBMENU_ID, "Window")
        .minimize()
        .maximize()
        .build()?;
    MenuBuilder::new(app)
        .items(&[&orchid, &file, &edit, &view, &notebook, &go, &window])
        .build()
}

/// Every item of the menu's submenus that Orchid sets (plain or ticked), by id.
fn items<R: Runtime>(app: &AppHandle<R>) -> Vec<MenuItemKind<R>> {
    let Some(menu) = app.menu() else {
        return Vec::new();
    };
    let Ok(submenus) = menu.items() else {
        return Vec::new();
    };
    submenus
        .iter()
        .filter_map(MenuItemKind::as_submenu)
        .filter_map(|submenu| submenu.items().ok())
        .flatten()
        .filter(|item| item.as_menuitem().is_some() || item.as_check_menuitem().is_some())
        .collect()
}

/// Give the menu's items the shortcuts changed in Settings: an accelerator
/// by item id, "" for none. Ids not in the menu are skipped.
#[tauri::command]
pub fn set_shortcuts<R: Runtime>(app: AppHandle<R>, accelerators: HashMap<String, String>) {
    for item in items(&app) {
        let Some(accelerator) = accelerators.get(item.id().as_ref()) else {
            continue;
        };
        let accelerator = (!accelerator.is_empty()).then_some(accelerator.as_str());
        let _ = match &item {
            MenuItemKind::MenuItem(i) => i.set_accelerator(accelerator),
            MenuItemKind::Check(i) => i.set_accelerator(accelerator),
            _ => Ok(()),
        };
    }
}

/// An item's state as the UI has it: whether it can act on what's showing,
/// and (for a ticked one) whether it's on.
#[derive(serde::Deserialize)]
pub struct ItemState {
    enabled: bool,
    checked: Option<bool>,
}

/// Grey out the items that can't act on the file showing and tick the ones
/// whose state is on, as the UI tells after each change. Ids not in the
/// menu are skipped.
#[tauri::command]
pub fn set_menu_state<R: Runtime>(app: AppHandle<R>, states: HashMap<String, ItemState>) {
    for item in items(&app) {
        let Some(state) = states.get(item.id().as_ref()) else {
            continue;
        };
        match &item {
            MenuItemKind::MenuItem(i) => {
                let _ = i.set_enabled(state.enabled);
            }
            MenuItemKind::Check(i) => {
                let _ = i.set_enabled(state.enabled);
                let _ = i.set_checked(state.checked.unwrap_or(false));
            }
            _ => {}
        }
    }
}
