// Formats code as its language's own formatter does (the shell's format.rs:
// Ruff, Runic, Air, rustfmt, clang-format, deno fmt): every code block of a note, or a
// whole source file, with ⌘S or Format file, and only then. The edits are only what changed, line by line, so the caret and
// selection keep their places, and each format is its own undo step. A cell
// that changed meanwhile, or doesn't parse, is left as it is.
import { isolateHistory } from "@codemirror/commands";
import { syntaxTree, syntaxTreeAvailable } from "@codemirror/language";
import type { ChangeSpec, EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { type Backend, BackendError, detailOf, type Formatted } from "../ipc";
import { BoundedMap } from "../boundedMap";
import { extensionOf, isNote, parentOf } from "../paths";
import { canonicalLanguage } from "../notebook/notebook";
import { minimalChange } from "../textChange";
import { cellIdAt, holdScroll, keepPlaces } from "./cells";
import { cellHooks } from "./cellsShown";
import { type CodeBlock, codeBlocks, fenceLines } from "./codeBlocks";
import { FORMATTED } from "./editOrigins";
import { markdownBlocks } from "./syntax";

/** Formats `code` in `language`; null when there's no formatter for it.
 *  Rejects with why when the formatter fails (often, the code doesn't parse). */
type Formatter = (language: string, code: string, cell: boolean) => Promise<string | null>;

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

function batched(backend: Backend, wait: boolean) {
  const asks: Ask[] = [];
  const send = () => {
    const batch = asks.splice(0);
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
  return message === "ERROR Failed to format stdin: Failed to parse due to syntax errors."
    || message.startsWith("the formatter lost or changed part of the code");
}

/** `backend`'s formatting for the file at `path()`. Unless `wait`, a
 *  formatter not installed yet isn't waited for: the format fails. */
export function formatterFor(backend: Backend, path: () => string, wait = true): Formatter {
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
  const cellFormat = batched(backend, wait);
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
    const config = await configOf(file);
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

/** Whether Rust cell `code` failed to parse on a line with an exercise's
 *  blank (`Cons(head, __ tail)`, `impl ...`) or just under what asks for it
 *  (`// Implement next`), or has a line of `...`, so was never code to run: left
 *  to be filled in, not a mistake. */
function atBlank(language: string, code: string, message: string): boolean {
  const line = canonicalLanguage(language) === "rust" && parseLocation(message)?.[1];
  if (!line) return false;
  const lines = code.split("\n");
  const at = Number(line) - 1;
  const bare = (text = "") => text.replace(/\/\/.*/, "");
  return /\b__\b|(?:^|\s)\.\.\.\s*$/.test(bare(lines[at]))
    || lines.some((text) => /^\s*\.\.\.\s*$/.test(bare(text)))
    || lines.slice(Math.max(0, at - 2), at).some((text) => /^\s*(?:\/\/|\/\*)\s*(?:implement|fill in|complete)\b/i.test(text));
}

/** Resolve error locations only after the pending edits have settled. */
async function attempt(format: Formatter, language: string, code: string, cell: boolean): Promise<{ out: string | null; failed: string | null }> {
  try {
    return { out: await format(language, code, cell), failed: null };
  } catch (e) {
    const message = detailOf(e);
    return { out: null, failed: cell && atBlank(language, code, message) ? null : message };
  }
}

const apply = (view: EditorView, changes: ChangeSpec) => view.dispatch({ changes, userEvent: FORMATTED, annotations: isolateHistory.of("full") });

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

/** Format the code blocks in `view`: those standing on their own lines, not in a list or quote.
 *  Resolves with why the first that couldn't be formatted wasn't, or null. */
export async function formatBlocks(view: EditorView, format: Formatter): Promise<string | null> {
  const jobs = wholeNoteJobs(view.state);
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
  const blocks = unchanged ? null : new Map(lintBlocks(view.state).map((b) => [b.from, b]));
  const current = (i: number) => (blocks ? blocks.get(places[i]) : jobs[i]);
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
