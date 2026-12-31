// Reads Xy-pic's `\xymatrix`: entries in rows, with the arrows that leave them.

import { endOfGroup } from "./braces";

/** Lengths are in ems of ten points. */
const UNITS: Record<string, number> = { pt: 0.1, pc: 1.2, em: 1, ex: 0.43, cm: 2.845, mm: 0.2845, in: 7.227, px: 0.075 };
const DIMENSION = new RegExp(String.raw`([+-]?(?:\d+\.?\d*|\.\d+))\s*(${Object.keys(UNITS).join("|")})`, "y");

export interface Place {
  /** Where along the arrow, from 0 to 1. */
  at: number;
  /** Whether that is between the edges of its entries, or their middles. */
  edges: boolean;
  /** Where the arrow crosses the line between these two entries, in place of `at`. */
  crossing?: [Cell, Cell];
}
export interface Cell {
  row: number;
  column: number;
}
export interface Label extends Place {
  tex: string;
  /** Its side as the arrow goes: left, right, or on it. */
  side: "^" | "_" | "|";
  /** The corner it's before; without one, it's after the last. */
  turn?: number;
}
export interface Turn {
  /** The direction it comes by; without one, that of the corner before. */
  way: string;
  /** The direction it leaves by; without one, towards `cell`. */
  out: string;
  /** It turns level with this entry. */
  cell: Cell;
  radius: number;
}
export interface Arrow {
  from: Cell;
  to: Cell;
  tail: string;
  line: "" | "-" | "--" | "." | "~";
  head: string;
  /** How many lines side by side. */
  lines: number;
  /** How far its middle bends to the left. */
  bend: number;
  /** How far all of it is moved to the left. */
  shift: number;
  /** The directions it leaves and arrives by. */
  loop?: [string, string];
  /** Its corners, in order. */
  turns?: Turn[];
  /** Set on the short arrow of a 2-cell, from one side of the way between its entries to the other:
   *  how far to the left its middle is. */
  cell?: number;
  labels: Label[];
  /** Where it is in the source. */
  at: number;
}
export interface Entry {
  tex: string;
  /** Where it starts in the source. */
  at: number;
  frame: "" | "box" | "circle";
}
export interface Matrix {
  rows: Entry[][];
  arrows: Arrow[];
  rowGap: number;
  columnGap: number;
  evenRows: boolean;
  evenColumns: boolean;
  /** Where it ends in the source. */
  end: number;
}

/** Worded as Temml's errors are. */
function fail(what: string, position: number): never {
  throw Object.assign(new Error(`${what} at position ${position}:`), { position });
}

function closeOf(tex: string, at: number): number {
  const end = endOfGroup(tex, at);
  return end < 0 ? fail("Missing '}'", at) : end;
}

class Reader {
  constructor(
    readonly tex: string,
    public at: number,
    readonly end: number,
  ) {}
  /** Takes what `pattern`, a sticky one, matches here, after any spaces. */
  take(pattern: RegExp): RegExpExecArray | null {
    let from = this.at;
    while (/\s/.test(this.tex[from] ?? "")) from++;
    pattern.lastIndex = from;
    const found = pattern.exec(this.tex);
    if (!found || from + found[0].length > this.end) return null;
    this.at = from + found[0].length;
    return found;
  }
  /** Takes a `{…}` and gives what is in it. */
  group(): string | null {
    const open = this.take(/\{/y);
    if (!open) return null;
    const from = this.at;
    this.at = closeOf(this.tex, from - 1);
    return this.tex.slice(from, this.at - 1);
  }
  dimension(): number | null {
    const found = this.take(DIMENSION);
    return found && Number(found[1]) * UNITS[found[2]];
  }
  /** What moves an arrow aside, `<2pt>`, after its `<`. */
  shift(at: number): number {
    const shift = this.dimension() ?? fail("Missing a length", at);
    return this.take(/>/y) ? shift : fail("Missing '>'", at);
  }
}

/** An object's margins and shape, before its braces: `*+[F]{…}`. They only matter for frames. */
function readObject(read: Reader): Entry["frame"] | null {
  if (!read.take(/\*/y)) return null;
  let shape = "";
  for (;;) {
    const found = read.take(/[+\-=!]+(?:<[^<>]*>|\/[^/]*\/|[UDLRC]{1,2}(?![a-zA-Z]))?|<[^<>]*>/y) ?? read.take(/\[([^\]]*)\]/y);
    if (!found) break;
    shape += found[1] ?? "";
  }
  return !shape.includes("F") ? "" : shape.includes("o") ? "circle" : "box";
}

/** `\txt{…}` is text. */
const plainText = (tex: string) =>
  tex.replace(/\\txt\s*(?:<[^<>]*>)?\s*(?:\\[a-z]+\s*)?(\{(?:[^{}]|\{[^{}]*\})*\})/g, (_, text: string) => `\\text${text.replace(/\s*\\\\\s*/g, " ")}`);

/** The entry some steps from another: `rd` is one right and one down. */
function stepFrom({ row, column }: Cell, steps: string): Cell {
  const count = (step: string) => steps.split(step).length - 1;
  return { row: row + count("d") - count("u"), column: column + count("r") - count("l") };
}

/** An entry given by steps from another, `[rd]` or `[1,1]`, or by its place, `"2,2"`. */
function readTarget(read: Reader, from: Cell): Cell | null {
  const steps = read.take(/\[([udlr\s]*)\]/y);
  if (steps) return stepFrom(from, steps[1]);
  const by = read.take(/\[\s*([+-]?\d+)\s*,\s*([+-]?\d+)\s*\]/y);
  if (by) return { row: from.row + Number(by[1]), column: from.column + Number(by[2]) };
  const place = read.take(/"\s*(\d+)\s*,\s*(\d+)\s*"/y);
  return place && { row: Number(place[1]) - 1, column: Number(place[2]) - 1 };
}

const TIP = String.raw`>>|<<|[<>|ox+]`;
const HOOK = String.raw`[\^_]?(?:\{\s*[()]\s*\}|[()])`;
const STYLE = new RegExp(String.raw`^(${HOOK}|${TIP}|)(--|-|\.\.|\.|==|=|::|:|~~|~|)(>\||${TIP}|${HOOK}|)$`);

function readStyle(arrow: Arrow, style: string, at: number) {
  const found = STYLE.exec(style.replace(/\s+/g, "").replace(/^\{\}|\{\}$/g, ""));
  if (!found) return fail(`Unknown arrow '@{${style}}'`, at);
  const [, tail, line, head] = found;
  const hook = (end: string) => end.replace(/[{}]/g, "").replace(/^[()]/, "^$&");
  arrow.tail = line ? hook(tail) : "";
  arrow.head = hook(line ? head : tail || head);
  if (/[=:]/.test(line)) arrow.lines = 2;
  arrow.line = line === "" ? "" : line[0] === "=" ? "-" : line[0] === ":" || line[0] === "." ? "." : line[0] === "~" ? "~" : (line as "-" | "--");
}

function readLabel(read: Reader, side: Label["side"], from: Cell): Label {
  const start = read.at;
  const label: Label = { tex: "", side, at: 0.5, edges: false };
  const place = read.take(/(-|<+|>+)?\s*(?:\(\s*([\d.]+)\s*\))?/y)!;
  if (place[1]) label.edges = true;
  if (place[1]?.[0] === "<") label.at = 0.05 * place[1].length;
  if (place[1]?.[0] === ">") label.at = 1 - 0.05 * place[1].length;
  if (place[2]) label.at = Number(place[2]);
  if (read.take(/!\{/y)) {
    const one = readTarget(read, from);
    const other = read.take(/;/y) && readTarget(read, from);
    if (!one || !other || !read.take(/\}/y)) return fail("Unknown place on an arrow", start);
    label.crossing = [one, other];
  }
  readObject(read);
  const group = read.group();
  if (group !== null) label.tex = group;
  else {
    const command = read.take(/\\(?:[a-zA-Z]+|[^])|[^\\\s]/y);
    if (!command) return fail(`Nothing after '${side}'`, start);
    label.tex = command[0];
    // `^\mathbf{P}`, which Xy-pic would have in braces.
    if (/^\\[a-zA-Z]/.test(label.tex)) while (read.tex[read.at] === "{") label.tex += `{${read.group()}}`;
  }
  label.tex = plainText(label.tex).trim();
  return label;
}

const createArrow = (from: Cell, to: Cell, at: number, rest?: Partial<Arrow>): Arrow => ({ from, to, tail: "", line: "-", head: ">", lines: 1, bend: 0, shift: 0, labels: [], at, ...rest });

function readArrow(read: Reader, from: Cell, steps: string | undefined): Arrow {
  const start = read.at;
  const arrow = createArrow(from, steps ? stepFrom(from, steps) : from, start);
  let hasTarget = Boolean(steps);
  let isAfterTurn = false;
  let radius = 1;
  for (;;) {
    const at = read.at;
    if (read.take(/@/y)) {
      const lines = read.take(/[123](?=\s*[{[@])/y);
      if (lines) arrow.lines = Number(lines[0]);
      const curve = read.take(/\/\s*([\^_])\s*/y);
      if (curve) {
        arrow.bend = (read.dimension() ?? 0.6) * (curve[1] === "^" ? 1 : -1);
        if (!read.take(/\//y)) return fail("Missing '/'", at);
        continue;
      }
      const loop = read.take(/\(\s*([udlr]{1,2})\s*,\s*([udlr]{1,2})\s*\)/y);
      if (loop) {
        arrow.loop = [loop[1], loop[2]];
        continue;
      }
      if (read.take(/</y)) {
        arrow.shift = read.shift(at);
        continue;
      }
      // Colours and widths.
      if ((!lines && read.take(/\[[^\]]*\]/y)) || (read.take(/\*/y) && read.group() !== null)) continue;
      read.take(/[\^_](?=\{)/y);
      const style = read.group();
      if (style !== null) readStyle(arrow, style, at);
      else if (!lines) return fail("Unknown arrow", at);
      continue;
    }
    if (read.take(/`/y)) {
      if (read.take(/\//y)) radius = read.dimension() ?? fail("Missing a length", at);
      const way = read.take(/([udlr])(?:[\^_]([udlr]))?(?![a-z])/y);
      const cell = readTarget(read, from) ?? fail("Unknown turn", at);
      (arrow.turns ??= []).push({ way: way?.[1] ?? "", out: way?.[2] ?? "", cell, radius });
      isAfterTurn = true;
      continue;
    }
    // It passes under the entries marked so, on the way to the last.
    const under = read.take(/'/y);
    const target = readTarget(read, from);
    if (target) {
      if (under) arrow.labels.push({ tex: "\\hole", side: "|", at: 0.5, edges: false, crossing: [target, target] });
      else {
        arrow.to = target;
        hasTarget = true;
        isAfterTurn = false;
      }
      continue;
    }
    if (under) return fail("Unknown place", at);
    if (hasTarget && read.take(/</y)) {
      arrow.shift = read.shift(at);
      continue;
    }
    const side = read.take(/[\^_|]/y);
    if (!side) break;
    const label = readLabel(read, side[0] as Label["side"], from);
    if (isAfterTurn) label.turn = arrow.turns!.length - 1;
    arrow.labels.push(label);
  }
  // A loop needs none.
  return hasTarget || arrow.loop ? arrow : fail("An arrow to nowhere", start);
}

/** How far out a 2-cell's arrows bend, and how far off its middle is, for each unit they are given in. */
const CELL_BEND = 0.235;
const CELL_SHIFT = 0.47;

/** `\rtwocell^f_g{t}`: two arrows that bend apart, and a short one between them. `half` has only one of the two. */
function readTwoCell(read: Reader, from: Cell, steps: string, half: string | undefined): Arrow[] {
  const at = read.at;
  const to = stepFrom(from, steps);
  const arrow = (rest: Partial<Arrow>) => createArrow(from, to, at, rest);
  const isOmitted = (nudge: RegExpExecArray | null) => nudge?.[1].trim() === "\\omit";
  const names: Record<string, Label[]> = { "^": [], _: [] };
  let bend = half ? 7 : 3.5;
  let isBare = false;
  let inner = "";
  for (;;) {
    const side = read.take(/[\^_]/y)?.[0] as "^" | "_" | undefined;
    if (side) {
      const label = readLabel(read, side, from);
      // A place of its own is left to the diagram, as it is for the rest.
      const nudge = /^<([^<>]*)>/.exec(label.tex);
      label.tex = label.tex.slice(nudge?.[0].length ?? 0).trim();
      if (label.tex && !isOmitted(nudge)) names[side] = [label];
      continue;
    }
    const size = read.take(/<([^<>]*)>/y);
    if (size) {
      if (isOmitted(size)) isBare = true;
      else bend = Number(size[1]) || 0;
      continue;
    }
    if (read.take(/\\omit(?![a-zA-Z])/y)) {
      isBare = true;
      continue;
    }
    if (read.take(/~/y)) return fail("Unknown 2-cell", at);
    inner = read.group() ?? "";
    break;
  }
  const arrows: Arrow[] = [];
  if (!isBare) {
    if (half !== "lower") arrows.push(arrow({ bend: bend * CELL_BEND, labels: names["^"] }));
    if (half !== "upper") arrows.push(arrow({ bend: -bend * CELL_BEND, labels: names._ }));
  }

  // Its arrow points from the first to the second, or `^` back, or `=` neither way.
  const [, sign, nudge, name] = /^\s*([\^_=]|\\omit(?![a-zA-Z]))?\s*(?:<([^<>]*)>)?([^]*)$/.exec(inner)!;
  // Spaces before the name are there to keep it off the arrow, which is done anyway.
  const tex = plainText(name).replace(/^(?:\s|~|\\[ ,:;!]|\\q?quad(?![a-zA-Z]))+/, "").trim();
  if (nudge?.trim() === "\\omit") return arrows;
  const middle = half ? (half === "upper" ? 1 : -1) * (bend / 2) * CELL_BEND : 0;
  const isNamed = sign?.startsWith("\\omit");
  arrows.push(
    arrow({
      cell: nudge ? -(Number(nudge) || 0) * CELL_SHIFT : middle,
      // Up is given by the arrow's ends.
      tail: sign === "^" ? "<" : "",
      head: sign === "^" || sign === "=" || isNamed ? "" : ">",
      line: isNamed ? "" : "-",
      lines: isNamed ? 1 : 2,
      labels: tex ? [{ tex, side: isNamed ? "|" : sign === "^" || sign === "=" ? "_" : "^", at: 0.5, edges: false }] : [],
    }),
  );
  return arrows;
}

/** Where the entries of the matrix in `tex` are: rows of [from, to]. */
function split(tex: string, from: number, to: number): [number, number][][] {
  const rows: [number, number][][] = [[]];
  let start = from;
  let inside = 0;
  for (let i = from; i < to; i++) {
    if (tex[i] === "{") i = closeOf(tex, i) - 1;
    else if (tex[i] === "\\") {
      if (tex.startsWith("\\begin{", i)) inside++;
      else if (tex.startsWith("\\end{", i)) inside--;
      else if (tex[i + 1] === "\\" && !inside) {
        rows.at(-1)!.push([start, i]);
        rows.push([]);
        start = i + 2;
      }
      i++;
    } else if (tex[i] === "&" && !inside) {
      rows.at(-1)!.push([start, i]);
      start = i + 1;
    }
  }
  if (rows.length === 1 || rows.at(-1)!.length || tex.slice(start, to).trim()) rows.at(-1)!.push([start, to]);
  return rows.filter((row) => row.length);
}

const ARROW = /\\(?:ar|([udlr]+)to|([udlr]+)(upper|lower)?twocell)(?![a-zA-Z])/y;

/** Reads the `\xymatrix` whose name ends at `at`. */
export function readMatrix(source: string, at: number): Matrix {
  // Comments become spaces, so that places stay as they are.
  const tex = source.replace(/(?<!\\)((?:\\\\)*)%[^\n]*/g, (all, slashes: string) => slashes + " ".repeat(all.length - slashes.length));
  const matrix: Matrix = { rows: [], arrows: [], rowGap: 2.4, columnGap: 2.4, evenRows: false, evenColumns: false, end: 0 };
  const head = new Reader(tex, at, tex.length);
  while (head.take(/@/y)) {
    const even = head.take(/!/y);
    const axis = head.take(/[RCMWHL]/y)?.[0] ?? "";
    if (even && axis !== "C") matrix.evenRows = true;
    if (even && axis !== "R") matrix.evenColumns = true;
    const sign = head.take(/=/y) ?? (even && !head.take(/0(?!\s*[.\d])/y) ? null : head.take(/(?=[+-])/y));
    if (sign) {
      const size = head.dimension() ?? (head.take(/0/y) ? 0 : fail("Missing a length", head.at));
      const set = (gap: number) => (sign[0] === "=" ? size : gap + size);
      if (axis === "" || axis === "R") matrix.rowGap = set(matrix.rowGap);
      if (axis === "" || axis === "C") matrix.columnGap = set(matrix.columnGap);
    } else if (!even && !axis && !head.take(/1/y)) return fail("Unknown '@' after \\xymatrix", head.at);
  }
  const open = head.at;
  if (head.group() === null) return fail("Missing '{' after \\xymatrix", open);
  matrix.end = head.at;

  const from = tex.indexOf("{", open) + 1;
  matrix.rows = split(tex, from, matrix.end - 1).map((cells, row) =>
    cells.map(([first, end], column) => {
      const start = first + /^\s*/.exec(tex.slice(first, end))![0].length;
      let content = "";
      let last = start;
      for (let i = start; i < end; i++) {
        if (tex[i] === "{") i = closeOf(tex, i) - 1;
        else if (tex[i] === "\\") {
          ARROW.lastIndex = i;
          const arrow = ARROW.exec(tex);
          if (!arrow) {
            i++;
            continue;
          }
          content += tex.slice(last, i);
          const read = new Reader(tex, i + arrow[0].length, end);
          matrix.arrows.push(...(arrow[2] ? readTwoCell(read, { row, column }, arrow[2], arrow[3]) : [readArrow(read, { row, column }, arrow[1])]));
          last = read.at;
          i = last - 1;
        }
      }
      content += tex.slice(last, end);
      const read = new Reader(content, 0, content.length);
      const frame = readObject(read);
      const bad = /\\(?:save|restore|POS|drop|x?(?:lower|upper)?twocell|[udlrx]*compositemap)(?![a-zA-Z])/.exec(content);
      if (bad) return fail(`Unsupported function name: ${bad[0]}`, start);
      return { tex: plainText(frame === null ? content : content.slice(read.at)).trim(), at: start, frame: frame ?? "" };
    }),
  );
  const width = Math.max(...matrix.rows.map((row) => row.length));
  for (const { to, turns = [], at } of matrix.arrows) {
    for (const cell of [to, ...turns.map((turn) => turn.cell)]) {
      if (cell.row < 0 || cell.column < 0 || cell.row >= matrix.rows.length || cell.column >= width) fail("An arrow out of the diagram", at);
    }
  }
  return matrix;
}
