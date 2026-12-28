// Panes side by side, each with tabs. Pure state: no I/O.
import { COPILOT_PATH, TERMINAL_PATH, isCopilotTab, isTerminal, isVirtualTab, movedPath, under } from "../paths";

/** How a tab shows a note: live preview (`edit`), rendered and read-only
 *  (`read`), or the Markdown as written (`raw`). */
export type ViewMode = "edit" | "read" | "raw";
const VIEW_MODES: readonly ViewMode[] = ["edit", "read", "raw"];
export const isViewMode = (m: unknown): m is ViewMode => VIEW_MODES.includes(m as ViewMode);

export interface Tab {
  id: number;
  path: string;
  /** A line to scroll to; `seq` changes on every request so repeats still fire. */
  reveal?: { line: number; seq: number };
  /** Paths this tab showed before (oldest first) and, after going back, the
   *  ones to go forward to (nearest last). */
  back: string[];
  forward: string[];
  /** PDF page to show (from a `file.pdf#page=N` link). */
  page?: number;
  /** Just opened here: a PDF goes to its last green highlight, the first
   *  time it shows (one back from the last session, or shown before, opens
   *  where it was left). */
  highlight?: boolean;
  mode: ViewMode;
  /** The editing view (`edit` or `raw`) reading view toggles back to. */
  editMode: Exclude<ViewMode, "read">;
  /** Split view: the editing view (`mode`) on the left, reading view on the right. */
  split?: boolean;
}

/** Plain-data form of the open tabs, for saving between launches. */
export interface WorkspaceSnapshot {
  /** `modes` (one per tab) is missing from saves before views existed;
   *  `editModes` and `splits` from saves before they were kept. */
  panes: {
    tabs: string[];
    active: number;
    modes?: ViewMode[];
    editModes?: ViewMode[];
    splits?: boolean[];
    size?: number;
  }[];
  activePane: number;
}

export interface Pane {
  id: number;
  tabs: Tab[];
  /** Id of the active tab; null while the empty tab shows. */
  active: number | null;
  /** Where an open new (still empty) tab sits among `tabs`; null when there
   *  is none. It stays open while other tabs show; while it shows itself,
   *  the next note opened fills it. */
  newTabAt: number | null;
  /** Its share of the panes' width, against the others' (drag the line
   *  between two panes to change it). */
  size: number;
}

let nextId = 1;
let revealSeq = 0;
/** Steps of history kept per tab. */
const HISTORY = 50;

const makeTab = (path: string, mode: ViewMode, reveal?: Tab["reveal"]): Tab => ({
  id: nextId++,
  path,
  reveal,
  back: [],
  forward: [],
  mode,
  editMode: mode === "raw" ? "raw" : "edit",
});

/** A saved tab: its view, the editing view reading view goes back to, and
 *  split view (never with reading view, as `setMode` keeps it). */
function restoredTab(path: string, mode: ViewMode, editMode: unknown, split: unknown): Tab {
  const tab = makeTab(path, mode);
  if (mode === "read" && (editMode === "edit" || editMode === "raw")) tab.editMode = editMode;
  if (split === true && tab.mode !== "read") tab.split = true;
  return tab;
}

/** Drop history entries at or under `path`, then steps that would show the
 *  same note twice in a row (a, b, gone, b → a, b). */
function prune(tab: Tab, path: string) {
  const clean = (list: string[]) => {
    const kept = list.filter((p) => !under(p, path)).filter((p, i, all) => p !== all[i - 1]);
    if (kept.at(-1) === tab.path) kept.pop();
    return kept;
  };
  tab.back = clean(tab.back);
  tab.forward = clean(tab.forward);
}

/** The tab showing `path` in a pane other than `activeId`: the one showing
 *  in it first, else any of its tabs; null if no other pane has it. */
export function tabBeside(panes: readonly Pane[], activeId: number, path: string): { pane: Pane; tab: Tab } | null {
  const others = panes.filter((p) => p.id !== activeId);
  for (const pane of others) {
    const tab = pane.tabs.find((t) => t.id === pane.active && t.path === path);
    if (tab) return { pane, tab };
  }
  for (const pane of others) {
    const tab = pane.tabs.find((t) => t.path === path);
    if (tab) return { pane, tab };
  }
  return null;
}

/** How many closed tabs Reopen closed tab can bring back. */
const CLOSED_KEPT = 20;

export class Workspace {
  panes = $state<Pane[]>([{ id: nextId++, tabs: [], active: null, newTabAt: null, size: 1 }]);
  activePane = $state(0);

  /** The view new tabs start in. */
  readonly #defaultMode: () => ViewMode;
  /** Whether a note is locked in reading view: its tabs show reading view,
   *  never split, and keep it until it's unlocked. */
  readonly locked: (path: string) => boolean;

  constructor(defaultMode: () => ViewMode = () => "edit", locked: (path: string) => boolean = () => false) {
    this.#defaultMode = defaultMode;
    this.locked = locked;
    this.activePane = this.panes[0].id;
  }

  /** The view `tab` shows: reading view while its note is locked. */
  viewOf(tab: Tab): ViewMode {
    return this.locked(tab.path) ? "read" : tab.mode;
  }

  /** Whether `tab` shows split view (never while its note is locked). */
  splitOf(tab: Tab): boolean {
    return !!tab.split && !this.locked(tab.path);
  }

  get pane(): Pane {
    return this.panes.find((p) => p.id === this.activePane) ?? this.panes[0];
  }

  get activeTab(): Tab | null {
    const pane = this.pane;
    return pane.tabs.find((t) => t.id === pane.active) ?? null;
  }

  /** The file showing in each pane, the active pane's first. */
  get visiblePaths(): string[] {
    const showing = (p: Pane) => p.tabs.find((t) => t.id === p.active)?.path ?? null;
    return [...new Set([this.pane, ...this.panes].map(showing).filter((p): p is string => p !== null))];
  }

  get activePath(): string | null {
    return this.activeTab?.path ?? null;
  }

  #beforeTerminal: number | null = null;

  /** The file being worked on: the active tab's path, or, while a built-in
   *  tab (Terminal, Copilot) shows, the path of the tab before it (null if none or gone). */
  get filePath(): string | null {
    const path = this.activePath;
    if (!isVirtualTab(path)) return path;
    const before = this.panes.flatMap((p) => p.tabs).find((t) => t.id === this.#beforeTerminal);
    return before && !isVirtualTab(before.path) ? before.path : null;
  }

  /** Whether the primary Copilot tab is open in any pane. */
  get hasCopilotTab(): boolean {
    return this.panes.some((p) => p.tabs.some((t) => t.path === COPILOT_PATH));
  }

  closeCopilotTab() {
    const tab = this.panes.flatMap((p) => p.tabs).find((t) => t.path === COPILOT_PATH);
    if (tab) this.close(tab.id);
  }

  get copilotTabPaths(): string[] {
    return this.panes.flatMap((p) => p.tabs.map((t) => t.path)).filter(isCopilotTab);
  }

  /** Show the terminal tab (opening it in a new tab, or bringing the open
   *  one forward), or, when it already shows, go back to the tab before it. */
  toggleTerminal() {
    const tabs = this.panes.flatMap((p) => p.tabs);
    const terminal = tabs.find((t) => isTerminal(t.path));
    const current = this.activeTab;
    if (terminal && current === terminal) {
      const before = tabs.find((t) => t.id === this.#beforeTerminal);
      if (before) this.activate(before.id);
      return;
    }
    this.#beforeTerminal = current?.id ?? null;
    if (terminal) this.activate(terminal.id);
    else this.open(TERMINAL_PATH, { newTab: true });
  }

  /** Every path shown in some tab, once. */
  get openPaths(): string[] {
    return [...new Set(this.panes.flatMap((p) => p.tabs.map((t) => t.path)))];
  }

  /** Every path a tab shows or can go back or forward to, once: what is
   *  kept loaded (notes, notebook sessions, run panels), so stepping back
   *  finds a note as it was left. History is bounded, so this is too. */
  get retainedPaths(): string[] {
    return [...new Set(this.panes.flatMap((p) => p.tabs.flatMap((t) => [t.path, ...t.back, ...t.forward])))];
  }

  /** Show `path` in the active pane: switch to its tab if open, otherwise
   *  replace the active tab (or add a tab with `newTab`). A new tab opened
   *  `from` a note (a link followed) can go back to it. */
  open(path: string, { newTab: inNewTab = false, line, page, from, reuse = false }: { newTab?: boolean; line?: number; page?: number; from?: string; reuse?: boolean } = {}) {
    const pane = this.pane;
    const reveal = line === undefined ? undefined : { line, seq: ++revealSeq };
    if (isVirtualTab(path)) {
      const existing = this.panes.flatMap((p) => p.tabs).find((t) => t.path === path);
      if (existing) return this.activate(existing.id);
    }
    const existing = pane.tabs.find((t) => t.path === path);
    if (existing) {
      pane.active = existing.id;
      if (reveal) existing.reveal = reveal;
      existing.page = page;
      return;
    }
    // A link or citation: a copy already showing in another pane is shown
    // there (focus stays where it is), else it never replaces the tab
    // that was being worked in.
    if (reuse) {
      const beside = tabBeside(this.panes, pane.id, path);
      if (beside) {
        beside.pane.active = beside.tab.id;
        if (reveal) beside.tab.reveal = reveal;
        if (page !== undefined) beside.tab.page = page;
        return;
      }
      inNewTab = true;
    }
    const current = pane.tabs.find((t) => t.id === pane.active);
    const onVirtual = isVirtualTab(current?.path);
    if (current && !inNewTab && !onVirtual && !isVirtualTab(path)) {
      current.back = [...current.back, current.path].slice(-HISTORY);
      current.forward = [];
      current.path = path;
      current.reveal = reveal;
      current.page = page;
      current.highlight = true;
      return;
    }
    // A link followed into a new tab keeps the view it was clicked in.
    const followed = inNewTab && from !== undefined && from !== path && !isVirtualTab(from);
    const tab = makeTab(path, followed && current ? current.mode : this.#defaultMode(), reveal);
    tab.page = page;
    tab.highlight = true;
    if (followed) {
      tab.back = [from];
      if (current) tab.editMode = current.editMode;
    }
    if (!current && pane.newTabAt !== null) {
      // The empty tab showing: the note fills it.
      pane.tabs.splice(pane.newTabAt, 0, tab);
      pane.newTabAt = null;
    } else this.#insert(pane, current ? pane.tabs.indexOf(current) + 1 : pane.tabs.length, tab, true);
    pane.active = tab.id;
  }

  /** Put `tab` at `index` among `pane`'s tabs, the empty tab keeping its
   *  place among the others: at the same index, the new one goes before it
   *  if `beforeEmpty` (opened beside the active tab), else after (dropped
   *  where the mark shows, which is after it). */
  #insert(pane: Pane, index: number, tab: Tab, beforeEmpty: boolean) {
    const at = Math.max(0, Math.min(index, pane.tabs.length));
    pane.tabs.splice(at, 0, tab);
    if (pane.newTabAt !== null && (beforeEmpty ? at <= pane.newTabAt : at < pane.newTabAt)) pane.newTabAt++;
  }

  /** Show `path` in pane `paneId` as a tab at `index` (a file dropped on its
   *  tab bar), making that pane the active one. A tab there already showing
   *  it is activated where it is. */
  openAt(paneId: number, path: string, index: number) {
    const pane = this.panes.find((p) => p.id === paneId);
    if (!pane) return;
    this.activePane = pane.id;
    const existing = pane.tabs.find((t) => t.path === path);
    if (existing) {
      pane.active = existing.id;
      return;
    }
    const tab = makeTab(path, this.#defaultMode());
    this.#insert(pane, index, tab, false);
    pane.active = tab.id;
  }

  /** Move tab `tabId` to `index` in pane `paneId` (a tab dragged along its
   *  bar, or onto another pane's), where it becomes the active tab. `index`
   *  counts the tabs as they are before the move. A pane that already shows
   *  its note activates that tab instead, and the dragged one closes. */
  moveTab(tabId: number, paneId: number, index: number) {
    const from = this.panes.find((p) => p.tabs.some((t) => t.id === tabId));
    const to = this.panes.find((p) => p.id === paneId);
    if (!from || !to) return;
    const tab = from.tabs.find((t) => t.id === tabId)!;
    if (from === to) {
      const at = from.tabs.indexOf(tab);
      from.tabs.splice(at, 1);
      if (from.newTabAt !== null && at < from.newTabAt) from.newTabAt--;
      this.#insert(from, index > at ? index - 1 : index, tab, false);
      from.active = tab.id;
      this.activePane = from.id;
      return;
    }
    const twin = to.tabs.find((t) => t.path === tab.path);
    this.close(tabId);
    if (!this.panes.includes(to)) return;
    if (twin) to.active = twin.id;
    else {
      this.#insert(to, index, tab, false);
      to.active = tab.id;
    }
    this.activePane = to.id;
  }

  /** Put pane `paneId`'s tabs in `order`, their ids left to right with
   *  `null` where its empty tab goes (a tab dragged along a bar that has one). */
  arrange(paneId: number, order: (number | null)[]) {
    const pane = this.panes.find((p) => p.id === paneId);
    if (!pane) return;
    const byId = new Map(pane.tabs.map((t) => [t.id, t]));
    const tabs = order.flatMap((id) => (id === null ? [] : (byId.get(id) ?? [])));
    if (tabs.length !== pane.tabs.length) return;
    pane.tabs = tabs;
    if (pane.newTabAt !== null) pane.newTabAt = Math.max(0, order.indexOf(null));
  }

  /** Move pane `fromId`'s empty tab to `index` in pane `toId`'s tabs (as
   *  they are), where it becomes the active tab. A pane with one already
   *  just activates that one. */
  moveNewTab(fromId: number, toId: number, index: number) {
    const to = this.panes.find((p) => p.id === toId);
    if (!to || fromId === toId) return;
    this.closeNewTab(fromId);
    this.#dropIfEmpty(fromId);
    if (to.newTabAt === null) to.newTabAt = Math.max(0, Math.min(index, to.tabs.length));
    to.active = null;
    this.activePane = to.id;
  }

  /** Move pane `fromId`'s empty tab into a new pane on `side` of pane
   *  `besideId` (dropped on that side of it); not beside itself when it's
   *  all its pane has. */
  moveNewTabBeside(fromId: number, besideId: number, side: "left" | "right") {
    const from = this.panes.find((p) => p.id === fromId);
    if (!from || (fromId === besideId && from.tabs.length === 0)) return;
    const pane = this.#paneBeside(besideId, side);
    if (!pane) return;
    this.closeNewTab(fromId);
    this.#dropIfEmpty(fromId);
    this.activePane = pane.id;
  }

  /** Close pane `paneId`, which shows nothing (its New tab closed). */
  closePane(paneId: number) {
    this.#dropIfEmpty(paneId);
  }

  /** Pane `paneId`, left with nothing, goes (not the last one); the pane
   *  that takes its place takes its width. */
  #dropIfEmpty(paneId: number) {
    const at = this.panes.findIndex((p) => p.id === paneId);
    const pane = this.panes[at];
    if (!pane || pane.tabs.length > 0 || pane.newTabAt !== null || this.panes.length === 1) return;
    this.panes.splice(at, 1);
    (this.panes[at] ?? this.panes[at - 1]).size += pane.size;
    if (this.activePane === paneId) this.activePane = (this.panes[at] ?? this.panes[at - 1]).id;
  }

  /** Share the width two side-by-side panes have between them: `left`'s
   *  part of it `share` (0–1), the rest `right`'s. */
  resizePanes(leftId: number, rightId: number, share: number) {
    const [left, right] = [this.panes.find((p) => p.id === leftId), this.panes.find((p) => p.id === rightId)];
    if (!left || !right) return;
    const total = left.size + right.size;
    const part = Math.max(0, Math.min(1, share));
    left.size = total * part;
    right.size = total - left.size;
  }

  /** Open an empty tab after the active one (or show the pane's one, if
   *  it has one); the next note opened goes there. */
  newTab() {
    const pane = this.pane;
    if (pane.newTabAt === null) {
      const current = pane.tabs.findIndex((t) => t.id === pane.active);
      pane.newTabAt = current < 0 ? pane.tabs.length : current + 1;
    }
    pane.active = null;
  }

  /** Show pane `paneId`'s empty tab (its tab clicked). */
  showNewTab(paneId: number) {
    const pane = this.panes.find((p) => p.id === paneId);
    if (!pane || (pane.newTabAt === null && pane.tabs.length > 0)) return;
    pane.active = null;
    this.activePane = pane.id;
  }

  /** Close the empty new tab; if it was showing, the tab before it (or
   *  after) shows. */
  closeNewTab(paneId = this.activePane) {
    const pane = this.panes.find((p) => p.id === paneId);
    if (!pane || pane.newTabAt === null) return;
    const at = pane.newTabAt;
    pane.newTabAt = null;
    if (pane.active === null) pane.active = (pane.tabs[at - 1] ?? pane.tabs[at])?.id ?? null;
  }

  snapshot(): WorkspaceSnapshot {
    return {
      panes: this.panes.map((p) => ({
        tabs: p.tabs.map((t) => t.path),
        modes: p.tabs.map((t) => t.mode),
        editModes: p.tabs.map((t) => t.editMode),
        splits: p.tabs.map((t) => !!t.split),
        active: Math.max(0, p.tabs.findIndex((t) => t.id === p.active)),
        size: p.size,
      })),
      activePane: Math.max(0, this.panes.findIndex((p) => p.id === this.activePane)),
    };
  }

  /** Rebuild from a snapshot, dropping paths that no longer exist. */
  static restore(
    snapshot: WorkspaceSnapshot,
    exists: (path: string) => boolean,
    defaultMode: () => ViewMode = () => "edit",
    locked: (path: string) => boolean = () => false,
  ): Workspace {
    const w = new Workspace(defaultMode, locked);
    const panes = snapshot.panes
      .map((p) => ({
        tabs: p.tabs.flatMap((path, i) => {
          const mode = p.modes?.[i];
          const saved = { path, mode: isViewMode(mode) ? mode : defaultMode(), editMode: p.editModes?.[i], split: p.splits?.[i] };
          return exists(path) ? [saved] : [];
        }),
        active: p.tabs[p.active],
        size: typeof p.size === "number" && Number.isFinite(p.size) && p.size > 0 ? p.size : 1,
      }))
      .filter((p) => p.tabs.length > 0);
    if (panes.length === 0) return w;
    // Shares of the whole width: what a pane left out had goes to the rest.
    const total = panes.reduce((sum, p) => sum + p.size, 0);
    w.panes = panes.map((p) => {
      const tabs = p.tabs.map(({ path, mode, editMode, split }) => restoredTab(path, mode, editMode, split));
      const active = tabs.find((t) => t.path === p.active) ?? tabs[0];
      return { id: nextId++, tabs, active: active.id, newTabAt: null, size: p.size / total };
    });
    const activeIndex = Math.min(snapshot.activePane, w.panes.length - 1);
    w.activePane = w.panes[Math.max(0, activeIndex)].id;
    return w;
  }

  activate(tabId: number) {
    for (const pane of this.panes) {
      if (pane.tabs.some((t) => t.id === tabId)) {
        pane.active = tabId;
        this.activePane = pane.id;
      }
    }
  }

  /** Show `line` (0-based) in `tab`'s editor, the caret at its start. */
  reveal(tab: Tab, line: number) {
    tab.reveal = { line, seq: ++revealSeq };
  }

  /** `tab`'s editor has scrolled to the line it was asked to reveal. */
  revealed(tab: Tab) {
    tab.reveal = undefined;
  }

  /** `tab`'s PDF has shown: it opens where it was left from now on. */
  highlighted(tab: Tab) {
    tab.highlight = undefined;
  }

  /** Show the tab (the active one by default) in `mode`; reading view
   *  alone ends split view. */
  setMode(mode: ViewMode, tab: Tab | null = this.activeTab) {
    if (!tab || this.locked(tab.path)) return;
    tab.mode = mode;
    if (mode !== "read") tab.editMode = mode;
    else tab.split = false;
  }

  /** Split view on or off for the tab (the active one by default): its
   *  editing view (or raw view) beside its reading view. */
  toggleSplit(tab: Tab | null = this.activeTab) {
    if (!tab || this.locked(tab.path)) return;
    if (tab.mode === "read") tab.mode = tab.editMode;
    tab.split = !tab.split;
  }

  /** Switch the tab (the active one by default) into `mode`, or out of it:
   *  reading view goes back to the editing view it had, raw view to editing
   *  view, which stays. */
  toggleMode(mode: ViewMode, tab: Tab | null = this.activeTab) {
    if (!tab || this.locked(tab.path)) return;
    if (tab.mode !== mode) this.setMode(mode, tab);
    else this.setMode(mode === "read" ? tab.editMode : "edit", tab);
  }

  focusPane(paneId: number) {
    if (this.panes.some((p) => p.id === paneId)) this.activePane = paneId;
  }

  /** Tabs closed this session, the latest last, and the pane each was in:
   *  Reopen closed tab (⇧⌘T) brings them back. */
  #closed: { path: string; paneId: number }[] = [];

  close(tabId: number) {
    const pane = this.panes.find((p) => p.tabs.some((t) => t.id === tabId));
    if (!pane) return;
    const index = pane.tabs.findIndex((t) => t.id === tabId);
    this.#closed.push({ path: pane.tabs[index].path, paneId: pane.id });
    if (this.#closed.length > CLOSED_KEPT) this.#closed.shift();
    pane.tabs.splice(index, 1);
    if (pane.newTabAt !== null && index < pane.newTabAt) pane.newTabAt--;
    if (pane.active === tabId) pane.active = (pane.tabs[index] ?? pane.tabs[index - 1])?.id ?? null;
    if (pane.tabs.length === 0 && pane.newTabAt === null && this.panes.length > 1) {
      const at = this.panes.indexOf(pane);
      this.panes.splice(at, 1);
      // The pane that takes its place takes its width too.
      const next = this.panes[at] ?? this.panes[at - 1];
      next.size += pane.size;
      if (this.activePane === pane.id) this.activePane = next.id;
    }
  }

  canReopen(exists: (path: string) => boolean): boolean {
    return this.#closed.some(({ path }) => exists(path));
  }

  /** The tab closed last whose file `exists` still, in its pane if that's
   *  still there (made active), or null; it's taken off the list. */
  takeClosed(exists: (path: string) => boolean): string | null {
    while (this.#closed.length) {
      const { path, paneId } = this.#closed.pop()!;
      if (!exists(path)) continue;
      if (this.panes.some((p) => p.id === paneId)) this.activePane = paneId;
      return path;
    }
    return null;
  }

  #paneBeside(paneId: number, side: "left" | "right"): Pane | null {
    const at = this.panes.findIndex((p) => p.id === paneId);
    if (at < 0) return null;
    // The two share what the one had.
    const half = this.panes[at].size / 2;
    this.panes[at].size = half;
    const pane: Pane = { id: nextId++, tabs: [], active: null, newTabAt: null, size: half };
    this.panes.splice(side === "left" ? at : at + 1, 0, pane);
    return this.panes[side === "left" ? at : at + 1];
  }

  /** Move the active tab into a new pane on the right (⌘\): the note
   *  moves, it isn't shown twice. From the empty tab, that moves. */
  splitActive() {
    const tab = this.activeTab;
    if (tab) this.splitMove(tab.id, this.activePane, "right");
    else this.splitNewTab(this.activePane, "right");
  }

  /** Show `path` in a new pane on `side` of pane `paneId` (Split right /
   *  Split left on a file): its tab there moves, so it isn't shown twice. */
  splitOpen(path: string, paneId: number, side: "left" | "right", options: { page?: number } = {}) {
    const open = this.panes.find((p) => p.id === paneId)?.tabs.find((t) => t.path === path);
    if (open) {
      open.page = options.page;
      return this.splitMove(open.id, paneId, side);
    }
    const pane = this.#paneBeside(paneId, side);
    if (!pane) return;
    this.activePane = pane.id;
    this.open(path, { page: options.page });
  }

  /** Move pane `paneId`'s empty tab into a new pane on its `side` (its
   *  Split right / Split left): a pane with nothing else keeps one too. */
  splitNewTab(paneId: number, side: "left" | "right") {
    const from = this.panes.find((p) => p.id === paneId);
    if (!from) return;
    const pane = this.#paneBeside(paneId, side);
    if (!pane) return;
    if (from.tabs.length > 0) this.closeNewTab(paneId);
    this.activePane = pane.id;
  }

  /** Move tab `tabId` into a new pane on `side` of pane `paneId` (a tab
   *  dragged onto that side of a pane, or split). Its old pane goes if left
   *  empty; a pane splitting its only tab keeps an empty tab. */
  splitMove(tabId: number, paneId: number, side: "left" | "right") {
    const from = this.panes.find((p) => p.tabs.some((t) => t.id === tabId));
    if (!from) return;
    const tab = from.tabs.find((t) => t.id === tabId)!;
    const pane = this.#paneBeside(paneId, side);
    if (!pane) return;
    // Its own pane, left with nothing, keeps an empty tab.
    if (from.id === paneId && from.tabs.length === 1) from.newTabAt ??= 0;
    this.close(tabId);
    pane.tabs.push(tab);
    pane.active = tab.id;
    this.activePane = pane.id;
  }

  /** Show the active tab's previous note; returns it, or null if there is
   *  none. If another tab in the pane already shows it, that tab is
   *  activated instead (one tab per note), leaving this tab's history as is;
   *  that tab can then go the other way, back to this one. */
  back(): string | null {
    return this.#step("back");
  }

  forward(): string | null {
    return this.#step("forward");
  }

  #step(dir: "back" | "forward"): string | null {
    const tab = this.activeTab;
    const path = tab?.[dir].at(-1);
    if (!tab || isVirtualTab(tab.path) || path === undefined) return null;
    const pane = this.pane;
    const other = pane.tabs.find((t) => t !== tab && t.path === path);
    const opposite = dir === "back" ? "forward" : "back";
    if (other) {
      if (other[opposite].at(-1) !== tab.path) other[opposite] = [...other[opposite], tab.path].slice(-HISTORY);
      other.reveal = undefined; // back where it was, not at the line a link once revealed
      pane.active = other.id;
      return path;
    }
    tab[dir] = tab[dir].slice(0, -1);
    tab[opposite] = [...tab[opposite], tab.path].slice(-HISTORY);
    tab.path = path;
    tab.reveal = undefined;
    tab.highlight = undefined;
    return path;
  }

  renamed(from: string, to: string) {
    const move = (p: string) => movedPath(p, from, to) ?? p;
    for (const pane of this.panes) {
      for (const tab of pane.tabs) {
        if (!isVirtualTab(tab.path)) tab.path = move(tab.path);
        tab.back = tab.back.map(move);
        tab.forward = tab.forward.map(move);
      }
    }
  }

  forget(path: string) {
    for (const pane of this.panes) for (const tab of pane.tabs) prune(tab, path);
  }

  removed(path: string) {
    for (const pane of [...this.panes]) {
      for (const tab of [...pane.tabs]) if (!isVirtualTab(tab.path) && under(tab.path, path)) this.close(tab.id);
    }
    this.forget(path);
  }
}
