// Notebook cells: each note's cell outputs, kept in memory until the note's
// last tab closes and never written to the note, and the runs that fill them.
// A note's views (split panes) share one Notebook. A `.notebook`'s outputs
// are also kept outside the vault, so they show again when it next opens,
// and its kernels outlive its last tab for a while.
import { LANGUAGES } from "@orchid/shared/gen/languages";
import { BoundedMap } from "../boundedMap";
import { cellMagic } from "../notebook/cellMagic";
import { sentCode } from "../notebook/sliders";
import { type AnsiPart, type Backend, type BatchCellResult, type CellExit, type CellOutput, detailOf, type Symbols } from "../ipc";
import { canonicalLanguage } from "../notebook/notebook";
import { isNotebook, movedPath } from "../paths";
import { errorMessage } from "../primitives/errorMessage";
import { collapseOverprinted, CSI_RE, PlainStreamText } from "./streamText";
import { outputPatch, type SavedSnapshot } from "./outputPatch";
import { ID_BASE } from "../window";

/** How long a notebook's kernels (and outputs in memory) stay once its last
 *  tab closes, so opening it again soon finds its variables. */
export const KEEP_ALIVE_MS = 5 * 60 * 1000;

/** How long after a run ends a notebook's outputs are saved. */
const SAVE_AFTER_MS = 1000;

/** Analyses remembered (by language and code), across notebooks. */
const MAX_SYMBOLS = 4000;

/** A cell's outputs as saved between sessions. */
interface SavedCell {
  code: string;
  language: string;
  status: CellState;
  count: number | null;
  millis: number | null;
  outputs: CellOutput[];
  error: string | null;
  at: number;
}

export const FINAL: ReadonlySet<CellState> = new Set(["ok", "error", "stopped", "died", "failed"]);

/** Strip derived ANSI caches before persisting outputs to disk. */
function stripParts(o: CellOutput): CellOutput {
  if (o.type === "stream" && (o.lines !== undefined || o.tail !== undefined)) {
    const { lines: _l, tail: _t, ...rest } = o;
    return rest;
  }
  if ((o.type === "value" || o.type === "error") && "parts" in o && o.parts !== undefined) {
    const { parts: _, ...rest } = o;
    return rest as CellOutput;
  }
  if (o.type === "display") return { ...o, output: stripParts(o.output) };
  return o;
}

/** The languages whose live kernel can drop variables. */
const FORGET_LANGUAGES = new Set(LANGUAGES.filter((l) => l.forgets).map((l) => l.id));

/** "asking": set aside while it waited for `input()`, so the cells behind it
 *  ran; answering it runs it again. */
type CellState = "queued" | "running" | "asking" | "ok" | "error" | "stopped" | "died" | "failed";

const busy = (c: Cell) => c.status === "running" || c.status === "queued";

/** How many runs of finished lines share a page of a stream's view. */
const PAGE = 64;

/** Merge adjacent ANSI parts with identical classes across a slice of lines
 *  so a 64-line plain-text page becomes 1 text node instead of 64 Svelte branches. */
function compactPage(lines: AnsiPart[][], from = 0, to = lines.length): AnsiPart[] {
  const out: AnsiPart[] = [];
  for (let i = from; i < to; i++) {
    const line = lines[i];
    for (let j = 0; j < line.length; j++) {
      const part = line[j];
      const prev = out[out.length - 1];
      if (prev && prev.cls === part.cls) {
        prev.text += part.text;
      } else {
        out.push({ text: part.text, cls: part.cls });
      }
    }
  }
  return out;
}

/** A stream output as it shows: parsed as it arrives, so long output costs
 *  each chunk once instead of the whole text again. Finished lines come in
 *  compacted pages, so a new line replaces only the last page and 5,000 lines
 *  of plain text render as ~78 text nodes instead of 5,000 Svelte blocks. */
class StreamView {
  pages = $state.raw<AnsiPart[][]>([]);
  tail = $state.raw<AnsiPart[]>([]);
  #done: AnsiPart[][] = [];
  #shown = 0;
  #plain = new PlainStreamText();

  add(text: string, lines?: AnsiPart[][], tail?: AnsiPart[]) {
    if (lines !== undefined) {
      if (lines.length) {
        this.#done.push(...lines);
        this.#syncPages();
      }
      this.tail = tail ?? [];
      return;
    }
    const view = this.#plain.add(text);
    if (view.lines.length) {
      this.#done.push(...view.lines);
      this.#syncPages();
    }
    this.tail = view.tail;
  }

  #syncPages() {
    if (this.#done.length === this.#shown) return;
    const from = this.#shown - (this.#shown % PAGE);
    const pages = this.pages.slice(0, from / PAGE);
    for (let i = from; i < this.#done.length; i += PAGE) {
      pages.push(compactPage(this.#done, i, Math.min(i + PAGE, this.#done.length)));
    }
    this.pages = pages;
    this.#shown = this.#done.length;
  }
}

export class Cell {
  readonly id: number;
  readonly language: string;
  /** The code it ran, to find its block again after an app-made edit
   *  (formatted since, if it was). */
  code: string;
  run = 0;
  /** Its run has gone to the backend (it may still wait its turn there). */
  sent = false;
  /** The exact code (after slider substitution) this run executed. */
  ran?: string;
  status = $state<CellState>("queued");
  kernel = $state("");
  count = $state<number | null>(null);
  outputs = $state.raw<CellOutput[]>([]);
  started = $state(0);
  millis = $state<number | null>(null);
  /** Why it couldn't run (unknown language, kernel didn't start). */
  error = $state<string | null>(null);
  /** The notebook's session it ran in (`Notebook.epoch`); -1 for outputs
   *  from an earlier session. */
  epoch = -1;
  /** Shown from an earlier session: found again by its code, as its block
   *  may have moved since. */
  restored = false;
  /** Each stream output's view, by its place in `outputs` (allocated lazily on
   *  first render so restoring hundreds of off-screen cells skips StreamView work). */
  #streams: (StreamView | undefined)[] = [];
  /** Where each display a later update can replace is, in `outputs`. */
  #displays = new Map<string, number>();
  /** Whether it printed or showed any text (what Copy needs), kept as the
   *  output comes rather than read from all of it on every chunk. */
  printed = $state(false);
  /** What it asks for with `input()` while it waits for a typed line. */
  asking = $state<{ prompt: string; password: boolean } | null>(null);
  /** Packages currently being installed before this cell executes. */
  installing = $state<string[] | null>(null);
  /** The lines typed for its `input()`s, in turn: a run again after it was
   *  set aside gets them without asking. */
  answers: string[] = [];
  /** Set aside and since answered: the lines its run again gets. */
  replay: string[] | null = null;

  constructor(id: number, language: string, code: string) {
    this.id = id;
    this.language = language;
    this.code = code;
  }

  /** Cached JSON for `saveOutputs` so unchanged cells (e.g. megabyte plots)
   *  aren't re-stringified on the main thread when another cell finishes. */
  #savedJson: string | null = null;
  #savedAt = -1;
  #savedCode = "";

  toSavedCell(at: number): SavedCell {
    const { code, language, status, count, millis, error } = this;
    return { code, language, status, count, millis, error, outputs: this.outputs.map(stripParts), at };
  }

  savedJsonAt(at: number): string {
    if (this.#savedJson !== null && this.#savedAt === at && this.#savedCode === this.code) {
      return this.#savedJson;
    }
    this.#savedJson = JSON.stringify(this.toSavedCell(at));
    this.#savedAt = at;
    this.#savedCode = this.code;
    return this.#savedJson;
  }

  add(o: CellOutput) {
    this.#savedJson = null;
    if (o.type === "started") {
      this.kernel = o.kernel;
      return;
    }
    if (o.type === "input") {
      this.asking = { prompt: o.prompt, password: o.password };
      return;
    }
    if (o.type === "clear") {
      this.outputs = [];
      this.#streams = [];
      this.#displays.clear();
      this.printed = false;
      return;
    }
    if (o.type === "display") {
      const at = o.update ? this.#displays.get(o.id) : undefined;
      if (at === undefined) this.#displays.set(o.id, this.outputs.length);
      return this.#show(o.output, at);
    }
    this.#show(o);
  }

  /** Show `o`: in place of output `at`, or after the rest. */
  #show(o: CellOutput, at?: number) {
    if ((o.type === "stream" || o.type === "value") && !this.printed && /\S/.test(o.text)) this.printed = true;
    if (at !== undefined) {
      const next = this.outputs.slice();
      next[at] = o;
      this.outputs = next;
      return;
    }
    const last = this.outputs.at(-1);
    // One part per stretch of a stream keeps long output to a few elements.
    if (o.type === "stream" && last?.type === "stream" && last.stderr === o.stderr) {
      last.text += o.text;
      this.stream(this.outputs.length - 1).add(o.text, o.lines, o.tail);
      return;
    }
    const copy = o.type === "stream" ? { ...o } : o;
    if (copy.type === "stream") {
      const view = new StreamView();
      view.add(copy.text, copy.lines, copy.tail);
      this.#streams[this.outputs.length] = view;
    }
    this.outputs = [...this.outputs, copy];
  }

  /** Populate a restored cell in one batch without per-output array copying or
   *  eager StreamView construction for off-screen cells. */
  restoreOutputs(savedOutputs: readonly CellOutput[]) {
    if (!savedOutputs.length) return;
    const out: CellOutput[] = [];
    for (const o of savedOutputs) {
      if (o.type === "started") {
        this.kernel = o.kernel;
        continue;
      }
      if (o.type === "input") {
        this.asking = { prompt: o.prompt, password: o.password };
        continue;
      }
      if (o.type === "clear") {
        out.length = 0;
        this.#displays.clear();
        this.printed = false;
        continue;
      }
      if (o.type === "display") {
        const at = o.update ? this.#displays.get(o.id) : undefined;
        if (at === undefined) this.#displays.set(o.id, out.length);
        const inner = o.output;
        if ((inner.type === "stream" || inner.type === "value") && !this.printed && /\S/.test(inner.text)) this.printed = true;
        if (at !== undefined) out[at] = inner;
        else out.push(inner);
        continue;
      }
      if ((o.type === "stream" || o.type === "value") && !this.printed && /\S/.test(o.text)) this.printed = true;
      const last = out.at(-1);
      if (o.type === "stream" && last?.type === "stream" && last.stderr === o.stderr) {
        last.text += o.text;
        delete last.lines;
        delete last.tail;
        continue;
      }
      out.push(o.type === "stream" ? { ...o } : o);
    }
    this.outputs = out;
  }

  /** The view of stream output `i`, built on demand when rendered. */
  stream(i: number): StreamView {
    let view = this.#streams[i];
    if (!view) {
      view = new StreamView();
      const o = this.outputs[i];
      if (o?.type === "stream") view.add(o.text, o.lines, o.tail);
      this.#streams[i] = view;
    }
    return view;
  }

  finish(exit: CellExit) {
    this.#savedJson = null;
    // Set aside, it still asks: the prompt stays answerable.
    if (exit.status !== "asking") this.asking = null;
    this.installing = null;
    this.status = exit.status;
    this.count = exit.count;
    this.millis = exit.millis;
  }
}

const plainText = (s: string) => s.replace(CSI_RE, "");

export function errorSummary({ name, message }: Extract<CellOutput, { type: "error" }>) {
  if (!message) return name;
  const detail = errorMessage(message);
  return !name || name === "Error" || detail === name || detail.startsWith(`${name}:`) ? detail : `${name}: ${detail}`;
}

export const formatErrorOutput = (o: Extract<CellOutput, { type: "error" }>) =>
  plainText(o.traceback.length ? o.traceback.join("\n") : errorSummary(o));

/** A cell's output as text, without its colours. Made only when asked
 *  for, as it reads all of a long output. */
export function cellOutputText(cell: Cell): string {
  return [
    ...(cell.error ? [cell.error] : []),
    ...cell.outputs.flatMap((o) => {
      if (o.type === "stream") return [plainText(collapseOverprinted(o.text))];
      if (o.type === "value") return [plainText(o.text)];
      if (o.type === "markup") return [o.text];
      if (o.type === "error") return [formatErrorOutput(o)];
      return [];
    }),
  ]
    .join("")
    .replace(/^(?:[^\S\n]*\n)+/, "")
    .trimEnd();
}

/** Just a cell's error message or traceback as plain text, falling back to its
 *  full output when the error came through a stream. */
export function cellErrorText(cell: Cell): string {
  const errors = [
    ...(cell.error ? [cell.error] : []),
    ...cell.outputs.flatMap((o) => (o.type === "error" ? [formatErrorOutput(o)] : [])),
  ]
    .join("\n")
    .replace(/^(?:[^\S\n]*\n)+/, "")
    .trimEnd();
  return errors || cellOutputText(cell);
}

export class Notebook {
  cells = $state<Record<number, Cell>>({});
  /** Where each cell's code block starts, as the editors last mapped it. */
  anchors = new Map<number, number>();
  /** Each cell's block's code when the last editor showing it closed, to
   *  tell, when one opens again, whether the text changed meanwhile (on
   *  disk) under the anchors. Gone at the next edit in an open editor. */
  seen = new Map<number, string>();
  /** Counts the notebook's sessions: a restart (or a crash) starts another,
   *  and cells run in an earlier one no longer count as run. */
  epoch = 0;
  /** The notebook's primary cell language. */
  language = $state<string | null>(null);
  /** Each slider's value, by its variable. */
  sliders = $state<Record<string, number>>({});
  /** The names the notebook's cells defined at its last reactive run. */
  defined = new Map<string, Set<string>>();
  /** The cells run since the notebook was last idle (the progress bar's). */
  batch = $state<number[]>([]);
  #listeners = new Set<(finished?: Cell) => void>();
  #cellListeners = new Map<number, Set<() => void>>();
  #deferred = 0;
  #deferredDirty = false;
  /** Counts `changed` calls: whether an editor's cells are current. */
  version = 0;
  /** Whether outputs changed since last save or restore. */
  dirty = false;

  /** Called when cells come, go or finish (`finished`, the one that did), so
   *  editors redraw their widgets. */
  listen(fn: (finished?: Cell) => void): () => void {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  /** Called when cell `id` may have changed (or on bulk changes), avoiding
   *  O(N²) fan-out to every cell button during Run All. */
  listenCell(id: number, fn: () => void): () => void {
    let set = this.#cellListeners.get(id);
    if (!set) {
      set = new Set();
      this.#cellListeners.set(id, set);
    }
    set.add(fn);
    return () => {
      set?.delete(fn);
      if (set && set.size === 0) this.#cellListeners.delete(id);
    };
  }

  /** Coalesce multiple `changed()` calls inside `fn` (e.g. queuing Run All)
   *  into a single notification. */
  defer(fn: () => void) {
    this.#deferred++;
    try {
      fn();
    } finally {
      this.#deferred--;
      if (this.#deferred === 0 && this.#deferredDirty) {
        this.#deferredDirty = false;
        this.changed();
      }
    }
  }

  changed(finished?: Cell) {
    if (this.#deferred > 0) {
      this.#deferredDirty = true;
      return;
    }
    this.version++;
    for (const fn of this.#listeners) fn(finished);
    if (finished) {
      const fns = this.#cellListeners.get(finished.id);
      if (fns) for (const fn of fns) fn();
    } else {
      for (const fns of this.#cellListeners.values()) {
        for (const fn of fns) fn();
      }
    }
  }
}

interface BatchRunItem {
  language: string;
  code: string;
  at: number;
  id?: number;
  send?: string;
}

export class Notebooks {
  #backend: Backend;
  #books = new Map<string, Notebook>();
  /** The last run of each (note, language): when it started in the
   *  backend, and when it ended. The next one waits for it (see `#chain`). */
  #chains = new Map<string, { sent: Promise<void>; done: Promise<void> }>();
  #next = ID_BASE + 1;
  languages = $state<Set<string>>(new Set());
  #symbols = new BoundedMap<string, Symbols | null>(MAX_SYMBOLS);
  /** Notebooks whose last tab closed, waiting out `KEEP_ALIVE_MS`. */
  #closing = new Map<string, ReturnType<typeof setTimeout>>();
  #committed = new WeakMap<Notebook, SavedSnapshot>();
  #writing = new Map<string, Promise<void>>();
  #saving = new Map<string, ReturnType<typeof setTimeout>>();

  /** Notebooks whose outputs last failed to save: `onSaveError` runs once, till one works. */
  #unsaved = new Set<string>();
  #restoring = new Map<string, Promise<void>>();
  #restored = new Set<string>();
  #loading: Promise<void> | null = null;
  #onSaveError: (path: string, message: string) => void;

  #rustWarnings: () => boolean;

  constructor(backend: Backend, { onSaveError = () => {}, rustWarnings = () => true }: {
    onSaveError?: (path: string, message: string) => void;
    rustWarnings?: () => boolean;
  } = {}) {
    this.#rustWarnings = rustWarnings;
    this.#backend = backend;
    this.#onSaveError = onSaveError;
  }

  /** URL a cell's rendered video or picture loads from. */
  mediaUrl(path: string): string {
    return this.#backend.mediaUrl(path);
  }

  ensureLoaded(): Promise<void> {
    return (this.#loading ??= this.load());
  }

  async load() {
    const req = (async () => {
      try {
        this.languages = new Set(await this.#backend.cellLanguages());
      } catch {
        // No run buttons, but notes still work.
        return;
      }
      for (const [path, shown] of this.#shown) {
        for (const fences of shown.views.values()) this.#warm(path, shown, fences);
      }
      // Editors that opened first draw their run buttons now.
      for (const book of this.#books.values()) book.changed();
    })();
    this.#loading = req;
    return req;
  }

  runs(fence: string): boolean {
    const lower = fence.trim().toLowerCase();
    return this.languages.has(lower) || this.languages.has(canonicalLanguage(lower));
  }

  get(path: string): Notebook {
    this.#keep(path);
    let book = this.#books.get(path);
    if (!book) {
      book = new Notebook();
      this.#books.set(path, book);
      if (isNotebook(path)) {
        void this.ensureLoaded();
        const p = this.#restore(path, book).finally(() => {
          if (this.#books.get(path) === book) this.#restored.add(path);
        });
        this.#restoring.set(path, p);
      }
    }
    return book;
  }

  isRestored(path: string): boolean {
    return !isNotebook(path) || this.#restored.has(path);
  }

  ensureRestored(path: string): Promise<void> {
    if (!isNotebook(path)) return Promise.resolve();
    this.get(path);
    return this.#restoring.get(path) ?? Promise.resolve();
  }

  #resetBatchIfIdle(book: Notebook) {
    const hasBusy = book.batch.some((cid) => {
      const c = book.cells[cid];
      return c !== undefined && busy(c);
    });
    if (hasBusy) return;
    if (book.batch.length === 0 && Object.values(book.cells).some(busy)) return;
    book.batch = [];
  }

  /** Run `code` as the cell whose block starts at `at` (`id` when it ran
   *  before). Cells of one language run one at a time, in order. `send` is
   *  what the kernel runs, when not the block's code itself (sliders set). */
  run(path: string, language: string, code: string, at: number, id?: number, { send, ahead, answers }: { send?: string; ahead?: string[]; answers?: string[] } = {}): number {
    const book = this.get(path);
    const cellId = id ?? this.#next++;
    this.#resetBatchIfIdle(book);
    // Re-running a cell that is still going ends that run first, so Stop can
    // never lose track of it. Only that run: the cells queued behind it may
    // be this same reactive run's.
    if (id !== undefined) this.stop(path, id, { behind: false });
    if (!book.batch.includes(cellId)) book.batch.push(cellId);
    const cell = new Cell(cellId, language, code);
    cell.run = this.#next++;
    const was = book.cells[cellId]?.code;
    const replay = answers ?? book.cells[cellId]?.replay;
    if (replay) cell.answers = [...replay];
    cell.epoch = book.epoch;
    cell.ran = send ?? code;
    book.cells[cellId] = cell;
    book.anchors.set(cellId, at);
    book.changed();
    // A cell waiting for input holds its kernel: it's set aside for this one.
    this.#park(book, language, cellId);
    this.#chain(path, language, (before, started) => this.#execute(this.#pathOf(book, path), book, cell, send ?? code, before, started, ahead, was !== code ? was : undefined));
    return cellId;
  }

  /** Run a batch of cells in `language`, resolving precomputed Rust cells in
   *  a single IPC and redraw while falling back to `#execute` for any cell
   *  needing streaming or `evcxr`. */
  runBatch(path: string, language: string, items: readonly BatchRunItem[]): number[] {
    const book = this.get(path);
    const runRustBatch = this.#backend.runRustBatch?.bind(this.#backend);
    if (canonicalLanguage(language) !== "rust" || items.length < 2 || !runRustBatch) {
      const ahead = items.slice(1).map((item) => item.code);
      const ids: number[] = [];
      book.defer(() => {
        items.forEach((item, n) => {
          ids.push(this.run(path, item.language, item.code, item.at, item.id, {
            send: item.send,
            ahead: n === 0 && ahead.length ? ahead : undefined,
          }));
        });
      });
      return ids;
    }

    this.#resetBatchIfIdle(book);

    const prepared: { cell: Cell; send: string; was?: string }[] = [];
    const ids: number[] = [];
    book.defer(() => {
      for (const item of items) {
        const cellId = item.id ?? this.#next++;
        if (item.id !== undefined) this.stop(path, item.id, { behind: false });
        if (!book.batch.includes(cellId)) book.batch.push(cellId);
        const cell = new Cell(cellId, item.language, item.code);
        cell.run = this.#next++;
        const prev = book.cells[cellId];
        const was = prev?.code;
        if (prev?.replay) cell.answers = [...prev.replay];
        if (was && was !== item.code && cellMagic(was, canonicalLanguage(item.language) === "python")?.writesFile) {
          this.dropWrittenFiles(path, item.language, was);
        }
        cell.epoch = book.epoch;
        cell.ran = item.send ?? item.code;
        book.cells[cellId] = cell;
        book.anchors.set(cellId, item.at);
        prepared.push({ cell, send: item.send ?? item.code, was: was !== item.code ? was : undefined });
        ids.push(cellId);
      }
      book.changed();
    });

    this.#park(book, language);
    this.#chain(path, language, async (before, started) => {
      await before;
      const active = prepared.filter((p) => p.cell.status === "queued");
      if (!active.length) {
        started();
        return;
      }
      const first = active[0].cell;
      first.status = "running";
      first.epoch = book.epoch;
      first.started = Date.now();
      first.sent = true;
      book.changed(first);

      const notePath = this.#pathOf(book, path);
      let results: (BatchCellResult | null)[] | null = null;
      try {
        results = await runRustBatch(
          notePath,
          active.map((p) => p.send),
          active.map((p) => p.cell.run),
        );
      } catch {
        results = null;
      }

      let anyApplied = false;
      book.defer(() => {
        for (let i = 0; i < active.length; i++) {
          const res = results?.[i];
          const { cell } = active[i];
          if (!res || cell.status === "stopped") continue;
          for (const o of res.outputs) this.#output(book, cell, o);
          cell.finish(res.exit);
          if (res.exit.status === "died") {
            book.epoch++;
            book.defined.clear();
          }
          book.changed(cell);
          anyApplied = true;
        }
      });
      if (anyApplied) this.#saveSoon(this.#pathOf(book, path));

      const fallbacks = active.filter((p, i) => !results?.[i] && (p.cell.status === "queued" || p.cell.status === "running"));
      if (!fallbacks.length) {
        started();
        return;
      }
      const fallbackAhead = fallbacks.slice(1).map((p) => p.send);
      for (let i = 0; i < fallbacks.length; i++) {
        const item = fallbacks[i];
        if (item.cell.status === "running") {
          item.cell.status = "queued";
          item.cell.sent = false;
        }
        await this.#execute(
          this.#pathOf(book, path),
          book,
          item.cell,
          item.send,
          Promise.resolve(),
          i === fallbacks.length - 1 ? started : () => {},
          i === 0 && fallbackAhead.length ? fallbackAhead : undefined,
          item.was,
        );
      }
    });
    return ids;
  }

  /** Where `book` is now (`was`, unless renamed since): a run queued
   *  before a rename runs in the session that moved with the note. */
  #pathOf(book: Notebook, was: string): string {
    if (this.#books.get(was) === book) return was;
    for (const [path, b] of this.#books) if (b === book) return path;
    return was;
  }

  /** Queue `work` behind the note's runs in `language`. It is sent once the
   *  run before has started: the backend keeps them in order and starts it
   *  the moment that one ends, without waiting for the round trip. `work`
   *  gets the end of the run before, and calls `started` once it has
   *  started itself. */
  #chain(path: string, language: string, work: (before: Promise<void>, started: () => void) => Promise<void>) {
    const key = `${path}\n${canonicalLanguage(language)}`;
    const last = this.#chains.get(key);
    let started = () => {};
    const sent = new Promise<void>((resolve) => (started = resolve));
    const before = last?.done ?? Promise.resolve();
    const done = (last?.sent ?? Promise.resolve()).then(() => work(before, started)).catch(() => {}).finally(started);
    this.#chains.set(key, { sent, done });
  }

  /** `before`: the end of the run before it; `was`: the block's code when
   *  it last ran, if it changed (a renamed `%%writefile` drops its old
   *  file). */
  async #execute(path: string, book: Notebook, cell: Cell, code: string, before: Promise<void>, started: () => void, ahead?: string[], was?: string) {
    if (cell.status !== "queued") { // stopped while waiting
      book.changed(cell);
      return;
    }
    // Sent now, it waits in the backend for the run before to end; it shows
    // as running from then, or from its start if that is heard first.
    cell.sent = true;
    const begin = () => {
      if (cell.status !== "queued") return;
      cell.status = "running";
      cell.epoch = book.epoch;
      cell.started = Date.now();
    };
    void before.then(begin);
    // Coalesce bursty stream chunks over a frame (~16 ms) so rapid print loops
    // don't trigger thousands of Svelte reactive updates and DOM redraws.
    let firstStream = true;
    let pending: { stderr: boolean; text: string } | null = null;
    let flushRaf: number | null = null;
    const flushStream = () => {
      if (flushRaf !== null) {
        cancelAnimationFrame(flushRaf);
        flushRaf = null;
      }
      if (!pending) return;
      const chunk = pending;
      pending = null;
      cell.add({ type: "stream", stderr: chunk.stderr, text: chunk.text });
    };
    const scheduleFlush = () => {
      flushRaf ??= requestAnimationFrame(flushStream);
    };
    const output = (o: CellOutput) => {
      if (o.type === "started") {
        begin();
        started();
      }
      if (o.type === "stream") {
        if (firstStream && o.text) {
          firstStream = false;
          flushStream();
          cell.add(o);
          return;
        }
        if (pending && pending.stderr === o.stderr) {
          pending.text += o.text;
        } else {
          flushStream();
          pending = { stderr: o.stderr, text: o.text };
        }
        scheduleFlush();
        return;
      }
      flushStream();
      this.#output(book, cell, o);
    };
    try {
      const exit = await this.#backend.runCell(path, cell.language, code, cell.run, output, ahead, cell.answers.length ? cell.answers : undefined, was, this.#rustWarnings());
      flushStream();
      cell.finish(exit);
      if (exit.status === "died") {
        book.epoch++;
        book.defined.clear();
      }
    } catch (e) {
      flushStream();
      cell.status = "failed";
      cell.asking = null;
      cell.installing = null;
      // The backend's own words ("Couldn't start the Julia kernel: …"), without
      // the "Can't run this file" label meant for Run file.
      cell.error = detailOf(e);
    }
    // A note's scene drops its output once it renders (cells.ts).
    book.changed(cell);
    this.#saveSoon(this.#pathOf(book, path));
  }

  /** One of a cell's outputs: installs aren't the cell's, the rest are. */
  #output(book: Notebook, cell: Cell, o: CellOutput) {
    const language = canonicalLanguage(cell.language);
    if (o.type === "installing") {
      cell.installing = o.packages.length ? o.packages : null;
      return;
    }
    if (o.type === "installed") {
      cell.installing = null;
      return;
    }
    if (o.type === "input" && this.#waiting(book, language, cell.id)) {
      cell.add(o);
      this.#park(book, language);
      return;
    }
    cell.add(o);
  }

  /** What each of `codes` (cells in `language`) defines and uses; null for
   *  a language Orchid can't analyse, or when the analysis fails. Each
   *  cell's code is analysed once. */
  async analyze(language: string, codes: string[]): Promise<(Symbols | null)[]> {
    const key = (code: string) => `${language}\0${code}`;
    const missing = [...new Set(codes.filter((c) => !this.#symbols.has(key(c))))];
    if (missing.length) {
      let found: (Symbols | null)[];
      try {
        found = await this.#backend.analyzeCells(language, missing);
      } catch {
        found = missing.map(() => null);
      }
      missing.forEach((c, i) => this.#symbols.set(key(c), found[i] ?? null));
    }
    return codes.map((c) => this.#symbols.get(key(c)) ?? null);
  }

  /** Silently delete `names` from the note's live `language` session (after
   *  the runs queued before), where the language allows it (Python, R). */
  forget(path: string, language: string, names: string[]) {
    const lang = canonicalLanguage(language);
    if (!names.length || !FORGET_LANGUAGES.has(lang)) return;
    const book = this.get(path);
    this.#park(book, language);
    this.#chain(path, language, () => this.#backend.forgetVariables(this.#pathOf(book, path), lang, names).catch(() => {}));
  }

  /** Delete files a removed `%%writefile` cell wrote from the note's working folder. */
  dropWrittenFiles(path: string, language: string, code: string, kept?: string[]) {
    void this.#backend.dropWrittenFiles(path, language, code, kept).catch(() => {});
  }

  /** Whether a cell of `language` other than `except` waits its turn. */
  #waiting(book: Notebook, language: string, except: number): boolean {
    const lang = canonicalLanguage(language);
    for (const k in book.cells) {
      const c = book.cells[k];
      if (c.id !== except && c.status === "queued" && canonicalLanguage(c.language) === lang) return true;
    }
    return false;
  }

  /** Set aside the cell of `language` waiting for `input()` (not `except`),
   *  so the kernel is free for the cells behind it. It keeps asking, and
   *  runs again once answered. */
  #park(book: Notebook, language: string, except?: number) {
    const lang = canonicalLanguage(language);
    for (const k in book.cells) {
      const c = book.cells[k];
      if (c.id !== except && c.status === "running" && c.asking && canonicalLanguage(c.language) === lang) {
        void this.#backend.parkCell(c.run).catch(() => false);
      }
    }
  }

  /** Stop a cell; cells of its language waiting behind it are cancelled
   *  too, unless `behind` is false. */
  stop(path: string, id: number, { behind = true }: { behind?: boolean } = {}) {
    const book = this.get(path);
    const cell = book.cells[id];
    if (!cell) return;
    if (cell.status === "running") {
      void this.#backend.stopCell(cell.run).catch(() => {});
      const lang = canonicalLanguage(cell.language);
      if (behind) for (const other of Object.values(book.cells)) {
        if (other.status === "queued" && canonicalLanguage(other.language) === lang) this.#cancel(other);
      }
    } else if (cell.status === "queued") this.#cancel(cell);
  }

  /** A queued cell won't run: one already sent waits its turn in the
   *  backend, so it is stopped there too. */
  #cancel(cell: Cell) {
    cell.status = "stopped";
    if (cell.sent) void this.#backend.stopCell(cell.run).catch(() => {});
  }

  /** Give cell `id` the line it asked for with `input()`. True for one set
   *  aside: it is to run again (the editor runs it, and what depends on it),
   *  its earlier lines and this one answered without asking. */
  answer(path: string, id: number, value: string): boolean {
    const cell = this.get(path).cells[id];
    if (!cell?.asking) return false;
    cell.asking = null;
    if (cell.status === "asking") {
      cell.replay = [...cell.answers, value];
      return true;
    }
    if (cell.status !== "running") return false;
    cell.answers.push(value);
    void this.#backend.answerInput(cell.run, value).catch(() => {});
    return false;
  }

  cellActions(path: string) {
    const cells = Object.values(this.#books.get(path)?.cells ?? {});
    return {
      canStop: cells.some((cell) => cell.status === "running" || cell.status === "queued"),
      canClear: cells.length > 0,
      canRestart: cells.some((cell) => !cell.restored) || !!this.#shown.get(path)?.warmed.size,
    };
  }

  /** Stop cell: every running or queued cell in the note. */
  stopAll(path: string) {
    for (const cell of Object.values(this.get(path).cells)) {
      if (cell.status === "running" || cell.status === "queued") this.stop(path, cell.id);
    }
  }

  /** Restart sessions: the next run starts fresh; outputs stay. The
   *  kernels warmed for the note's editors start again at once (unless
   *  `warm` is false: its language is changing), so that run needn't wait. */
  async restart(path: string, { warm = true }: { warm?: boolean } = {}) {
    this.stopAll(path);
    const book = this.get(path);
    book.epoch++;
    book.defined.clear();
    await this.#backend.closeSessions(path);
    const shown = this.#shown.get(path);
    if (!warm || !shown) return;
    const languages = [...shown.warmed];
    shown.warmed.clear();
    this.#warm(path, shown, languages);
  }

  /** Clear outputs: one cell's, or every cell's in the note. A cell still
   *  running or queued is stopped first: once it's gone nothing can reach it. */
  clear(path: string, id?: number) {
    const book = this.get(path);
    for (const key of id === undefined ? Object.keys(book.cells).map(Number) : [id]) {
      this.stop(path, key);
      delete book.cells[key];
      book.anchors.delete(key);
    }
    book.changed();
    this.#saveSoon(path);
  }

  #scheduleClose(path: string) {
    this.#closing.set(path, setTimeout(() => {
      this.#closing.delete(path);
      this.#end(path);
    }, KEEP_ALIVE_MS));
  }

  /** End the sessions of notes no longer open in any tab; a notebook's
   *  after `KEEP_ALIVE_MS`, unless it opens again first. */
  release(open: Set<string>) {
    for (const path of [...this.#books.keys()]) {
      if (open.has(path)) this.#keep(path);
      else if (!isNotebook(path)) this.#end(path);
      else if (!this.#closing.has(path)) this.#scheduleClose(path);
    }
  }

  /** `path` is wanted again: it no longer waits to close. */
  #keep(path: string) {
    clearTimeout(this.#closing.get(path));
    this.#closing.delete(path);
  }

  #end(path: string) {
    const book = this.#books.get(path);
    this.stopAll(path);
    void this.#backend.closeSessions(path).catch(() => {});
    if (book?.dirty || this.#saving.has(path)) void this.#save(path);
    else {
      clearTimeout(this.#saving.get(path));
      this.#saving.delete(path);
    }
    for (const key of this.#chains.keys()) {
      if (key.startsWith(`${path}\n`)) this.#chains.delete(key);
    }
    this.#books.delete(path);
    this.#restoring.delete(path);
    this.#restored.delete(path);
  }

  /** A note or folder was renamed: notebooks and sessions follow (and a
   *  notebook's saved outputs, saved again under its new name). */
  renamed(from: string, to: string) {
    for (const [path, book] of [...this.#books]) {
      const moved = movedPath(path, from, to);
      if (moved === null) continue;
      this.#books.delete(path);
      this.#books.set(moved, book);
      const restoring = this.#restoring.get(path);
      if (restoring) {
        this.#restoring.delete(path);
        this.#restoring.set(moved, restoring);
      }
      if (this.#restored.delete(path)) this.#restored.add(moved);
      // Its queues move too, so a run after the rename waits behind them.
      for (const [key, turn] of [...this.#chains]) {
        if (!key.startsWith(`${path}\n`)) continue;
        this.#chains.delete(key);
        this.#chains.set(`${moved}${key.slice(path.length)}`, turn);
      }
      if (this.#closing.has(path)) {
        this.#keep(path);
        this.#scheduleClose(moved);
      }
      if (this.#saving.has(path)) {
        clearTimeout(this.#saving.get(path));
        this.#saving.delete(path);
      }
      if (this.#unsaved.delete(path)) this.#unsaved.add(moved);
      this.#saveSoon(moved);
    }
    for (const [path, shown] of [...this.#shown]) {
      const moved = movedPath(path, from, to);
      if (moved === null) continue;
      this.#shown.delete(path);
      this.#shown.set(moved, shown);
    }
    for (const [token, path] of [...this.#viewing]) {
      const moved = movedPath(path, from, to);
      if (moved !== null) this.#viewing.set(token, moved);
    }
    void this.#backend.renameSessions(from, to).catch(() => {});
  }

  /** Cell `id`'s code was formatted from `from` to `to`: as it means the
   *  same, it keeps its run (and its outputs, found by its code). */
  reformatted(path: string, id: number, from: string, to: string) {
    const book = this.#books.get(path);
    const cell = book?.cells[id];
    if (!book || cell?.code !== from) return;
    cell.code = to;
    if (cell.ran === from) cell.ran = to;
    else if (cell.ran !== undefined) {
      const lang = canonicalLanguage(cell.language);
      if (sentCode(from, lang, book.sliders) === cell.ran) {
        cell.ran = sentCode(to, lang, book.sliders);
      }
    }
    this.#saveSoon(path);
  }

  /** Match outputs by language and original code. Ambiguous duplicates keep their existing anchors. */
  async reformattedNote(path: string, changes: { at: number; language: string; code: string; out: string }[], active: () => boolean) {
    const book = this.#books.get(path);
    if (!book && !isNotebook(path)) return;
    if (!book && this.#backend.reformatOutputs) {
      if (active() && changes.length) await this.#backend.reformatOutputs(path, changes);
      return;
    }
    const key = (cell: { language: string; code: string }) => canonicalLanguage(cell.language) + "\0" + cell.code;
    const edits = new Map<string, (typeof changes)[number]>();
    for (const change of changes) {
      const k = key(change);
      edits.set(k, edits.has(k) ? { ...change, at: -1 } : change);
    }
    if (book) {
      for (const cell of Object.values(book.cells)) {
        const edit = edits.get(key(cell));
        if (!edit) continue;
        if (book.seen.get(cell.id) === cell.code) book.seen.set(cell.id, edit.out);
        this.reformatted(path, cell.id, cell.code, edit.out);
      }
      return;
    }
    const json = await this.#backend.loadOutputs(path, true);
    if (!json || !active() || this.#books.has(path)) return;
    const { revision, cells }: { revision: string; cells: [number, SavedCell][] } = JSON.parse(json);
    const updates = [];
    for (const [id, cell] of cells) {
      const edit = edits.get(key(cell));
      if (!edit) continue;
      cell.code = edit.out;
      if (edit.at >= 0) cell.at = edit.at;
      updates.push([id, cell]);
    }
    if (updates.length) {
      await this.#backend.saveOutputs(path, JSON.stringify({ base: revision, remove: [], cells: updates }));
    }
  }

  /** Save a notebook's outputs a moment from now (once for a burst of runs). */
  #saveSoon(path: string) {
    if (!isNotebook(path)) return;
    const book = this.#books.get(path);
    if (book) book.dirty = true;
    clearTimeout(this.#saving.get(path));
    this.#saving.set(path, setTimeout(() => void this.#save(path), SAVE_AFTER_MS));
  }

  /** Save every notebook's outputs waiting to be saved now (quit, window
   *  close, blur), and wait for them. */
  async flush() {
    for (const path of [...this.#saving.keys()]) void this.#save(path);
    await Promise.all(this.#writing.values());
  }

  #save(path: string): Promise<void> {
    clearTimeout(this.#saving.get(path));
    this.#saving.delete(path);
    const book = this.#books.get(path);
    if (!book || !isNotebook(path)) return Promise.resolve();
    book.dirty = false;
    const cells = new Map<number, string>();
    for (const cell of Object.values(book.cells)) {
      const at = book.anchors.get(cell.id);
      if (at === undefined || !FINAL.has(cell.status)) continue;
      cells.set(cell.id, cell.savedJsonAt(at));
    }
    // Keep saves in order even if another run finishes during disk I/O.
    const write = async () => {
      const last = this.#committed.get(book);
      const base = last?.path === path ? last : undefined;
      let revision = await this.#backend.saveOutputs(path, outputPatch(cells, base));
      // Another window saved, or the cache was pruned. Rebase with all cells.
      if (revision === null && base) revision = await this.#backend.saveOutputs(path, outputPatch(cells));
      if (revision === null) throw new Error("Couldn't replace the notebook output cache");
      this.#committed.set(book, { path, revision, cells });
      this.#unsaved.delete(path);
    };
    const previous = this.#writing.get(path);
    const pending = (previous ? previous.then(write) : write()).catch((e: unknown) => {
      this.#committed.delete(book);
      book.dirty = true;
      if (this.#unsaved.has(path)) return;
      this.#unsaved.add(path);
      this.#onSaveError(path, errorMessage(e));
    }).finally(() => {
      if (this.#writing.get(path) === pending) this.#writing.delete(path);
    });
    this.#writing.set(path, pending);
    return pending;
  }

  /** Its cells that have finished running, with their outputs. */
  #finished(book: Notebook): SavedCell[] {
    const cells: SavedCell[] = [];
    for (const cell of Object.values(book.cells)) {
      const at = book.anchors.get(cell.id);
      if (at === undefined || !FINAL.has(cell.status)) continue;
      cells.push(cell.toSavedCell(at));
    }
    return cells;
  }

  /** The outputs the notebook at `path` shows (or showed when last open),
   *  by each cell's code: for exporting it with them. */
  async outputsOf(path: string): Promise<SavedCell[]> {
    const book = this.#books.get(path);
    return book ? this.#finished(book) : ((await this.#saved(path)) ?? []);
  }

  /** The outputs saved for the notebook at `path`, or null if they can't be read. */
  async #saved(path: string): Promise<SavedCell[] | null> {
    try {
      const writing = this.#writing.get(path);
      if (writing) await writing;
      const json = await this.#backend.loadOutputs(path);
      return json ? (JSON.parse(json) as { cells: SavedCell[] }).cells : [];
    } catch {
      return null;
    }
  }

  /** Show a notebook's outputs from its last session (cells already run in
   *  this one keep theirs). */
  async #restore(path: string, book: Notebook) {
    const saved = await this.#saved(path);
    if (this.#books.get(path) !== book || !saved?.length) return;
    const have = new Map<string, number>();
    for (const c of Object.values(book.cells)) {
      const k = `${canonicalLanguage(c.language)}\n${c.code}`;
      have.set(k, (have.get(k) ?? 0) + 1);
    }
    for (const s of saved) {
      if (!FINAL.has(s.status)) continue;
      const k = `${canonicalLanguage(s.language)}\n${s.code}`;
      const count = have.get(k) ?? 0;
      if (count > 0) {
        have.set(k, count - 1);
        continue;
      }
      const cell = new Cell(this.#next++, s.language, s.code);
      cell.restored = true;
      cell.restoreOutputs(s.outputs);
      cell.status = s.status;
      cell.count = s.count;
      cell.millis = s.millis;
      cell.error = s.error;
      book.cells[cell.id] = cell;
      book.anchors.set(cell.id, s.at);
    }
    book.changed();
  }

  /** The editors showing each note now, and the languages warmed for it. */
  #shown = new Map<string, { views: Map<object, string[]>; warmed: Set<string> }>();
  /** The note each of those editors shows. */
  #viewing = new Map<object, string>();

  /** `view` shows `path`, whose code blocks are in `fences`: their kernels
   *  start now, so the first run needn't wait for one. */
  show(path: string, view: object, fences: string[]) {
    const before = this.#viewing.get(view);
    if (before !== undefined && before !== path) this.hide(view);
    this.#viewing.set(view, path);
    let shown = this.#shown.get(path);
    if (!shown) {
      shown = { views: new Map(), warmed: new Set() };
      this.#shown.set(path, shown);
    }
    shown.views.set(view, fences);
    if (fences.length > 0 && this.languages.size === 0) void this.ensureLoaded();
    this.#warm(path, shown, fences);
  }

  /** Start the kernels for `fences` not yet warmed for `path`. */
  #warm(path: string, shown: { warmed: Set<string> }, fences: string[]) {
    for (const fence of fences) {
      const language = canonicalLanguage(fence);
      if (!this.runs(fence) || shown.warmed.has(language)) continue;
      shown.warmed.add(language);
      void this.#backend.warmSession(path, language).catch(() => {});
    }
  }

  /** Build a cell's program before it's run (see `Backend.buildAhead`). */
  buildAhead(path: string, language: string, code: string) {
    void this.#backend.buildAhead(path, language, code).catch(() => {});
  }

  /** `view` shows no note. Once nothing shows its note, the kernels warmed
   *  for it that no cell ran in end; ones a cell ran in stay until it closes. */
  hide(view: object) {
    const path = this.#viewing.get(view);
    if (path === undefined) return;
    this.#viewing.delete(view);
    const shown = this.#shown.get(path);
    if (!shown?.views.delete(view) || shown.views.size) return;
    this.#shown.delete(path);
    void this.#backend.coolSessions(path).catch(() => {});
  }

  /** The vault is closing: everything ends now. */
  closeAll() {
    for (const path of [...this.#books.keys()]) {
      this.#keep(path);
      this.#end(path);
    }
  }
}
