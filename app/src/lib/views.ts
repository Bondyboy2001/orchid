// What draws each kind of file, and the views it can be switched between.
import { loadEditor, loadNotebook } from "./editor/loader";
import type { IconName } from "./icons/icons";
import { isHtml, isJupyter, isLanguage, isMarkdown, isNotebook, isPdf, isTabular, isText } from "./paths";
import type { ViewMode } from "./state/workspace.svelte";
import { loadPdfPane } from "./ui/pdfLoader";

interface View {
  mode: ViewMode;
  label: string;
  icon: IconName;
  /** The command that switches to it. */
  command: "editing-view" | "toggle-reading" | "toggle-raw";
}

const RAW: View = { mode: "raw", label: "Raw view", icon: "code", command: "toggle-raw" };
const NOTE: readonly View[] = [
  { mode: "edit", label: "Editing view", icon: "pencil", command: "editing-view" },
  { mode: "read", label: "Reading view", icon: "book-open", command: "toggle-reading" },
  RAW,
];
const TABLE: readonly View[] = [{ mode: "edit", label: "Table view", icon: "table", command: "editing-view" }, RAW];
const JUPYTER: readonly View[] = [{ mode: "edit", label: "Notebook view", icon: "book-open", command: "editing-view" }, RAW];
/** A page too long for an editor shows as its preview until raw view is asked for. */
const PAGE: readonly View[] = [RAW];

/** The views the file at `path` has; a switch between them is worth showing
 *  for two or more. */
export function viewsOf(path: string): readonly View[] {
  if (isMarkdown(path)) return NOTE;
  if (isTabular(path)) return TABLE;
  if (isJupyter(path)) return JUPYTER;
  return isHtml(path) ? PAGE : [];
}

/** The view of `path` a tab in `mode` shows: one opened in reading view, by
 *  the default view setting, shows a table as its table. */
export const shownMode = (path: string, mode: ViewMode): ViewMode =>
  mode === "read" && !viewsOf(path).some((v) => v.mode === "read") ? "edit" : mode;

export type Viewer = "editor" | "notebook" | "table" | "jupyter" | "language" | "pdf";

/** What draws the file at `path` in `mode`; null for the kinds with nothing
 *  heavy to load ahead. */
export function viewerOf(path: string, mode: ViewMode): Viewer | null {
  if (isPdf(path)) return "pdf";
  if (isNotebook(path)) return "notebook";
  if (isLanguage(path)) return "language";
  if (mode !== "raw" && isTabular(path)) return "table";
  if (mode !== "raw" && isJupyter(path)) return "jupyter";
  return isText(path) ? "editor" : null;
}

const LOADERS: Record<Viewer, () => Promise<unknown>> = {
  editor: loadEditor,
  notebook: loadNotebook,
  table: () => import("./table/CsvView.svelte"),
  jupyter: () => import("./ui/JupyterView.svelte"),
  language: () => import("./language/LanguageView.svelte"),
  pdf: loadPdfPane,
};

/** Load `viewer`'s code ahead of a file it draws. */
export const preloadViewer = (viewer: Viewer): Promise<unknown> => LOADERS[viewer]();

/** Load what opening the file at `path` takes, once it looks like being
 *  opened (pointed at, or selected in a list): the open is then quick. */
export function preloadFile(path: string, mode: ViewMode) {
  const viewer = viewerOf(path, mode);
  if (!viewer) return;
  void preloadViewer(viewer).catch(() => {});
  if (viewer === "editor" && !isMarkdown(path)) void import("./editor/sourceSetup").catch(() => {});
}
