// Where the copilot shows: docked in the right sidebar, in a window floating
// over the panes, or as a tab among them, and whether it's open there. Only
// this opens and closes the copilot's own tab, so the two never disagree.
import { COPILOT_PATH, movedPath, under } from "../paths";
import { FloatWindow } from "./floatWindow.svelte";
import type { Sidebar } from "./sidebar.svelte";
import type { Workspace } from "./workspace.svelte";

/** The page (HTML or SVG file) running beside a chat shown as a tab. */
export class ChatPreview {
  path = $state<string | null>(null);
  /** Bumped each time a page is asked for, to load the same one again. */
  seq = $state(0);

  show(path: string) {
    this.path = path;
    this.seq++;
  }

  close() {
    this.path = null;
  }

  renamed(from: string, to: string) {
    this.path = (this.path && movedPath(this.path, from, to)) ?? this.path;
  }

  removed(path: string) {
    if (this.path && under(this.path, path)) this.close();
  }
}

export type CopilotMode = "side" | "float" | "tab";

export class CopilotPlace {
  /** Its width docked, and whether it's open (wherever it is). */
  readonly sidebar: Sidebar<"copilot">;
  /** Its corner and size floating. */
  readonly window: FloatWindow;
  /** The primary chat's, here as it can show before the copilot has loaded. */
  readonly preview = new ChatPreview();
  #tab = $state(false);
  /** Out of its tab it floats, else it's docked. */
  #floats = $state(true);
  #workspace: () => Workspace;
  #changed: () => void;

  constructor(sidebar: Sidebar<"copilot">, workspace: () => Workspace, changed: () => void) {
    this.sidebar = sidebar;
    this.window = new FloatWindow(changed);
    this.#workspace = workspace;
    this.#changed = changed;
  }

  get mode(): CopilotMode {
    return this.#tab ? "tab" : this.untabbed;
  }

  /** Where it goes when it leaves its tab. */
  get untabbed(): "side" | "float" {
    return this.#floats ? "float" : "side";
  }

  get open(): boolean {
    return this.sidebar.open;
  }

  /** Open in the sidebar, taking its room from the panes. */
  get docked(): boolean {
    return this.open && this.mode === "side";
  }

  /** The page running beside the primary chat, if it shows. */
  get shownPreview(): string | null {
    return this.open && this.#tab ? this.preview.path : null;
  }

  /** Open it where it is, or bring its tab forward. */
  show() {
    this.sidebar.show("copilot");
    if (this.#tab) this.#workspace().open(COPILOT_PATH, { newTab: true });
  }

  hide() {
    if (this.#tab) this.#workspace().closeCopilotTab();
    if (this.open) this.sidebar.toggle();
  }

  /** Move it to `mode`, and show it there. */
  setMode(mode: CopilotMode) {
    if (mode !== "tab") {
      this.leaveTab();
      this.#floats = mode === "float";
    } else this.#tab = true;
    this.show();
  }

  /** Back from its tab to where it was before, open or not as it was. */
  leaveTab() {
    if (!this.#tab) return;
    this.#tab = false;
    this.#workspace().closeCopilotTab();
    this.#changed();
  }

  /** Its tab is being closed: it hides, and next opens out of a tab. */
  tabClosed() {
    this.#tab = false;
    if (this.open) this.sidebar.toggle();
    else this.#changed();
  }

  /** The vault's tabs were restored: keep in step with whether its tab is among them. */
  tabsRestored() {
    if (this.#workspace().hasCopilotTab) {
      if (this.#tab && this.open) return;
      this.#tab = true;
      this.sidebar.show("copilot");
    } else if (this.#tab && this.open) this.show();
  }

  /** What `restore` takes, under the names the saved layout has always had. */
  layout() {
    const { sidebar, window } = this;
    return {
      rightWidth: sidebar.width, rightOpen: sidebar.open, rightTab: sidebar.tab,
      copilotFloats: this.#floats, copilotFull: this.#tab, floatCorner: window.corner, floatWidth: window.width, floatHeight: window.height,
    };
  }

  restore(saved: Record<string, unknown>) {
    this.sidebar.restore({ open: saved.rightOpen === true, width: saved.rightWidth, tab: "copilot" });
    if (typeof saved.copilotFloats === "boolean") this.#floats = saved.copilotFloats;
    if (typeof saved.copilotFull === "boolean") this.#tab = saved.copilotFull;
    this.window.restore({ corner: saved.floatCorner, width: saved.floatWidth, height: saved.floatHeight });
  }
}
