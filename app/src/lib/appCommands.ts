import type { DeadLink } from "./ipc";
import type { LinkTarget } from "./editor/linkTarget";
import type { Command } from "./state/palette.svelte";
import { holdPdfs } from "./state/pdfPanes";
import { REVEAL_LABEL } from "./platform";
import {
  displayName, hasCodeOutline, isHtml, isJupyter, isLanguage, isWriting, isMarkdown, isNote, isNotebook, isParquet, isPdf,
  isText, isMarkdownBook, isTypeset, isVersioned, showsWebsite,
} from "./paths";
import { canCompile, runKind } from "./notebook/run";
import type { ViewMode } from "./state/workspace.svelte";
import { viewsOf } from "./views";

/** Annotations is a PDF's only. */
export type LeftTab = "files" | "search" | "outline" | "linked" | "recent" | "annotations";
export const LEFT_TABS: readonly LeftTab[] = ["files", "search", "outline", "linked", "recent", "annotations"];

/** The dialog or picker showing over the window, and what it's about. */
export type Overlay =
  | { kind: "switcher"; query: string }
  | { kind: "new-source" | "new-web-link" | "new-language" | "folder-environment"; folder: string }
  /** For a new notebook in `folder`, or to change the one at `path`. */
  | { kind: "notebook-language"; folder: string; path?: undefined }
  | { kind: "notebook-language"; path: string }
  | { kind: "icons" | "history"; path: string }
  | { kind: "broken-links"; links: DeadLink[] }
  | { kind: "palette" | "theme" | "interface-font" | "file-font" | "code-font" | "font-sizes" | "settings" | "open-web-viewer" | "trash" | "textbook-review" };

export interface UiState {
  overlay: Overlay | null;
  nameNew: string | null;
  showInFiles: string | null;
  notice: { text: string; seq: number; lasting?: boolean; action?: NoticeAction } | null;
  editTitle: { path: string; seq: number } | null;
  confirm: ConfirmQuestion | null;
  viewImage: string | null;
  linkPreview: LinkPreviewRequest | null;
  fileDrag: { x: number; y: number } | null;
  tabDrop: { pane: number; index: number } | null;
  splitDrop: { pane: number; side: "left" | "right" } | null;
}

export interface LinkPreviewRequest {
  link: LinkTarget;
  from: string;
  rect: DOMRect;
  image?: boolean;
  immediate: boolean;
}

export interface MenuItemState {
  enabled: boolean;
  checked?: boolean;
}

/** What a passing message offers to do ("Undo"). */
export interface NoticeAction {
  label: string;
  run: () => void;
}

export interface ConfirmQuestion {
  title: string;
  items?: string[];
  message?: string;
  okLabel: string;
  /** Nothing to choose: only the OK button. */
  notice?: boolean;
  restores?: boolean;
}

/** Whether the caret is in the copilot's panel. */
export function copilotFocused(): boolean {
  if (typeof document === "undefined") return false;
  return !!document.activeElement?.closest("[data-copilot]");
}

/** Characters forbidden in note/folder names (`:` renders as `/` in Finder; `#^[]|` break wikilinks). */
const BAD_NAME = /[\\/:#^[\]|]/;

export function nameProblem(name: string): string | null {
  if (!name.trim()) return "Names can't be empty.";
  if (name.startsWith(".")) return "Names can't start with “.” (such files are hidden).";
  if (BAD_NAME.test(name)) return "Names can't contain any of \\ / : # ^ [ ] |";
  return null;
}

/** `text` made fit for a file's name; empty if nothing in it is. */
export const cleanName = (text: string): string =>
  text.replace(new RegExp(BAD_NAME.source, "g"), " ").replace(/\s+/g, " ").trim().replace(/^\.+/, "").slice(0, 60).trim();

export const taken = (path: string, where = "") => `“${displayName(path)}” already exists${where ? ` ${where}` : ""}.`;

export function checkNames(path: string): void {
  for (const part of path.split("/")) {
    const problem = nameProblem(part);
    if (problem) throw new Error(problem);
  }
}

export const LAYOUT_KEY = "orchid:layout";
export const ZOOM_KEY = "orchid:zoom";
export const DEFAULT_ZOOM_KEY = "orchid:default-zoom";
export const UPDATE_CHECK_MS = 30_000;

const ZOOM_LEVELS = [0.6, 0.7, 0.8, 0.9, 1, 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7, 1.8];
const zoomIndex = (zoom: number) => {
  let best = 0;
  let minDiff = Math.abs(ZOOM_LEVELS[0] - zoom);
  for (let i = 1; i < ZOOM_LEVELS.length; i++) {
    const diff = Math.abs(ZOOM_LEVELS[i] - zoom);
    if (diff < minDiff) { best = i; minDiff = diff; }
  }
  return best;
};
export const validZoom = (zoom: number) =>
  Number.isFinite(zoom) && zoom >= ZOOM_LEVELS[0] && zoom <= ZOOM_LEVELS[ZOOM_LEVELS.length - 1];
export const snapZoom = (zoom: number) => ZOOM_LEVELS[zoomIndex(zoom)];
export const canStepZoom = (zoom: number, step: 1 | -1) => {
  const next = zoomIndex(zoom) + step;
  return next >= 0 && next < ZOOM_LEVELS.length;
};
export const steppedZoom = (zoom: number, step: 1 | -1) =>
  ZOOM_LEVELS[Math.min(ZOOM_LEVELS.length - 1, Math.max(0, zoomIndex(zoom) + step))];

export const RECENT_COMMANDS_KEY = "orchid:recent-commands";
export const RECENT_COMMANDS = 5;
/** The theme last shown. */
export const THEME_KEY = "orchid:theme";
/** "1" while the theme follows macOS, and the theme for each of its looks. */
export const MATCH_SYSTEM_KEY = "orchid:theme-system";
export const systemThemeKey = (side: "light" | "dark") => `orchid:theme-${side}`;
/** Minimum pane strip width between sidebars so a PDF toolbar still fits. */
export const MIN_PANES = 420;
export const holdPdfsForDrag = () => holdPdfs(150, 0);

const anyFile = () => true;
const noteOrPdf = (path: string) => isNote(path) || isPdf(path);
/** Its text is worked on as text: a language file's is only ever its table. */
const isEdited = (path: string) => isText(path) && !isLanguage(path);
const findable = (path: string) => isText(path) || isPdf(path) || isParquet(path) || showsWebsite(path);

export const hasOutline = (path: string) => noteOrPdf(path) || isTypeset(path) || hasCodeOutline(path);
export const exportsPdf = (path: string) => isTypeset(path) || isHtml(path);

const hasView = (mode: ViewMode) => (path: string) => viewsOf(path).some((v) => v.mode === mode);

export interface CommandDef extends Command {
  /** The files it's for: it's offered with one of them showing. */
  when?: (path: string) => boolean;
  /** It's for the PDF in another pane: it's offered with one there. */
  beside?: true;
  /** What the palette calls it with a note showing. */
  noteTitle?: string;
  /** The view it switches the tab to. */
  view?: ViewMode;
  /** With no vault open it does nothing. */
  needsVault?: true;
  /** It goes ahead while another overlay shows, replacing it. */
  opensOverlay?: true;
}

const TABLE = [
  { id: "command-palette", title: "Command palette", shortcut: "⌘P", hidden: true, needsVault: true, opensOverlay: true },
  { id: "quick-open", title: "Go to file", shortcut: "⌘O", needsVault: true, opensOverlay: true },
  { id: "search", title: "Search vault", shortcut: "⇧⌘F", needsVault: true },
  { id: "find", title: "Find in file", shortcut: "⌘F", when: findable },
  { id: "find-replace", title: "Find and replace", shortcut: "⌥⌘F", when: isEdited },
  { id: "find-next", title: "Find next", shortcut: "⌘G", hidden: true },
  { id: "find-previous", title: "Find previous", shortcut: "⇧⌘G", hidden: true },
  { id: "new-note", title: "New note", shortcut: "⌘N", needsVault: true },
  { id: "new-folder", title: "New folder", shortcut: "⇧⌘N", needsVault: true },
  { id: "rename-note", title: "Rename file…", noteTitle: "Rename note…", when: anyFile },
  { id: "duplicate-file", title: "Duplicate file", noteTitle: "Duplicate note", when: anyFile },
  { id: "delete-note", title: "Delete file", noteTitle: "Delete note", when: anyFile },
  { id: "note-history", title: "Note history", when: isVersioned, opensOverlay: true },
  { id: "trash", title: "Trash", needsVault: true, opensOverlay: true },
  { id: "copy-file-path", title: "Copy file path", when: anyFile },
  { id: "show-in-files", title: "Show in Files", when: anyFile },
  { id: "reveal-in-finder", title: REVEAL_LABEL, when: anyFile },
  { id: "save", title: "Save now", shortcut: "⌘S", hidden: true },
  { id: "lint-note", title: "Format file", shortcut: "⌥⌘L", when: isEdited },
  { id: "lint-vault", title: "Format vault", needsVault: true },
  { id: "review-words", title: "Review words", when: isLanguage },
  { id: "correct-writing", title: "Correct writing", when: isWriting },
  { id: "word-count", title: "Word count", when: (path) => isNote(path) || isTypeset(path) || isHtml(path) },
  { id: "copy-page-link", title: "Copy link to page", when: isPdf },
  { id: "unused-images", title: "Show unused images", needsVault: true },
  { id: "textbook-review", title: "Review textbook cleanup", when: isMarkdownBook, opensOverlay: true },
  { id: "broken-links", title: "Show broken links", needsVault: true, opensOverlay: true },
  { id: "compile-file", title: "Compile to executable…", when: canCompile },
  { id: "run-file", title: "Run file", shortcut: "⌘R", when: (path) => runKind(path) !== null, needsVault: true },
  { id: "setup-environment", title: "Configure environment…", when: (path) => isNotebook(path) || runKind(path) !== null, needsVault: true, opensOverlay: true },
  { id: "run-all-cells", title: "Run all cells", when: isNote },
  { id: "stop-cell", title: "Stop running cells", when: isNote },
  { id: "restart-sessions", title: "Restart sessions", when: isNote },
  { id: "clear-outputs", title: "Clear outputs", when: isNote },
  { id: "go-back", title: "Go back", shortcut: "⌘[", hidden: true },
  { id: "go-forward", title: "Go forward", shortcut: "⌘]", hidden: true },
  { id: "split-right", title: "Split right", shortcut: "⌘\\", needsVault: true },
  { id: "editing-view", title: "Editing view", when: hasView("edit"), view: "edit" },
  { id: "toggle-reading", title: "Reading view", shortcut: "⌘E", when: hasView("read"), view: "read" },
  { id: "toggle-raw", title: "Raw view", shortcut: "⇧⌘E", when: hasView("raw"), view: "raw" },
  { id: "toggle-split-view", title: "Split view", shortcut: "⌥⌘E", when: isMarkdown },
  { id: "add-property", title: "Add tag or property", when: isMarkdown },
  { id: "toggle-lock", title: "Lock file", when: isMarkdown },
  { id: "close-tab", title: "Close tab", shortcut: "⌘W", hidden: true },
  { id: "new-tab", title: "New tab", shortcut: "⌘T", hidden: true, needsVault: true },
  { id: "reopen-closed-tab", title: "Reopen closed tab", shortcut: "⇧⌘T", needsVault: true },
  { id: "toggle-left-sidebar", title: "Toggle sidebar", shortcut: "⌘B" },
  { id: "toggle-copilot", title: "Toggle copilot", shortcut: "⌘L", needsVault: true },
  { id: "toggle-terminal", title: "Terminal", needsVault: true },
  { id: "new-copilot-chat", title: "New copilot chat", needsVault: true },
  { id: "float-copilot", title: "Float or dock copilot", hidden: true, needsVault: true },
  { id: "fullscreen-copilot", title: "Full-screen copilot", hidden: true, needsVault: true },
  { id: "new-copilot-tab", title: "New copilot tab", hidden: true, needsVault: true },
  { id: "ask-copilot", title: "Ask Copilot", needsVault: true },
  { id: "explain", title: "Explain selection" },
  { id: "show-outline", title: "Outline", shortcut: "⇧⌘I", when: hasOutline, needsVault: true },
  { id: "clear-annotations", title: "Clear all annotations", when: isPdf },
  { id: "show-in-pdf-beside", title: "Show in PDF beside", when: isNote, beside: true },
  { id: "pdf-next-page-beside", title: "Next page in PDF beside", shortcut: "⌥⇧⌘↓", beside: true },
  { id: "pdf-previous-page-beside", title: "Previous page in PDF beside", shortcut: "⌥⇧⌘↑", beside: true },
  { id: "zoom-in", title: "Zoom in", shortcut: "⌘=", hidden: true },
  { id: "zoom-out", title: "Zoom out", shortcut: "⌘-", hidden: true },
  { id: "zoom-reset", title: "Reset zoom", shortcut: "⌘0", hidden: true },
  { id: "daily-today", title: "Today's daily note", shortcut: "⇧⌘D", needsVault: true },
  { id: "open-tasks", title: "Open tasks", aliases: "todo checklist", needsVault: true },
  { id: "insert-code-block", title: "Insert code block", shortcut: "⇧⌘C", when: isMarkdown },
  { id: "paste-plain", title: "Paste as plain text", shortcut: "⇧⌘V", hidden: true },
  { id: "fold-all-headings", title: "Fold all headings", shortcut: "⇧⌘[", when: isNote },
  { id: "unfold-all-headings", title: "Unfold all headings", shortcut: "⇧⌘]", when: isNote },
  { id: "new-source-file", title: "New source file", needsVault: true, opensOverlay: true },
  { id: "new-drawing", title: "New drawing", needsVault: true },
  { id: "new-notebook", title: "New notebook", needsVault: true, opensOverlay: true },
  { id: "new-language", title: "New language", aliases: "learn words vocabulary flashcards", needsVault: true, opensOverlay: true },
  { id: "new-web-link", title: "New website", aliases: "browser bookmark shortcut url page", needsVault: true, opensOverlay: true },
  { id: "open-web-viewer", title: "Open web viewer", aliases: "browser website url", needsVault: true, opensOverlay: true },
  { id: "import-pluto", title: "Import Pluto notebook", needsVault: true },
  { id: "export-pluto", title: "Export as Pluto notebook", when: isNotebook, needsVault: true },
  { id: "import-jupyter", title: "Open as notebook", when: isJupyter, needsVault: true },
  { id: "export-jupyter", title: "Export as Jupyter notebook", when: isNotebook, needsVault: true },
  { id: "export-pdf", title: "Export as PDF", when: exportsPdf, needsVault: true },
  { id: "settings", title: "Settings", shortcut: "⌘,", needsVault: true, opensOverlay: true },
  { id: "change-theme", title: "Change theme", opensOverlay: true },
  { id: "change-interface-font", title: "Change interface font", aliases: "UI font", opensOverlay: true },
  { id: "change-file-font", title: "Change text font", opensOverlay: true },
  { id: "change-code-font", title: "Change code font", opensOverlay: true },
  { id: "change-font-size", title: "Change font size", opensOverlay: true },
  { id: "open-vault", title: "Open vault", shortcut: "⇧⌘O" },
  { id: "close-vault", title: "Close vault" },
  { id: "quit", title: "Quit Orchid", shortcut: "⌘Q", hidden: true },
  { id: "check-for-updates", title: "Check for updates" },
  { id: "restart-to-update", title: "Restart to update" },
] as const satisfies readonly CommandDef[];

export type CommandId = (typeof TABLE)[number]["id"];
export const COMMANDS: readonly (CommandDef & { id: CommandId })[] = TABLE;
export const commandById: ReadonlyMap<string, CommandDef & { id: CommandId }> = new Map(COMMANDS.map((c) => [c.id, c]));

export const DEFAULT_SHORTCUTS: Record<string, string | undefined> = Object.fromEntries(
  COMMANDS.map((c) => [c.id, c.shortcut]),
);
