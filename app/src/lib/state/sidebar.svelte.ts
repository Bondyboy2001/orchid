// One sidebar's layout: whether it shows, how wide it is, and which of its
// panels is in front. The left (files, search, outline) and right (copilot)
// sidebars are both one of these; `Sidebar.svelte` draws either.

interface SidebarLayout<Tab extends string> {
  open: boolean;
  width: number;
  tab: Tab;
}

export class Sidebar<Tab extends string> {
  readonly side: "left" | "right";
  readonly tabs: readonly Tab[];
  readonly minWidth: number;
  readonly maxWidth: number;
  open = $state(false);
  width = $state(0);
  tab = $state<Tab>() as Tab;
  /** The narrowest its bar of tabs fits in, as drawn (not remembered). */
  fit = $state(0);
  #defaults: SidebarLayout<Tab>;
  #changed: () => void;
  #resizing: () => void;
  #room: () => number;

  /** `changed` runs after every change the user makes (to remember it);
   *  `resizing` before each step of its edge being dragged;
   *  `room` is the most of the window it may take now (leaving the panes theirs). */
  constructor(
    side: "left" | "right",
    tabs: readonly Tab[],
    defaults: SidebarLayout<Tab>,
    { min, max, changed = () => {}, resizing = () => {}, room = () => Infinity }: { min: number; max: number; changed?: () => void; resizing?: () => void; room?: () => number },
  ) {
    this.side = side;
    this.tabs = tabs;
    this.minWidth = min;
    this.maxWidth = max;
    this.#defaults = defaults;
    this.#changed = changed;
    this.#resizing = resizing;
    this.#room = room;
    this.open = defaults.open;
    this.width = defaults.width;
    this.tab = defaults.tab;
  }

  /** Bring `tab` to the front, opening the sidebar. */
  show(tab: Tab) {
    this.tab = tab;
    this.open = true;
    this.#changed();
  }

  toggle() {
    this.open = !this.open;
    this.#changed();
  }

  /** The most it may show now: what the window leaves it, but never under its minimum. */
  get room() {
    return Math.max(this.minWidth, Math.floor(this.#room()));
  }

  /** How wide it shows: its width, narrower when the window can't spare it,
   *  or wider for its tabs to fit. */
  get shownWidth() {
    return Math.max(Math.min(this.width, this.room), this.fit);
  }

  /** Drag the inner edge to `px` (kept within limits and the room there is, and wide enough for the tabs).
   *  Pass `commit = false` during a live drag to defer persisting until release. */
  resize(px: number, commit = true) {
    const width = this.clamp(Math.max(Math.min(px, this.room), this.fit));
    if (width !== this.width) {
      this.#resizing();
      this.width = width;
    }
    if (commit) this.#changed();
  }

  /** Double-click on the edge: back to the starting width. */
  get defaultWidth() {
    return this.#defaults.width;
  }

  clamp(px: number) {
    return Math.round(Math.min(this.maxWidth, Math.max(this.minWidth, px)));
  }

  /** Take what was remembered, ignoring damaged values. */
  restore(saved: Partial<Record<keyof SidebarLayout<Tab>, unknown>>) {
    if (typeof saved.width === "number" && Number.isFinite(saved.width)) this.width = this.clamp(saved.width);
    if (typeof saved.open === "boolean") this.open = saved.open;
    if (this.tabs.includes(saved.tab as Tab)) this.tab = saved.tab as Tab;
  }
}
