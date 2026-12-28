// Formats code as its language's own formatter does (the shell's format.rs:
// Ruff, Runic, Air, rustfmt, clang-format, deno fmt): a notebook's cell when
// the caret leaves it having edited it, and once it runs; every code block of a note, or a
// whole source file, with Format file (⌥⌘L), and a source file before Run
// file. The edits are only what changed, line by line, so the caret and
// selection keep their places, and each format is its own undo step. A cell
// that changed meanwhile, or doesn't parse, is left as it is.
import { isolateHistory } from "@codemirror/commands";
import { ensureSyntaxTree, syntaxTree, syntaxTreeAvailable } from "@codemirror/language";
import { type ChangeSpec, EditorState, Facet } from "@codemirror/state";
import { type EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { FOLDER_FORMATTED } from "@orchid/shared/gen/languages";
import { type Backend, BackendError, detailOf, type Formatted } from "../ipc";
import { BoundedMap } from "../boundedMap";
import { extensionOf, isNote, parentOf } from "../paths";
import { canonicalLanguage } from "../notebook/notebook";
import { applyChanges, minimalChange } from "../textChange";
import { cellIdAt, holdScroll, keepPlaces } from "./cells";
import { cellHooks } from "./cellsShown";
import { type CodeBlock, blockFromFence, codeBlocks, fenceAt, fenceLines, findSpanAt } from "./codeBlocks";
import { FORMATTED, isCellEdit, isUsersEdit } from "./editOrigins";
import { drawnNotebookCells, drawnNotebookProse } from "./notebookMode";
import { lintNote, proseTidyChange, tidied } from "./format";
import { markdownBlocks } from "./syntax";
import { runReactive } from "./reactiveRun";

/** Formats `code` in `language`; null when there's no formatter for it.
 *  Rejects with why when the formatter fails (often, the code doesn't parse). */
type Formatter = (language: string, code: string, cell: boolean) => Promise<string | null>;

/** The notebook's formatter, for formatting cells as the caret leaves them. */
export const codeFormatter = Facet.define<Formatter, Formatter | null>({ combine: (v) => v[0] ?? null });

/** How long a folder's formatter config lookup is reused before re-checking. */
export const CONFIG_TTL_MS = 2_000;

/** Code larger than this isn't kept in the in-memory format cache. */
const MAX_CACHE_CODE_LEN = 65_536;

// Most cells are short. Bound retained text as well as entry count so a
// large notebook can fit without keeping thousands of 64 KiB strings.
class FormattedOutputs {
  private keys = new Set<string>();
  private chars = 0;

  has(key: string) {
    return this.keys.has(key);
  }

  add(key: string) {
    if (!this.keys.delete(key)) this.chars += key.length;
    this.keys.add(key);
    while (this.keys.size > 8192 || this.chars > 4 * 1024 * 1024) {
      const oldest = this.keys.values().next().value!;
      this.keys.delete(oldest);
      this.chars -= oldest.length;
    }
  }
}

/** Each backend's formats already asked for, by file, its folder's config
 *  (once `ruff.toml` is edited, nothing made under the old one stands),
 *  language and code, so a cell gone back
 *  to, or formatted output checked again, costs nothing; and the languages
 *  it has no formatter for. One still going is shared only with those
 *  waiting as it does (Run mustn't wait on Format's install, nor Format fail
 *  with Run's "Installing"); one done, with all. Keep only cell-relative
 *  parse errors so inserting prose above a cell never stales its line number. */
const caches = new WeakMap<
  Backend,
  {
    known: BoundedMap<string, string>;
    outputs: FormattedOutputs;
    parseErrors: BoundedMap<string, string>;
    pending: Map<string, Promise<string | null>>;
    none: Set<string>;
    configs: Map<string, { at: number; promise: Promise<string> }>;
  }
>();

/** A format not done by now is given up on: longer than the shell's own
 *  limits on an install and a format. */
export const FORMAT_TIMEOUT = 360_000;

function timed<T>(p: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("The formatter took too long")), FORMAT_TIMEOUT);
    p.then(resolve, reject).finally(() => clearTimeout(t));
  });
}

type Ask = { file: string; language: string; code: string; settle: (p: Promise<string | null>) => void };

function byKey(asks: Ask[], key: (ask: Ask) => string) {
  const groups = new Map<string, Ask[]>();
  for (const ask of asks) {
    const k = key(ask);
    const group = groups.get(k);
    if (group) group.push(ask);
    else groups.set(k, [ask]);
  }
  return groups.values();
}

function settleBatch(group: Ask[], done: Promise<Formatted[]>) {
  group.forEach((ask, i) =>
    ask.settle(done.then((all) => {
      const one = all[i];
      if ("Err" in one) throw new BackendError({ kind: "cantFormat", message: one.Err });
      return one.Ok;
    })),
  );
}

function sendNote(backend: Backend, group: Ask[], wait: boolean) {
  const { file, language, code } = group[0];
  if (group.length === 1) {
    const done = timed(backend.formatCode(file, language, code, true, wait));
    group[0].settle(done);
    return done;
  }
  const done = timed(backend.formatCells(file, language, group.map((a) => a.code), wait));
  settleBatch(group, done);
  return done;
}

export function vaultBatches(backend: Backend, active: () => boolean) {
  const queue: (() => Promise<unknown>)[] = [];
  let running = 0;
  const pump = () => {
    while (running < 8 && queue.length) {
      const task = queue.shift()!;
      running++;
      void task().catch(() => {}).finally(() => {
        running--;
        pump();
      });
    }
  };
  const send = (asks: Ask[]) => {
    const perNote = (group: Ask[]) => {
      for (const note of byKey(group, (a) => a.file)) {
        queue.push(async () => {
          if (active()) return await sendNote(backend, note, true);
          for (const ask of note) ask.settle(Promise.reject(new Error("Vault closed")));
        });
      }
    };
    for (const group of byKey(asks, (a) => parentOf(a.file) + "\0" + a.language)) {
      const { file, language } = group[0];
      if (!backend.formatFolderBatch || group.length < 4 || !FOLDER_FORMATTED.includes(language) || !group.some((a) => a.file !== file)) {
        perNote(group);
        continue;
      }
      queue.push(async () => {
        const result = active() && await timed(backend.formatFolderBatch!(file, language, group.map((a) => a.code))).catch(() => null);
        if (result && result.length === group.length) settleBatch(group, Promise.resolve(result));
        else perNote(group);
      });
    }
    pump();
  };
  return batched(backend, true, send);
}

function batched(backend: Backend, wait: boolean, vault?: (asks: Ask[]) => void) {
  const asks: Ask[] = [];
  const send = () => {
    const batch = asks.splice(0);
    if (vault) return vault(batch);
    for (const group of byKey(batch, (a) => a.file + "\0" + a.language)) sendNote(backend, group, wait);
  };
  return (file: string, language: string, code: string) =>
    new Promise<string | null>((settle) => {
      if (!asks.length) queueMicrotask(send);
      asks.push({ file, language, code, settle });
    });
}

function parseLocation(message: string) {
  return /^(?:error:?\s+)?Failed to parse .*?:(\d+):\d+:\s*/i.exec(message)
    ?? /^<standard input>:(\d+):\d+:\s*/.exec(message)
    ?? /^error: Line (\d+), column \d+:\s*/i.exec(message);
}

// Only cache explicit source diagnostics. Installs, timeouts and crashes must retry.
function isCellParseError(message: string): boolean {
  const location = parseLocation(message);
  if (location) return !message.startsWith("error[internal]", location[0].length);
  return message === "ERROR Failed to format stdin: Failed to parse due to syntax errors.";
}

/** `backend`'s formatting for the file at `path()`. Unless `wait`, a
 *  formatter not installed yet isn't waited for: the format fails. */
export function formatterFor(backend: Backend, path: () => string, wait = true, vault?: VaultFormat): Formatter {
  let cache = caches.get(backend);
  if (!cache) {
    cache = {
      known: new BoundedMap(500),
      outputs: new FormattedOutputs(),
      parseErrors: new BoundedMap(128),
      pending: new Map(),
      none: new Set(),
      configs: new BoundedMap(128),
    };
    caches.set(backend, cache);
  }
  const { known, outputs, parseErrors, pending, none, configs } = cache;
  const cellFormat = vault?.batch ?? batched(backend, wait);
  const configOf = (file: string) => {
    const folder = parentOf(file);
    const now = Date.now();
    const cached = configs.get(folder);
    if (cached && now - cached.at < CONFIG_TTL_MS) return cached.promise;
    const promise = Promise.resolve()
      .then(() => backend.formatConfig(file))
      .catch(() => "");
    configs.set(folder, { at: now, promise });
    return promise;
  };
  return async (language, code, cell) => {
    if (cell) language = canonicalLanguage(language);
    if (none.has(language)) return null;
    const file = path();
    const config = vault?.config ?? await configOf(file);
    const run = () => cell ? cellFormat(file, language, code) : timed(backend.formatCode(file, language, code, false, wait));
    if (code.length > MAX_CACHE_CODE_LEN) {
      const out = await run();
      if (out === null) none.add(language);
      return out;
    }

    const prefix = `${file}\0${config}\0${language}\0${cell}\0`;
    const key = prefix + code;
    if (outputs.has(key)) return code;
    const cached = known.get(key);
    if (cached !== undefined) return cached;
    const failure = parseErrors.get(key);
    if (failure !== undefined) throw new BackendError({ kind: "cantFormat", message: failure });

    // A large batch must never evict its own outstanding requests.
    const request = (wait ? "wait:" : "now:") + key;
    const active = pending.get(request);
    if (active) return active;
    const asked = run();
    pending.set(request, asked);
    try {
      const out = await asked;
      if (out === null) none.add(language);
      else if (out.length <= MAX_CACHE_CODE_LEN) {
        outputs.add(prefix + out);
        if (code !== out) known.set(key, out);
      }
      return out;
    } catch (error) {
      const message = detailOf(error);
      if (cell && isCellParseError(message)) parseErrors.set(key, message);
      throw error;
    } finally {
      pending.delete(request);
    }
  };
}

function splitLines(s: string, starts?: number[]): string[] {
  const out: string[] = [];
  let at = 0;
  while (at < s.length) {
    const nl = s.indexOf("\n", at);
    const next = nl < 0 ? s.length : nl + 1;
    if (starts) starts.push(at);
    out.push(s.slice(at, next));
    at = next;
  }
  if (starts) starts.push(at);
  return out;
}

type LineHunk = { from: number; to: number; lines: string[] };
type LineDiffFn = (a: string[], b: string[]) => LineHunk[];

/** The line diff without `diff.wasm`. */
function fallbackDiff(a: string[], b: string[]): LineHunk[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const n = a.length - start - end;
  const m = b.length - start - end;
  if (n === 0 && m === 0) return [];
  if (n === 0 || m === 0) return [{ from: start, to: start + n, lines: b.slice(start, start + m) }];
  if (n * m > 250_000) return [{ from: start, to: start + n, lines: b.slice(start, start + m) }];

  const dp = new Int32Array((n + 1) * (m + 1));
  const w = m + 1;
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * w + j] = a[start + i] === b[start + j] ? dp[(i + 1) * w + (j + 1)] + 1 : Math.max(dp[(i + 1) * w + j], dp[i * w + (j + 1)]);
    }
  }
  const hunks: LineHunk[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[start + i] === b[start + j]) {
      i++;
      j++;
      continue;
    }
    const hFrom = start + i;
    const bFrom = start + j;
    while (i < n || j < m) {
      if (i < n && j < m && a[start + i] === b[start + j]) break;
      if (i < n && (j === m || dp[(i + 1) * w + j] >= dp[i * w + (j + 1)])) i++;
      else j++;
    }
    hunks.push({ from: hFrom, to: start + i, lines: b.slice(bFrom, start + j) });
  }
  return hunks;
}

/** The edits that turn `a` into `b`: lines both have (their longest common
 *  run) kept, and in each run of changed lines only what differs. */
export function textEdits(a: string, b: string, diffFn: LineDiffFn = fallbackDiff): { from: number; to: number; insert: string }[] {
  if (a === b) return [];
  const starts: number[] = [];
  const x = splitLines(a, starts);
  const y = splitLines(b);
  const edits: { from: number; to: number; insert: string }[] = [];
  for (const h of diffFn(x, y)) {
    const base = starts[h.from];
    const change = minimalChange(a.slice(base, starts[h.to]), h.lines.join(""));
    if (change) edits.push({ from: base + change.from, to: base + change.to, insert: change.insert });
  }
  return edits;
}

/** The formatter's `message` as why code starting at line `first` of the
 *  document couldn't be formatted: "line 123: …", at the line the formatter
 *  names (Ruff's `Failed to parse cell.py:2:26: …`), else `first`. */
export function failureAt(message: string, first: number): string {
  const m = parseLocation(message);
  const lead = m?.[0] ?? /^error:?\s+/i.exec(message)?.[0] ?? "";
  return `line ${first + (m?.[1] ? Number(m[1]) - 1 : 0)}: ${message.slice(lead.length)}`;
}

/** Resolve error locations only after the pending edits have settled. */
async function attempt(format: Formatter, language: string, code: string, cell: boolean): Promise<{ out: string | null; failed: string | null }> {
  try {
    return { out: await format(language, code, cell), failed: null };
  } catch (e) {
    return { out: null, failed: detailOf(e) };
  }
}

const apply = (view: EditorView, changes: ChangeSpec) => view.dispatch({ changes, userEvent: FORMATTED, annotations: isolateHistory.of("full") });

/** Resolve a single fenced code block starting at `start` without forcing a full-document parse. */
function blockAtStart(state: EditorState, start: number): CodeBlock | null {
  if (start < 0 || start >= state.doc.length) return null;
  if (syntaxTree(state).length <= start) ensureSyntaxTree(state, start + 1, 50);
  const node = fenceAt(state, start + 1) ?? fenceAt(state, start);
  return node?.from === start ? blockFromFence(state.doc, node) : null;
}

// A timed editor parse may end before the last fences. For explicit whole-note
// formatting, finish a blocks-only parse instead of using a partial highlighting tree.
function lintBlocks(state: EditorState, text?: string) {
  const tree = syntaxTree(state);
  const complete = tree.length === state.doc.length && syntaxTreeAvailable(state);
  return codeBlocks(state, complete ? tree : markdownBlocks.parse(text ?? state.doc.toString()));
}

function wholeNoteJobs(state: EditorState, text?: string) {
  return lintBlocks(state, text).filter((b) => b.language && fenceLines(state.doc, b));
}

function formatJobs(jobs: readonly CodeBlock[], format: Formatter) {
  return Promise.all(jobs.map((b) => attempt(format, b.language, b.code, true)));
}

type VaultFormat = { batch: ReturnType<typeof vaultBatches>; config?: string };

/** A vault snapshot needs neither a mounted editor nor line diffs for cursor tracking. */
export async function formatNoteText(text: string, title: string | undefined, backend: Backend, path: string, vault?: VaultFormat) {
  const tidy = lintNote(text, title);
  if (!tidy.includes("```") && !tidy.includes("~~~")) return { text: tidy, failed: false };
  const unix = tidy.includes("\r\n") ? tidy.replace(/\r\n/g, "\n") : tidy;
  const state = EditorState.create({ doc: unix });
  const jobs = wholeNoteJobs(state, unix);
  if (!jobs.length) return { text: tidy, failed: false };
  const results = await formatJobs(jobs, formatterFor(backend, () => path, true, vault));
  const changes = [];
  const cells = [];
  let offset = 0;
  let failed = false;
  for (const [i, { out, failed: error }] of results.entries()) {
    if (error) failed = true;
    const block = jobs[i];
    if (out === null || out === block.code) continue;
    const from = state.doc.lineAt(block.from).to + 1;
    changes.push({ from, to: from + block.code.length, insert: out });
    cells.push({ at: block.from + offset, language: block.language, code: block.code, out });
    offset += out.length - block.code.length;
  }
  if (!changes.length) return { text: tidy, failed };
  const next = applyChanges(unix, changes);
  const crlf = unix !== tidy && !/(?:^|[^\r])\n/.test(tidy);
  return { text: crlf ? next.replace(/\n/g, "\r\n") : next, failed, cells };
}

/** Format the code blocks starting at `starts` (every one if not given) in
 *  `view`: those standing on their own lines, not in a list or quote.
 *  Resolves with why the first that couldn't be formatted wasn't, or null. */
export async function formatBlocks(view: EditorView, format: Formatter, starts?: readonly number[]): Promise<string | null> {
  const jobs = starts
    ? [...new Set(starts)]
      .map((s) => blockAtStart(view.state, s))
      .filter((b): b is CodeBlock => !!b && !!b.language && !!fenceLines(view.state.doc, b))
    : wholeNoteJobs(view.state);
  if (!jobs.length) return null;
  const doc = view.state.doc;
  const kept = keepPlaces(view, jobs.map((b) => b.from));
  let done: { out: string | null; failed: string | null }[];
  let places: readonly number[];
  let diffFn: LineDiffFn = fallbackDiff;
  try {
    const mergeMod = import("../state/diffWasm").then((m) => m.diffHunksWasm, () => fallbackDiff);
    // Asked for together: the backend takes them in one go per language.
    [done, diffFn] = await Promise.all([
      formatJobs(jobs, format),
      mergeMod,
    ]);
    places = kept.places();
  } finally {
    kept.done();
  }
  const unchanged = view.state.doc === doc;
  const blocks = unchanged || starts ? null : new Map(lintBlocks(view.state).map((b) => [b.from, b]));
  const current = (i: number) => {
    if (unchanged) return jobs[i];
    return blocks ? blocks.get(places[i]) : blockAtStart(view.state, places[i]);
  };
  let failure: { message: string; at: number } | undefined;
  const changes: ChangeSpec[] = [];
  const formatted: { id: number; code: string; out: string }[] = [];
  for (const [i, { code, language }] of jobs.entries()) {
    const { out, failed } = done[i];
    if (!failed && (out === null || out === code)) continue;
    const block = current(i);
    if (block?.language !== language || block.code !== code) continue;
    const lines = fenceLines(view.state.doc, block);
    if (!lines) continue;

    const at = lines.open.to + 1;
    if (failed) failure ??= { message: failed, at };
    if (out === null || view.state.readOnly) continue;
    for (const e of textEdits(code, out, diffFn)) {
      changes.push({ from: at + e.from, to: at + e.to, insert: e.insert });
    }
    const id = cellIdAt(view.state, block.from);
    if (id !== undefined) formatted.push({ id, code, out });
  }
  if (changes.length) {
    const hooks = view.state.facet(cellHooks);
    // A cell formatted as it runs (or as the caret leaves it) leaves the page be.
    holdScroll(view);
    const edits = view.state.changes(changes);
    if (failure) failure.at = edits.mapPos(failure.at);
    apply(view, edits);
    // The cells keep their runs: the code means what it did.
    for (const f of formatted) hooks?.reformatted?.(f.id, f.code, f.out);
  }
  return failure ? failureAt(failure.message, view.state.doc.lineAt(failure.at).number) : null;
}

/** Format the whole of a source file in `view`, as its extension says.
 *  Resolves with why it couldn't, or null. */
export async function formatSource(view: EditorView, format: Formatter, path: string): Promise<string | null> {
  const doc = view.state.doc;
  const code = doc.toString();
  const mergeMod = import("../state/diffWasm").then((m) => m.diffHunksWasm, () => fallbackDiff);
  const [{ out, failed }, diffFn] = await Promise.all([attempt(format, extensionOf(path).slice(1), code, false), mergeMod]);
  if (view.state.doc !== doc && view.state.doc.toString() !== code) return null;
  if (failed) return failureAt(failed, 1);
  if (out !== null && out !== code && !view.state.readOnly) apply(view, textEdits(code, out, diffFn));
  return null;
}

/** Format the code in `view`: a note's code blocks, or the whole of the
 *  source file at `path`. Resolves with why it couldn't, or null. */
export const formatView = (view: EditorView, format: Formatter, path: string) => (isNote(path) ? formatBlocks(view, format) : formatSource(view, format, path));

/** The fenced code block or notebook cell the main caret is in, or null outside one.
 *  Uses O(log n) `syntaxTree.resolveInner` so typing in prose never walks the whole note. */
function cellAt(state: EditorState): { from: number; to: number } | null {
  if (!state.facet(codeFormatter)) return null;
  const pos = state.selection.main.head;
  const cells = drawnNotebookCells(state);
  if (cells?.length) {
    const cell = findSpanAt(cells, pos);
    return cell ? { from: cell.from, to: cell.to } : null;
  }
  const fence = fenceAt(state, pos, -1) ?? fenceAt(state, pos, 1);
  return fence && fenceLines(state.doc, blockFromFence(state.doc, fence)) ? { from: fence.from, to: fence.to } : null;
}

/** The notebook prose span the main caret is in, or null outside one (in a
 *  cell, on hidden frontmatter, or in a plain note). */
function proseAt(state: EditorState): { from: number; to: number } | null {
  const nb = drawnNotebookProse(state);
  if (!nb?.prose.length) return null;
  const span = findSpanAt(nb.prose, state.selection.main.head);
  return span ? { from: span.from, to: span.to } : null;
}

/** Whether `u` has the user's own edits inside (from, to): not a
 *  format's, nor the app's (a reload). */
function editedIn(u: ViewUpdate, from: number, to: number): boolean {
  let touched = false;
  for (const tr of u.transactions) {
    if (isUsersEdit(tr)) tr.changes.iterChangedRanges((a, b) => (touched ||= a < to && b > from));
    [from, to] = [tr.changes.mapPos(from, 1), tr.changes.mapPos(to, -1)];
  }
  return touched;
}

/** Whether `u` has the user's own edits touching prose span [from, to]. */
function editedInProse(u: ViewUpdate, from: number, to: number): boolean {
  let touched = false;
  for (const tr of u.transactions) {
    if (isUsersEdit(tr) && !isCellEdit(tr)) {
      tr.changes.iterChangedRanges((a, b) => (touched ||= a <= to && b >= from));
    }
    [from, to] = [tr.changes.mapPos(from, -1), tr.changes.mapPos(to, 1)];
  }
  return touched;
}

/** Whether `u` produced user edits landing in `span` of `u.state` (e.g.
 *  typing redirected off hidden frontmatter into the first prose span). */
function editedIntoProse(u: ViewUpdate, span: { from: number; to: number }): boolean {
  let touched = false;
  for (let i = u.transactions.length - 1; i >= 0; i--) {
    const tr = u.transactions[i];
    if (isUsersEdit(tr) && !isCellEdit(tr)) {
      tr.changes.iterChangedRanges((_a, _b, fromB, toB) => (touched ||= fromB <= span.to && toB >= span.from));
    }
    if (touched) break;
  }
  return touched;
}

function tidyPendingProse(view: EditorView, pending: readonly { from: number; to: number }[]) {
  if (!view.dom.isConnected || view.state.readOnly) return;
  // Process from the end of the document backwards so earlier spans keep their offsets.
  const ordered = [...pending].sort((a, b) => b.from - a.from);
  const seen = new Set<number>();
  for (const target of ordered) {
    const nb = drawnNotebookProse(view.state);
    if (!nb) return;
    const span = nb.prose.find((s) => s.from <= target.to && target.from <= s.to);
    if (!span || seen.has(span.from)) continue;
    seen.add(span.from);
    const head = view.state.selection.main.head;
    if (span.from <= head && head <= span.to) continue;
    const change = proseTidyChange(view.state.doc, span.from, span.to, nb.front);
    if (!change) continue;
    const prev = view.state.doc.sliceString(change.from, change.to);
    const edits = textEdits(prev, change.insert).map((e) => ({
      from: change.from + e.from,
      to: change.from + e.to,
      insert: e.insert,
    }));
    if (!edits.length) continue;
    holdScroll(view);
    view.dispatch({
      changes: edits,
      userEvent: FORMATTED,
      annotations: [tidied.of(true), isolateHistory.of("full")],
    });
  }
}

/** A notebook's cell (or prose span outside its cells) is formatted as the
 *  caret leaves it, if it was edited meanwhile: going through cells or prose
 *  without editing leaves them as they are. */
export const formatOnLeave = ViewPlugin.fromClass(
  class {
    #in: { from: number; to: number } | null;
    #edited = false;
    #prose: { from: number; to: number } | null;
    #proseEdited = false;
    #pendingProse: { from: number; to: number }[] = [];
    #proseScheduled = false;
    constructor(view: EditorView) {
      this.#in = cellAt(view.state);
      this.#prose = proseAt(view.state);
    }
    update(u: ViewUpdate) {
      if (!u.selectionSet && !u.docChanged) return;
      if (u.docChanged && this.#pendingProse.length) {
        this.#pendingProse = this.#pendingProse.map((s) => ({
          from: u.changes.mapPos(s.from, -1),
          to: u.changes.mapPos(s.to, 1),
        }));
      }
      const head = u.state.selection.main.head;

      if (this.#in && u.docChanged && editedIn(u, this.#in.from, this.#in.to)) this.#edited = true;
      // Its start moves past text put before it; its end doesn't take what's put just after it (⇧↵'s new cell).
      const was = this.#in && { from: u.changes.mapPos(this.#in.from, 1), to: u.changes.mapPos(this.#in.to, -1) };
      if (was && was.from <= head && head <= was.to) {
        this.#in = was;
      } else {
        const edited = this.#edited;
        this.#in = cellAt(u.state);
        this.#edited = false;
        const format = u.state.facet(codeFormatter);
        if (was && edited && format && !u.state.readOnly) {
          // Not within the update: it dispatches.
          queueMicrotask(() => void formatBlocks(u.view, format, [was.from]));
        }
      }

      if (this.#prose && u.docChanged && editedInProse(u, this.#prose.from, this.#prose.to)) this.#proseEdited = true;
      const wasProse = this.#prose && { from: u.changes.mapPos(this.#prose.from, -1), to: u.changes.mapPos(this.#prose.to, 1) };
      const nextProse = proseAt(u.state);
      if (wasProse && nextProse && wasProse.from <= head && head <= wasProse.to && nextProse.from <= wasProse.to && wasProse.from <= nextProse.to) {
        this.#prose = nextProse;
      } else {
        const proseEdited = this.#proseEdited;
        this.#prose = nextProse;
        this.#proseEdited = !wasProse && !!nextProse && u.docChanged && editedIntoProse(u, nextProse);
        if (wasProse && proseEdited && !u.state.readOnly) {
          this.#pendingProse.push(wasProse);
          if (!this.#proseScheduled) {
            this.#proseScheduled = true;
            queueMicrotask(() => {
              this.#proseScheduled = false;
              const pending = this.#pendingProse.splice(0);
              tidyPendingProse(u.view, pending);
            });
          }
        }
      }
    }
  },
);

/** Run a notebook's cells reactively, then format them, so the run's
 *  cells exist to keep their runs. */
export function runAndFormat(view: EditorView, targets: number[]) {
  const kept = keepPlaces(view, targets);
  void runReactive(view, targets).then(
    () => {
      const at = kept.places();
      kept.done();
      const format = view.state.facet(codeFormatter);
      if (format) void formatBlocks(view, format, at);
    },
    () => kept.done(),
  );
}
