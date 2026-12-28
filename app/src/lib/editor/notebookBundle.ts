// Lazy-loaded bundle for notebook/code-cell execution, cell selection, and code
// formatting (~116 KB raw source), kept out of the startup chunk for plain notes.
import type { Extension } from "@codemirror/state";
import { hrefLink, isNotebook } from "../paths";
import type { NotebookBundleDeps } from "./deps";
import { cells, reactiveRunner } from "./cells";
import { type CellHooks, cellHooks, NOTE_ACTIONS, type NoteAction, type NoteActions } from "./cellsShown";
export { runCellAt } from "./cells";
import { notebookMode } from "./notebookMode";
import { cellSelection } from "./cellSelection";
import { codeFormatter, formatOnLeave, formatterFor, runAndFormat } from "./codeFormat";

function noteCells({ cells: books, path, askCopilot, onFollow }: NotebookBundleDeps): CellHooks {
  // The path is asked for at each call: a rename changes it.
  const own = (name: NoteAction) => (...args: unknown[]) => (books[name] as (...args: unknown[]) => unknown).call(books, path(), ...args);
  return {
    ...(Object.fromEntries(NOTE_ACTIONS.map((name) => [name, own(name)])) as NoteActions),
    notebook: () => books.get(path()),
    runs: (fence) => books.runs(fence),
    mediaUrl: (file) => books.mediaUrl(file),
    hide: (view) => books.hide(view),
    analyze: (language, codes) => books.analyze(language, codes),
    reactive: () => isNotebook(path()),
    askCopilot: askCopilot ? (block, how) => askCopilot({ path: path(), ...block }, how) : undefined,
    openLink: (href) => onFollow(hrefLink(href), false),
  };
}

export function buildNotebookExtensions(deps: NotebookBundleDeps): Extension {
  return [
    cellHooks.of(noteCells(deps)),
    cells,
    reactiveRunner.of(runAndFormat),
    notebookMode,
    cellSelection,
    codeFormatter.of(formatterFor(deps.backend, deps.path)),
    formatOnLeave,
  ];
}
