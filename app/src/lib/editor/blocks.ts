// Parsing for GFM tables. Pure functions; the widget is in tables.ts.

import { tryTableRowsWasm } from "../wasm/textWasm";

export type Align = "left" | "center" | "right" | null;

export interface Table {
  header: string[];
  align: Align[];
  rows: string[][];
}

/** Where a table row line's cells sit: each cell's text (trimmed) is
 *  `from`–`to`, within `start`–`end` between its pipes. */
interface CellSpan {
  start: number;
  end: number;
  from: number;
  to: number;
}

/** Where the run of exactly `run` backticks closing one ends, from `from` on. */
function closingRun(line: string, from: number, run: number): number | null {
  for (let i = from; i < line.length; i++) {
    if (line[i] !== "`") continue;
    let n = 1;
    while (line[i + n] === "`") n++;
    if (n === run) return i + n;
    i += n - 1;
  }
  return null;
}

/** The pipes of `line`: those between cells, and the `\|` that show as `|`
 *  (by their backslash). Pipes in code or a wikilink belong to it, but only
 *  once it closes: a backtick or `[[` on its own is just text (as while one
 *  is being typed). */
function pipesIn(line: string) {
  const between: number[] = [];
  const escaped: number[] = [];
  /** `\|` escapes in code too, as GFM has it. */
  const escapedIn = (from: number, to: number) => {
    for (let at = line.indexOf("\\|", from); at >= 0 && at < to; at = line.indexOf("\\|", at + 2)) escaped.push(at);
  };
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "\\" && line[i + 1] === "|") escaped.push(i++);
    else if (c === "`") {
      let run = 1;
      while (line[i + run] === "`") run++;
      const end = closingRun(line, i + run, run) ?? i + run;
      escapedIn(i, end);
      i = end - 1;
    } else if (line.startsWith("[[", i)) {
      // In a wikilink the backslash belongs to the link syntax.
      const close = line.indexOf("]]", i + 2);
      i = close < 0 ? i + 1 : close + 1;
    } else if (c === "|") between.push(i);
  }
  return { between, escaped };
}

function spansBetween(line: string, pipes: number[]): CellSpan[] {
  // The outer pipes are optional.
  let open = 0;
  let close = line.length;
  if (pipes.length && !line.slice(0, pipes[0]).trim()) open = pipes.shift()! + 1;
  if (pipes.length && !line.slice(pipes[pipes.length - 1] + 1).trim()) close = pipes.pop()!;
  const starts = [open, ...pipes.map((p) => p + 1)];
  const ends = [...pipes, close];
  return starts.map((start, i) => {
    const end = ends[i];
    const text = line.slice(start, end);
    const from = start + (text.length - text.trimStart().length);
    return { start, end, from, to: Math.max(from, end - (text.length - text.trimEnd().length)) };
  });
}

/** The cells of a table row line: split on `|`, except `\|` and pipes inside
 *  `code` or `[[wikilinks]]`; the outer pipes are optional. */
export const cellSpans = (line: string): CellSpan[] => spansBetween(line, pipesIn(line).between);

/** The text of each cell of a table row. */
export function splitRow(line: string): string[] {
  const { between, escaped } = pipesIn(line);
  let e = 0;
  return spansBetween(line, between).map(({ from, to }) => {
    let cell = "";
    let at = from;
    for (; e < escaped.length && escaped[e] < to; e++) {
      cell += line.slice(at, escaped[e]);
      at = escaped[e] + 1;
    }
    return cell + line.slice(at, to);
  });
}

/** Where each place in the text a cell shows (as `splitRow` gives it) is in
 *  the cell's Markdown `source` (trimmed, as `cellSpans` finds it): an
 *  escaped pipe shows as `|`. One more entry than the text has characters. */
export function cellTextOffsets(source: string): number[] {
  const { escaped } = pipesIn(source);
  const out: number[] = [];
  let e = 0;
  for (let i = 0; i < source.length; i++) {
    out.push(i);
    if (i === escaped[e]) {
      e++;
      i++;
    }
  }
  out.push(source.length);
  return out;
}

/** Whether `line` is a GFM table's delimiter row (`| --- | :-: |`). */
export const isDelimiterRow = (line: string) => /^ {0,3}\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(line);

const cachedWidths = new WeakMap<readonly string[][], { header: readonly string[]; widths: number[] | null }>();

/** Precomputed column widths from `parseTable` when `table_wasm` ran on a 500+ row table. */
export function precomputedColumnWidths(header: readonly string[], rows: readonly string[][]): number[] | null | undefined {
  const hit = cachedWidths.get(rows);
  return hit && hit.header === header ? hit.widths : undefined;
}

/** Each column's alignment from a table's delimiter row; null (drawn centred) where it names none. */
export const columnAligns = (delim: string): Align[] =>
  splitRow(delim).map((d) => {
    const left = d.startsWith(":");
    const right = d.endsWith(":");
    return left && right ? "center" : right ? "right" : left ? "left" : null;
  });

/** A GFM table's source (header, delimiter row, body). */
export function parseTable(source: string, useWasm = source.length >= 1024): Table {
  const [head = "", delim = "", ...body] = source.split("\n");
  const header = splitRow(head);
  const align = columnAligns(delim);
  while (align.length < header.length) align.push(null);
  align.length = header.length;
  const wasmResult = useWasm ? tryTableRowsWasm(body.join("\n"), header.length, header) : null;
  let rows: string[][];
  if (wasmResult) {
    rows = wasmResult.rows;
    if (rows.length >= 500) cachedWidths.set(rows, { header, widths: wasmResult.widths });
  } else {
    rows = body
      .filter((l) => l.trim())
      .map((l) => {
        const cells = splitRow(l).slice(0, header.length);
        while (cells.length < header.length) cells.push("");
        return cells;
      });
  }
  return { header, align, rows };
}

/** A table row line with cell `index` holding `text`: on one line, pipes
 *  escaped, the cell's padding kept. A short row gets the cells it lacks. */
export function setCell(line: string, index: number, text: string): string {
  const value = text.replace(/\s*\n\s*/g, " ").trim().replace(/(?<!\\)\|/g, "\\|");
  const spans = cellSpans(line);
  const span = spans[index];
  if (span) {
    if (span.from < span.to) return line.slice(0, span.from) + value + line.slice(span.to);
    return value ? `${line.slice(0, span.start)} ${value} ${line.slice(span.end)}` : line;
  }
  if (!value) return line;
  let row = line.trimEnd();
  if (!row.endsWith("|") || row.endsWith("\\|")) row += " |";
  return `${row}${"  |".repeat(index - spans.length)} ${value} |`;
}

/** A new, empty table row of `columns` cells. */
export const emptyRow = (columns: number) => `|${"  |".repeat(columns)}`;

const ALIGN_TOKEN: Record<Exclude<Align, null>, string> = {
  left: ":---",
  center: ":---:",
  right: "---:",
};

/** Update a delimiter row so every column in `cols` has `align`. */
export function setAlign(line: string, cols: readonly number[], align: Exclude<Align, null>): string {
  const token = ALIGN_TOKEN[align];
  let out = line;
  for (const col of cols) out = setCell(out, col, token);
  return out;
}

/** Insert a column at `col` (0..columns) in a table row line, holding `fill`. */
export function insertColumnInLine(line: string, col: number, fill: string): string {
  const spans = cellSpans(line);
  const cells = spans.map((s) => line.slice(s.from, s.to));
  const at = Math.max(0, Math.min(col, cells.length));
  cells.splice(at, 0, fill);
  return `| ${cells.join(" | ")} |`;
}

/** Remove column `col` from a table row line (no-op if only one column remains). */
export function deleteColumnInLine(line: string, col: number): string {
  const spans = cellSpans(line);
  if (spans.length <= 1 || col < 0 || col >= spans.length) return line;
  const cells = spans.map((s) => line.slice(s.from, s.to));
  cells.splice(col, 1);
  return `| ${cells.join(" | ")} |`;
}
