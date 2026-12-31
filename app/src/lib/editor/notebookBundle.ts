// Lazy-loaded bundle for notebook/code-cell execution, and cell
// selection (~116 KB raw source), kept out of the startup chunk for plain notes.
import type { Extension } from "@codemirror/state";
import { hrefLink, isNotebook } from "../paths";
import type { NotebookBundleDeps } from "./deps";
import { cells, reactiveRunner } from "./cells";
import { type CellHooks, cellHooks, NOTE_ACTIONS, type NoteAction, type NoteActions } from "./cellsShown";
export { runCellAt } from "./cells";
import { notebookMode } from "./notebookMode";
import { cellSelection } from "./cellSelection";
import { runReactive } from "./reactiveRun";

function noteCells({ cells: books, path, askCopilot, chooseLanguage, onFollow }: NotebookBundleDeps): CellHooks {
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
    chooseLanguage,
    openLink: (href) => onFollow(hrefLink(href), false),
  };
}

export function buildNotebookExtensions(deps: NotebookBundleDeps): Extension {
  return [
    cellHooks.of(noteCells(deps)),
    cells,
    reactiveRunner.of((view, targets) => void runReactive(view, targets)),
    notebookMode,
    cellSelection,
  ];
}
