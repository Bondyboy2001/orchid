// The mock backend's CSV and TSV, as `orchid-tables` does them: each cell knows
// where it sits in the text, and an edit splices only the cells it touches.

import { byName, compareNames, extensionOf } from "../paths";

interface Cell {
  value: string;
  /** Where the cell is in the text, quotes included. */
  from: number;
  to: number;
}

interface Row {
  cells: Cell[];
  /** The row's text, without its line break. */
  from: number;
  to: number;
}

interface Table {
  rows: Row[];
  delimiter: string;
  eol: string;
}

/** Tab for .tsv; for .csv, whichever of `,` `;` `\t` its first line uses most. */
export function delimiterFor(path: string, text: string): string {
  if (extensionOf(path).toLowerCase() === ".tsv") return "\t";
  const first = text.slice(0, text.search(/\r?\n|$/)).replace(/"[^"]*"/g, "");
  let best = ",";
  for (const d of [";", "\t"]) if (first.split(d).length > first.split(best).length) best = d;
  return best;
}

const isCellEnd = (text: string, i: number, delimiter: string) =>
  i >= text.length || text[i] === delimiter || text[i] === "\n" || text[i] === "\r";

/** A quoted cell's value, read from just after its opening quote, and where the cell ends. */
function readQuoted(text: string, start: number, delimiter: string): { value: string; end: number } {
  let value = "";
  let i = start;
  for (;;) {
    const closing = text.indexOf('"', i);
    if (closing < 0) return { value: value + text.slice(i), end: text.length };
    value += text.slice(i, closing);
    i = closing + 1;
    if (text[i] !== '"') break;
    value += '"';
    i++;
  }
  // Text after a closing quote is kept, as spreadsheets do.
  while (!isCellEnd(text, i, delimiter)) value += text[i++];
  return { value, end: i };
}

function readCell(text: string, from: number, delimiter: string): Cell {
  if (text[from] === '"') {
    const { value, end } = readQuoted(text, from + 1, delimiter);
    return { value, from, to: end };
  }
  let end = from;
  while (!isCellEnd(text, end, delimiter)) end++;
  return { value: text.slice(from, end), from, to: end };
}

export function parse(text: string, delimiter: string): Table {
  const rows: Row[] = [];
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  let i = 0;
  while (i < text.length) {
    const row: Row = { cells: [], from: i, to: i };
    for (;;) {
      const cell = readCell(text, i, delimiter);
      row.cells.push(cell);
      i = cell.to;
      if (text[i] !== delimiter) break;
      i++;
    }
    row.to = i;
    if (text[i] === "\r") i++;
    if (text[i] === "\n") i++;
    rows.push(row);
  }
  return { rows, delimiter, eol };
}

/** `value` as a cell: quoted when it holds the delimiter, a quote or a line break. */
function quote(value: string, delimiter: string): string {
  return value.includes(delimiter) || /["\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

const columnCount = (table: Table) => table.rows.reduce((n, r) => Math.max(n, r.cells.length), 0);

type Splice = { from: number; to: number; insert: string };

const removal = (from: number, to: number): Splice => ({ from, to, insert: "" });

function apply(text: string, splices: Splice[]): string {
  if (splices.length === 0) return text;
  // Column edits already visit rows in document order.
  const parts: string[] = [];
  let pos = 0;
  for (const { from, to, insert } of splices) {
    if (from > pos) parts.push(text.slice(pos, from));
    if (insert) parts.push(insert);
    pos = to;
  }
  if (pos < text.length) parts.push(text.slice(pos));
  return parts.join("");
}

/** The text with row `r`'s cell `c` set to `value`; short rows are padded. */
export function setCell(text: string, table: Table, r: number, c: number, value: string): string {
  const { delimiter } = table;
  const cell = quote(value, delimiter);
  const row = table.rows[r];
  if (!row) {
    const pad = (n: number) => Array.from({ length: n }, () => delimiter).join("");
    const lines = Array.from({ length: r - table.rows.length }, () => "").concat(pad(c) + cell);
    const lead = text === "" || text.endsWith("\n") ? "" : table.eol;
    return text + lead + lines.join(table.eol) + table.eol;
  }
  if (c < row.cells.length) {
    const { from, to } = row.cells[c];
    return apply(text, [{ from, to, insert: cell }]);
  }
  const padding = delimiter.repeat(c - row.cells.length + 1);
  return apply(text, [{ from: row.to, to: row.to, insert: padding + cell }]);
}

/** The text with an empty row put before row `r` (at the end past the last). */
export function insertRow(text: string, table: Table, r: number): string {
  const blank = table.delimiter.repeat(Math.max(columnCount(table) - 1, 0));
  const row = table.rows[r];
  if (row) return apply(text, [{ from: row.from, to: row.from, insert: blank + table.eol }]);
  const lead = text === "" || text.endsWith("\n") ? "" : table.eol;
  return text + lead + blank + table.eol;
}

/** The text without row `r`, its line break included. */
export function deleteRow(text: string, table: Table, r: number): string {
  const row = table.rows[r];
  if (!row) return text;
  const next = table.rows[r + 1];
  if (next) return apply(text, [removal(row.from, next.from)]);
  const prev = table.rows[r - 1];
  if (prev) return apply(text, [removal(prev.to, row.to)]);
  return apply(text, [removal(row.from, text.length)]);
}

/** The text with an empty column put before column `c` in every row. */
export function insertColumn(text: string, table: Table, c: number): string {
  const { delimiter } = table;
  return apply(
    text,
    table.rows.map((row) => {
      if (c < row.cells.length) {
        const { from } = row.cells[c];
        return { from, to: from, insert: delimiter };
      }
      return { from: row.to, to: row.to, insert: delimiter.repeat(c - row.cells.length + 1) };
    }),
  );
}

/** The text without column `c`, with the delimiter beside it. */
export function deleteColumn(text: string, table: Table, c: number): string {
  const splices: Splice[] = [];
  for (const { cells } of table.rows) {
    const cell = cells[c];
    if (!cell) continue;
    const next = cells[c + 1];
    const from = next || c === 0 ? cell.from : cells[c - 1].to;
    splices.push(removal(from, next?.from ?? cell.to));
  }
  return apply(text, splices);
}

const NUMBER = /^[-+]?(?:\d[\d,_]*)?(?:\.\d+)?(?:e[-+]?\d+)?%?$/i;

/** Share of a column's filled cells that must be numbers for it to count as numeric. */
const NUMERIC_SHARE = 0.9;

function isNumericTrimmed(values: string[]): boolean {
  let filled = 0;
  let numbers = 0;
  for (const value of values) {
    if (value === "") continue;
    filled++;
    if (/\d/.test(value) && NUMBER.test(value)) numbers++;
  }
  return filled > 0 && numbers >= filled * NUMERIC_SHARE;
}

/** Whether a column's filled cells (the header aside) are nearly all numbers. */
export function isNumeric(values: string[]): boolean {
  return isNumericTrimmed(values.map((value) => value.trim()));
}


/** Row indexes ordered by column `c`: numbers by value, text naturally, blanks last. */
export function sortedOrder(rows: string[][], c: number, descending: boolean): number[] {
  const cells = rows.map((row) => (row[c] ?? "").trim());
  const numeric = isNumericTrimmed(cells);
  const nums = numeric
    ? Float64Array.from(cells, (value) => (value ? Number(value.replace(/[,_%]/g, "")) : Number.NaN))
    : null;
  // Keep ICU collation for Unicode, control characters and long numeric runs.
  const compare = !numeric && cells.every((s) => s.length < 254 && !/[^ -~]/.test(s)) ? compareNames : byName.compare;
  const order = rows.map((_, index) => index);

  return order.sort((a, b) => {
    const left = cells[a];
    const right = cells[b];
    if (!left && !right) return a - b;
    if (!left) return 1;
    if (!right) return -1;
    const byValue = nums ? nums[a] - nums[b] : compare(left, right);
    return (descending ? -byValue : byValue) || a - b;
  });
}
