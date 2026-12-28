// What the next launch shows first, kept as the tabs and the theme change.
// `public/prepaint.js` reads both records before any of this code has loaded,
// so they hold what to do rather than what to work out.
import { isText, isVirtualTab } from "./paths";
import type { ViewMode, WorkspaceSnapshot } from "./state/workspace.svelte";
import { type KeyValueStore, writeJson } from "./storage";
import { isDark, type SystemThemes, type ThemeId } from "./themes";
import { type Viewer, viewerOf } from "./views";

export interface StartupTab {
  path: string;
  viewer: Viewer | null;
  /** Its text is read. */
  text: boolean;
  /** It is in the pane being worked in. */
  focused: boolean;
}

/** The file showing in each pane of `workspace`, once. */
export function startupTabs(workspace: WorkspaceSnapshot): StartupTab[] {
  const tabs = new Map<string, StartupTab>();
  workspace.panes.forEach((pane, i) => {
    const at = pane.tabs[pane.active] === undefined ? 0 : pane.active;
    const path = pane.tabs[at];
    if (typeof path !== "string" || isVirtualTab(path)) return;
    const mode: ViewMode = pane.modes?.[at] ?? "edit";
    const focused = i === workspace.activePane || !!tabs.get(path)?.focused;
    tabs.set(path, { path, viewer: viewerOf(path, mode), text: isText(path), focused });
  });
  return [...tabs.values()];
}

const TABS_KEY = "orchid:startup-tabs";

export function saveStartupTabs(storage: KeyValueStore | null, root: string, tabs: StartupTab[]) {
  const record = JSON.stringify({ root, tabs });
  try {
    if (storage?.getItem(TABS_KEY) !== record) storage?.setItem(TABS_KEY, record);
  } catch {
    // Not remembered.
  }
}

export function savedStartupTabs(storage: KeyValueStore | null): StartupTab[] {
  try {
    const saved = JSON.parse(storage?.getItem(TABS_KEY) ?? "null") as { tabs: StartupTab[] } | null;
    return saved?.tabs ?? [];
  } catch {
    return [];
  }
}

/** Keep the theme shown, and those for macOS's light and dark looks (used
 *  while `matchSystem`), each with whether it's dark. */
export function saveStartupTheme(storage: KeyValueStore | null, shown: ThemeId, matchSystem: boolean, system: SystemThemes) {
  const look = (id: ThemeId) => ({ id, dark: isDark(id) });
  writeJson(storage, "orchid:startup-theme", { shown: look(shown), system: matchSystem ? { light: look(system.light), dark: look(system.dark) } : null });
}
