// What the next launch shows first, kept as the tabs change.
// `public/prepaint.js` reads the record before any of this code has loaded,
// so it holds what to do rather than what to work out.
import { isText, isVirtualTab } from "./paths";
import type { ViewMode, WorkspaceSnapshot } from "./state/workspace.svelte";
import type { KeyValueStore } from "./storage";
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
