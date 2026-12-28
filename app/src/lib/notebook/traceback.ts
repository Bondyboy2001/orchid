// Where in a cell an error was raised, read from its traceback. IPython's
// frames in the cell read "Cell In[12], line 3" (Orchid words a Rust panic and
// an R error the same): In[12] is this cell's run count, so frames in another
// cell or module (other names or numbers) are not this cell's. Julia, rustc,
// evcxr, C and C++ (xeus-cpp) and Deno each have their own form.
import type { AnsiPart } from "../ipc";
import { CSI_RE } from "../state/streamText";

const FRAME = /Cell In\[(\d+)\], line (\d+)/g;

type Frame = { line: number; /** The "line N" part, in the text. */ from: number; to: number };

/** The frames of cell run `count` in plain `text`, in order. */
function framesIn(text: string, count: number | null): Frame[] {
  const out: Frame[] = [];
  if (count === null) return out;
  FRAME.lastIndex = 0;
  for (let m = FRAME.exec(text); m !== null; m = FRAME.exec(text)) {
    if (Number(m[1]) !== count) continue;
    const to = m.index + m[0].length;
    out.push({ line: Number(m[2]), from: to - `line ${m[2]}`.length, to });
  }
  return out;
}

/** The line rustc's own report puts the error on: its first arrow. The ones
 *  after it are its notes', and an arrow into another file isn't the cell's. */
function rustcLine(text: string): number | undefined {
  const at = /^\s*--> (.+):(\d+):\d+$/m.exec(text);
  return at?.[1] === "main.rs" ? Number(at[2]) : undefined;
}

/** The colour evcxr underlines the error itself in; what explains it has others. */
const EVCXR_ERROR = "\u001b[38;5;54m";

/** The line evcxr's drawing of a Rust error underlines. Its header always says
 *  1:1, so the line is the numbered one in the error's colour. */
function evcxrLine(traceback: readonly string[]): number | undefined {
  const rows = traceback.flatMap((t) => t.split("\n"));
  if (!rows.some((r) => /╭─\[ ?command_\d+:/.test(r.replace(CSI_RE, "")))) return undefined;
  for (const row of rows) {
    const n = row.includes(EVCXR_ERROR) && /^\s*(\d+) │/.exec(row.replace(CSI_RE, ""));
    if (n) return Number(n[1]);
  }
  return undefined;
}

/** The cell's line in a Deno stack: its outermost frame, as a function from an
 *  earlier cell is `<anonymous>` too. */
const denoLine = (text: string) => {
  const at = [...text.matchAll(/^\s+at (?:.*\()?<anonymous>:(\d+):\d+\)?$/gm)].at(-1);
  return at && Number(at[1]);
};

/** The cell's line in a Julia stack, whose frames read "In[12]:3", innermost
 *  first; a syntax error's place reads "In[12]:3:5". A name not defined that
 *  is a statement by itself has no stack: the first such statement is it. */
function juliaLine(text: string, count: number | null, code: string): number | undefined {
  for (const m of text.matchAll(/\bIn\[(\d+)\]:(\d+)/g)) if (Number(m[1]) === count) return Number(m[2]);
  const name = /^UndefVarError: `([^`\n]+)` not defined/.exec(text)?.[1];
  if (!name || text.includes("Stacktrace:")) return undefined;
  const at = code.split("\n").findIndex((l) => l.replace(/#.*/, "").replace(/^\s*[\w!]+\s*=(?!=)/, "").replace(/;\s*$/, "").trim() === name);
  return at < 0 ? undefined : at + 1;
}

/** Every line clang says has an error. Each run is an `input_line_N` of its
 *  own, the cell's the last of them. */
function clangLines(text: string): number[] {
  const all = [...text.matchAll(/^(?:Error: Compilation error! )?input_line_(\d+):(\d+):\d+: (?:fatal )?error:/gm)];
  const own = Math.max(...all.map((m) => Number(m[1])));
  return all.filter((m) => Number(m[1]) === own).map((m) => Number(m[2]));
}

/** Where R couldn't parse the cell. */
const rSyntaxLine = (text: string) => {
  const at = /^Error in parse\(text = \w+\): <text>:(\d+):\d+:/.exec(text);
  return at ? Number(at[1]) : undefined;
};

/** The failing lines per traceback and run count, parsed once: the editor asks
 *  again on every redraw. */
const parsed = new WeakMap<readonly string[], Map<number | null, readonly number[]>>();

function linesOf(traceback: readonly string[], count: number | null, code: string): readonly number[] {
  let byCount = parsed.get(traceback);
  if (!byCount) parsed.set(traceback, (byCount = new Map()));
  let lines = byCount.get(count);
  if (!lines) {
    const text = traceback.map((t) => t.replace(CSI_RE, "")).join("\n");
    const line =
      framesIn(text, count).at(-1)?.line ?? rustcLine(text) ?? evcxrLine(traceback) ?? juliaLine(text, count, code) ?? rSyntaxLine(text) ?? denoLine(text);
    byCount.set(count, (lines = line === undefined ? clangLines(text) : [line]));
  }
  return lines;
}

/** The lines (1-based) of the cell's own `code` its errors were raised from, in
 *  order: a compiled cell can have several. Lines the cell doesn't have are
 *  left out. */
export function failingLines(tracebacks: readonly (readonly string[])[], count: number | null, code: string): number[] {
  const last = code.split("\n").length;
  const found = new Set(tracebacks.flatMap((t) => linesOf(t, count, code)).filter((line) => line >= 1 && line <= last));
  return [...found].sort((a, b) => a - b);
}

type MarkedPart = AnsiPart & { line?: number };

/** `parts` with each "line N" of a frame in cell run `count` split out as its
 *  own part, carrying N (when N is a line of the cell's `lines`). */
export function markFrames(parts: readonly AnsiPart[], count: number | null, lines: number): MarkedPart[] {
  const frames = framesIn(parts.map((p) => p.text).join(""), count).filter((f) => f.line >= 1 && f.line <= lines);
  if (!frames.length) return [...parts];
  const out: MarkedPart[] = [];
  let at = 0;
  let next = 0;
  for (const p of parts) {
    const end = at + p.text.length;
    let from = at;
    for (let f = frames[next]; f && f.from < end; f = frames[next]) {
      if (f.from > from) out.push({ text: p.text.slice(from - at, f.from - at), cls: p.cls });
      const stop = Math.min(f.to, end);
      out.push({ text: p.text.slice(Math.max(f.from, from) - at, stop - at), cls: p.cls, line: f.line });
      from = stop;
      if (f.to > end) break; // the frame goes on into the next part
      next++;
    }
    if (from < end) out.push({ text: p.text.slice(from - at), cls: p.cls });
    at = end;
  }
  return out;
}
