// The tools Orchid gives the copilot's agent over MCP: run a code block in
// its note's own kernel, and read what a block last printed. A run shows
// under its block as if the user had pressed ▶. The editor does the running,
// so the note is opened first if need be.
import type { EditorView } from "@codemirror/view";
import { blockAt, cellAt, cellIdsByStart, runAllCells, runBlockAt } from "../editor/cells";
import { cellHooks } from "../editor/cellsShown";
import { type Cell, cellOutputText, FINAL, type Notebook } from "../state/notebooks.svelte";
import { BLOCK_OUTPUT_MAX, tailOf } from "./history";
import { MODEL_IMAGES, refused, toolPath, type ToolReply, type ToolReplyImage } from "./toolReply";

interface BlockToolDeps {
  /** The vault path of `path` (absolute, or relative to the vault); throws outside it. */
  vaultPath(path: string): string;
  /** The editor showing `path`, opening it if need be; null if it can't. */
  editor(path: string): Promise<EditorView | null>;
  /** Restart the kernel(s) of `path`. */
  restartKernel?(path: string): Promise<void>;
}

/** How long a run is waited for: longer and the agent is told it's still going. */
const RUN_WAIT_MS = 120_000;
/** Max inline images returned per block reply, to keep MCP payloads bounded. */
const MAX_IMAGES = 4;

/** A run that ended, or was set aside waiting for typed input. */
const ended = (cell: Cell) => FINAL.has(cell.status) || cell.status === "asking";

function cellImages(cell: Cell): ToolReplyImage[] {
  const images: ToolReplyImage[] = [];
  for (const o of cell.outputs) {
    if (o.type === "image" && MODEL_IMAGES.has(o.mime) && o.data) {
      images.push({ data: o.data, mimeType: o.mime });
      if (images.length >= MAX_IMAGES) break;
    }
  }
  return images;
}

function describe(cell: Cell): ToolReply {
  const shown = tailOf(cellOutputText(cell), BLOCK_OUTPUT_MAX);
  const images = cellImages(cell);
  const otherPictures = !images.length && cell.outputs.some((o) => o.type === "image" || o.type === "media");
  const note = images.length
    ? `\n\n(${images.length === 1 ? "Rendered image attached." : `${images.length} rendered images attached.`})`
    : otherPictures
      ? "\n\n(It also drew a picture.)"
      : "";
  return {
    text: `Status: ${cell.status}\n\n${shown || "(no text output)"}${note}`,
    isError: false,
    ...(images.length ? { images } : {}),
  };
}

/** Shares below this say too little: the block is only named, to read by itself. */
const MIN_SHARE = 200;

/** How much of each output (of `lengths`) is given when all may take `max`:
 *  short ones whole, what they leave shared by the long ones, and 0 for those
 *  whose share would say too little. */
export function shares(lengths: readonly number[], max: number): number[] {
  const out = lengths.map(() => 0);
  const order = lengths.map((_, i) => i).sort((a, b) => lengths[a] - lengths[b]);
  let left = max;
  order.forEach((i, done) => {
    const share = Math.floor(left / (order.length - done));
    if (lengths[i] > share && share < MIN_SHARE) return;
    out[i] = Math.min(lengths[i], share);
    left -= out[i];
  });
  return out;
}

const FAILED: ReadonlySet<string> = new Set(["error", "died", "failed"]);
/** The most text of a whole notebook's run (about 3k tokens). */
const RUN_ALL_MAX = 12_000;
/** The most of one failure's text there, when there are too many to share it. */
const FAILURE_MAX = 2_000;
const MESSAGE_MAX = 120;
/** `error[E0308]: mismatched types`, `NameError: name 'x' is not defined`. */
const MESSAGE_RE = /^\s*(?:error(?:\[\w+\])?|[\w.]*(?:Error|Exception)):.*/im;

/** The one line of a failure's `text` that says what went wrong. */
export function errorLine(text: string): string {
  const line = (MESSAGE_RE.exec(text)?.[0] ?? text.trimEnd().split("\n").at(-1) ?? "").trim();
  return line.length > MESSAGE_MAX ? `${line.slice(0, MESSAGE_MAX - 1)}…` : line;
}

/** How much of each failure is given: a fair share if all can have a useful
 *  one, else the first ones up to half of `max`, and 0 (its message) after. */
function failureShares(lengths: readonly number[], max: number): number[] {
  const fair = shares(lengths, max);
  if (fair.every((share, i) => share || !lengths[i])) return fair;
  let left = max / 2;
  return lengths.map((length) => {
    const share = Math.min(length, FAILURE_MAX);
    left -= share;
    return left < 0 ? 0 : share;
  });
}

/** What a whole run printed: each failure at least by its message, short
 *  outputs whole, and blocks that printed nothing only counted. `lineOf` is a
 *  block's line in the file, or null if it isn't known. */
export function describeAll(cells: readonly Cell[], lineOf: (cell: Cell) => number | null): string {
  const ran = cells.map((cell, i) => ({ cell, at: lineOf(cell) ?? i + 1, text: cellOutputText(cell), failed: FAILED.has(cell.status) }));
  const noun = cells.some((cell) => lineOf(cell) === null) ? "Block" : "Line";
  if (noun === "Line") ran.sort((a, b) => a.at - b.at);
  const failed = ran.filter((r) => r.failed);
  const printed = ran.filter((r) => !r.failed && r.text);
  const messages = new Map(failed.map((r) => [r, errorLine(r.text)]));
  let left = Math.max(0, RUN_ALL_MAX - [...messages.values()].reduce((sum, m) => sum + m.length, 0));
  const given = new Map<(typeof ran)[number], number>();
  failureShares(failed.map((r) => r.text.length), left).forEach((share, i) => given.set(failed[i], share));
  for (const share of given.values()) left -= share;
  shares(printed.map((r) => r.text.length), Math.max(0, left)).forEach((share, i) => given.set(printed[i], share));

  const parts: string[] = [];
  const unread: number[] = [];
  const wordless = new Map<string, number>();
  for (const r of ran) {
    const { cell, at, text } = r;
    const share = given.get(r) ?? 0;
    const label = `${noun} ${at}${cell.status === "ok" ? "" : ` (${cell.status})`}:`;
    if (share) {
      const shown = tailOf(text, share);
      // An error cut short at its start still says what it was.
      const message = messages.get(r);
      const lead = message && !shown.includes(message) ? `${message}\n` : "";
      parts.push(`${label}${lead || shown.includes("\n") ? "\n" : " "}${lead}${shown}`);
    } else if (r.failed) parts.push(`${label} ${messages.get(r) || "(no text output)"}`);
    else if (text) unread.push(at);
    else wordless.set(cell.status, (wordless.get(cell.status) ?? 0) + 1);
  }
  const silent = [...wordless].map(([status, n]) => `, ${n} ${status} with no output`).join("");
  const head = `Ran ${cells.length} ${cells.length === 1 ? "block" : "blocks"}, ${failed.length} failed${silent}.`;
  const short = failed.some((r) => r.text && !given.get(r)) ? "\n(Failures given as one line have more: read it with block_output.)" : "";
  const more = unread.length ? `\n(Output too long to include, read it with block_output: ${noun.toLowerCase()} ${unread.join(", ")}.)` : "";
  return [head, ...parts].join("\n") + short + more;
}

/** Wait for all running/queued cells in `book` to finish (up to `wait` ms). */
function finishedAll(book: Notebook, wait: number): Promise<Cell[]> {
  return new Promise((resolve) => {
    const active = () => Object.values(book.cells);
    const done = () => {
      const cells = active();
      return cells.length > 0 && cells.every(ended);
    };
    const end = () => {
      clearTimeout(timer);
      stop();
      resolve(active());
    };
    const check = () => {
      if (done()) end();
    };
    const timer = setTimeout(end, wait);
    const stop = book.listen(check);
    // Let the synchronous queue settle before checking if nothing ran.
    queueMicrotask(check);
  });
}

/** Wait for the run started after `before` of the block at `at` to end. */
function finished(book: Notebook, at: number, before: Cell | undefined, wait: number): Promise<Cell | null> {
  return new Promise((resolve) => {
    let id = before?.id;
    const latest = () => {
      // By the store's anchors: a run sets its own before an editor has taken it in.
      id ??= [...book.anchors].find(([cell, place]) => place === at && book.cells[cell])?.[0];
      const cell = id === undefined ? undefined : book.cells[id];
      return cell === before ? undefined : cell;
    };
    const end = (cell: Cell | null) => {
      clearTimeout(timer);
      stop();
      resolve(cell);
    };
    const check = () => {
      const cell = latest();
      if (cell && ended(cell)) end(cell);
    };
    const timer = setTimeout(() => end(latest() ?? null), wait);
    const stop = book.listen(check);
    check();
  });
}

/** Answer tool `tool` with `args` (a note's `path`, and for single-block tools any `line` of a block). */
export async function blockTool(deps: BlockToolDeps, tool: "run_block" | "block_output" | "run_all_blocks" | "restart_kernel", args: Record<string, unknown>, wait = RUN_WAIT_MS): Promise<ToolReply> {
  if (tool === "restart_kernel") {
    const path = toolPath(deps, args, "note");
    if (typeof path !== "string") return path;
    if (!deps.restartKernel) return refused("Kernel restart isn't available here");
    await deps.restartKernel(path);
    return { text: `Restarted the kernel for “${path}”.`, isError: false };
  }
  if (tool === "run_all_blocks") {
    const path = toolPath(deps, args, "note");
    if (typeof path !== "string") return path;
    const view = await deps.editor(path);
    if (!view) return refused(`Couldn't open “${path}”`);
    const hooks = view.state.facet(cellHooks);
    if (!hooks) return refused(`“${path}” can't run code`);
    if (!runAllCells(view)) return refused(`“${path}” has no runnable code blocks`);
    const book = hooks.notebook();
    const cells = await finishedAll(book, wait);
    const images = cells.flatMap(cellImages).slice(0, MAX_IMAGES);
    // The editor may show another file by now: then the lines aren't known.
    const lines = new Map<number, number>();
    if (view.state.facet(cellHooks)?.notebook() === book) {
      for (const [at, id] of cellIdsByStart(view.state)) lines.set(id, view.state.doc.lineAt(at).number);
    }
    const parts = [describeAll(cells, (cell) => lines.get(cell.id) ?? null)];
    const still = cells.filter((c) => !ended(c)).length;
    if (still) parts.push(`(${still} ${still === 1 ? "block is" : "blocks are"} still running after ${Math.round(wait / 1000)} s.)`);
    return { text: parts.join("\n\n"), isError: false, ...(images.length ? { images } : {}) };
  }
  if (typeof args.path !== "string" || typeof args.line !== "number") return refused("Give the note's path and a line number in the block");
  const path = toolPath(deps, args, "note");
  if (typeof path !== "string") return path;
  const view = await deps.editor(path);
  if (!view) return refused(`Couldn't open “${path}”`);
  const { doc } = view.state;
  if (args.line < 1 || args.line > doc.lines) return refused(`“${path}” has ${doc.lines} lines`);
  const pos = doc.line(args.line).from;
  const block = blockAt(view.state, pos);
  if (!block) return refused(`No code block at line ${args.line} of “${path}”`);
  const hooks = view.state.facet(cellHooks);
  if (!hooks) return refused(`“${path}” can't run code`);
  const before = cellAt(view.state, block.from);
  if (tool === "block_output") return before ? describe(before) : { text: "This block hasn't been run.", isError: false };
  if (!runBlockAt(view, pos)) return refused(`Orchid can't run ${block.language || "this"} blocks in this view`);
  const cell = await finished(hooks.notebook(), block.from, before, wait);
  if (!cell) return refused("The run didn't start");
  return ended(cell) ? describe(cell) : { text: `Still running after ${Math.round(wait / 1000)} s. Use block_output to see it later.`, isError: false };
}
