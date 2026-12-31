// What the startup editor knows of a note's cells before (and without) the
// lazy notebook bundle: the hooks to their store, and whether they show.
import { Facet, type EditorState, type Line, type Transaction } from "@codemirror/state";
import type { CodeAsk, CodeSnippet } from "../state/copilotHelpers";
import type { Notebook, Notebooks } from "../state/notebooks.svelte";
import { type CodeBlock, fenceLines } from "./codeBlocks";

/** What an editor asks of the store about its own note: the store's methods
 *  taking the note's path first (`NoteActions` has them without it). */
export const NOTE_ACTIONS = ["run", "runBatch", "stop", "answer", "clear", "show", "buildAhead", "forget", "dropWrittenFiles", "reformatted"] as const;
export type NoteAction = (typeof NOTE_ACTIONS)[number];
type WithoutPath<F> = F extends (path: string, ...args: infer A) => infer R ? (...args: A) => R : never;
export type NoteActions = { [K in NoteAction]: WithoutPath<Notebooks[K]> };

type Needed = "run" | "stop" | "clear";

/** A code block's language being asked for. */
export interface LanguageAsk {
  /** Give the block this language. */
  choose(fence: string): void;
  /** The asking is over, whether or not one was chosen. */
  done(): void;
}

export interface CellHooks extends Pick<NoteActions, Needed>, Partial<Omit<NoteActions, Needed>>, Pick<Notebooks, "runs" | "mediaUrl">, Partial<Pick<Notebooks, "hide" | "analyze">> {
  notebook(): Notebook;
  /** A notebook's: runs are reactive (see reactiveRun.ts). */
  reactive?(): boolean;
  /** Follow a link in a cell's Markdown or HTML output. */
  openLink?(href: string): void;
  /** Send lines `from`–`to` (1-based, fences included) to the copilot;
   *  `ask`: to have the block's error fixed or explained. */
  askCopilot?(block: Omit<CodeSnippet, "path">, ask?: CodeAsk): void;
  /** Show the list of languages to change a block to. */
  chooseLanguage?(ask: LanguageAsk): void;
}

export const cellHooks = Facet.define<CellHooks, CellHooks | null>({ combine: (v) => v[0] ?? null });

/** On in the editing and reading views; the raw view shows plain Markdown. */
export const cellsShown = Facet.define<boolean, boolean>({ combine: (v) => v.some(Boolean) });

/** Whether `state` holds a notebook (false before the lazy notebook bundle loads). */
export const isNotebookState = (state: EditorState) => state.facet(cellHooks)?.reactive?.() ?? false;

/** Whether it shows as one: its blocks drawn as cells. */
export const notebookShown = (state: EditorState) => state.facet(cellsShown) && isNotebookState(state);

/** A notebook's block drawn as a cell, as in Pluto: just its code, its fence
 *  lines hidden (notebookMode.ts); its output goes under it, as a note's
 *  does, if its language runs. Its fences' lines, or null for a block drawn as
 *  in a note (in raw view, a Mermaid diagram, in a list or quote, still being
 *  typed, or not yet given its code line). */
export function cellFences(state: EditorState, block: CodeBlock): { open: Line; close: Line } | null {
  return notebookShown(state) && block.language !== "mermaid" ? fenceLines(state.doc, block) : null;
}

let seededImpl: ((state: EditorState) => EditorState) | null = null;
let syncAnchorsImpl: ((tr: Transaction) => void) | null = null;

/** Called once by `cells.ts` when the lazy notebook bundle loads. */
export function registerCellRuntime(
  seedFn: (state: EditorState) => EditorState,
  syncFn: (tr: Transaction) => void,
) {
  seededImpl = seedFn;
  syncAnchorsImpl = syncFn;
}

/** A new editor's `state` with its cells placed against its parse as it is now. */
export function seeded(state: EditorState): EditorState {
  return seededImpl ? seededImpl(state) : state;
}

/** Propagate anchor moves from `tr` back to the notebook store (no-op before cells load). */
export function syncAnchors(tr: Transaction) {
  syncAnchorsImpl?.(tr);
}
