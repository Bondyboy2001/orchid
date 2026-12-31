// Draws `\xymatrix`: its entries in a grid, and over it the arrows, which need the entries' sizes.

import { forTemml } from "./latex";
import { readMatrix, type Arrow, type Cell, type Matrix } from "./xymatrix";

const SVG = "http://www.w3.org/2000/svg";
/** Between an entry and its arrows, and an arrow and its labels, in ems. */
const MARGIN = 0.3;
const LABEL_MARGIN = 0.2;
const HEAD = 0.26;
const STEPS = 240;
/** Of the arrow of a 2-cell. */
const CELL_LENGTH = 1.05;
/** The maths axis, which arrows are level with, above the baseline. */
const AXIS = 0.25;

type Point = [number, number];
interface Box {
  x: number;
  y: number;
  left: number;
  right: number;
  top: number;
  bottom: number;
}

const add = ([x, y]: Point, [dx, dy]: Point, by = 1): Point => [x + dx * by, y + dy * by];
const unit = ([x, y]: Point): Point => {
  const length = Math.hypot(x, y) || 1;
  return [x / length, y / length];
};
/** To the left of a direction, as the page is seen. */
const leftOf = ([x, y]: Point): Point => [y, -x];
const isIn = ([x, y]: Point, { left, right, top, bottom }: Box, by = 0) => x > left - by && x < right + by && y > top - by && y < bottom + by;
const inline = (points: Point[]) => points.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(3)} ${y.toFixed(3)}`).join("");

/** An end of an arrow at `at`, which goes on in `direction`. */
function drawEnd(end: string, at: Point, direction: Point, lines: number): string {
  const left = leftOf(direction);
  const to = (along: number, aside: number) => add(add(at, direction, along), left, aside).map((n) => n.toFixed(3)).join(" ");
  const wide = 0.17 + 0.07 * (lines - 1);
  const tip = (along: number, way: 1 | -1) =>
    [wide, -wide].map((aside) => `M${to(along - way * HEAD, aside)}Q${to(along - way * 0.09, aside * 0.2)} ${to(along, 0)}`).join("");
  const bar = (along: number) => `M${to(along, 0.17)}L${to(along, -0.17)}`;
  switch (end) {
    case ">":
      return tip(0, 1);
    case ">>":
      return tip(0, 1) + tip(-0.15, 1);
    case ">|":
      return tip(0, 1) + bar(0);
    case "<":
      return tip(0, -1);
    case "<<":
      return tip(0, -1) + tip(0.15, -1);
    case "|":
    case "+":
      return bar(0);
    case "x":
      return `M${to(-0.12, 0.12)}L${to(0.12, -0.12)}M${to(-0.12, -0.12)}L${to(0.12, 0.12)}`;
    case "o":
      return `M${to(0.12, 0)}A.12 .12 0 1 1 ${to(-0.12, 0)}A.12 .12 0 1 1 ${to(0.12, 0)}`;
    default: {
      // A hook, to one side or the other.
      const side = end[0] === "_" ? -1 : 1;
      const way = end[1] === ")" ? -1 : 1;
      return end ? `M${to(0, 0)}C${to(-0.2 * way, 0)} ${to(-0.2 * way, 0.24 * side)} ${to(0, 0.24 * side)}` : "";
    }
  }
}

const COMPASS: Record<string, Point> = { u: [0, -1], d: [0, 1], l: [-1, 0], r: [1, 0] };
const compass = (way: string) => unit([...way].reduce((sum, step) => add(sum, COMPASS[step]), [0, 0] as Point));

/** The way of an arrow from the middle of an entry to that of another. */
function pathOf(arrow: Arrow, from: Box, to: Box): (t: number) => Point {
  const a: Point = [from.x, from.y];
  const b: Point = [to.x, to.y];
  if (arrow.loop) {
    const far = from === to ? 1.4 + (from.bottom - from.top + from.right - from.left) / 2 : Math.hypot(b[0] - a[0], b[1] - a[1]) / 2;
    const c = add(a, compass(arrow.loop[0]), far);
    const d = add(b, compass(arrow.loop[1]), far);
    return (t) => [0, 1].map((i) => (1 - t) ** 3 * a[i] + 3 * t * (1 - t) ** 2 * c[i] + 3 * t * t * (1 - t) * d[i] + t ** 3 * b[i]) as Point;
  }
  const left = leftOf(unit([b[0] - a[0], b[1] - a[1]]));
  return (t) => add([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], left, arrow.shift + arrow.bend * 4 * t * (1 - t));
}

/** The way of an arrow with corners, and where on it, from 0 to 1, the middle of each corner is. */
function turningPath(arrow: Arrow, from: Box, to: Box, cellAt: (cell: Cell) => Box): { path: (t: number) => Point; corners: number[] } {
  let at: Point = [from.x, from.y];
  let way: Point = [0, 0];
  const points = [at];
  const middles: number[] = [];
  arrow.turns!.forEach((turn, i) => {
    if (turn.way) way = COMPASS[turn.way];
    else if (!i) way = unit([to.x - from.x, 0]);
    const cell = cellAt(turn.cell);
    const off: Point = [cell.x - at[0], cell.y - at[1]];
    const left = leftOf(way);
    const aside = off[0] * left[0] + off[1] * left[1];
    // To the right if the entry is straight ahead.
    const out: Point = turn.out ? COMPASS[turn.out] : aside > 0.05 ? left : [-left[0], -left[1]];
    // Level with the entry, or at once if that is behind.
    const least = i ? 0 : MARGIN + (way[0] ? (way[0] > 0 ? from.right - from.x : from.x - from.left) : way[1] > 0 ? from.bottom - from.y : from.y - from.top);
    const start = add(at, way, Math.max(least, off[0] * way[0] + off[1] * way[1] - turn.radius));
    const middle = add(start, out, turn.radius);
    for (let n = 0; n <= 12; n++) {
      if (n === 6) middles.push(points.length);
      const angle = (n / 12) * (Math.PI / 2);
      points.push(add(add(middle, out, -turn.radius * Math.cos(angle)), way, turn.radius * Math.sin(angle)));
    }
    at = points.at(-1)!;
    way = out;
  });
  points.push([to.x, to.y]);

  const gone = [0];
  for (let i = 1; i < points.length; i++) gone.push(gone[i - 1] + Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]));
  const whole = gone.at(-1)!;
  const path = (t: number): Point => {
    const far = Math.min(1, Math.max(0, t)) * whole;
    const next = Math.max(1, gone.findIndex((length) => length >= far));
    const part = (far - gone[next - 1]) / (gone[next] - gone[next - 1] || 1);
    return add(points[next - 1], [points[next][0] - points[next - 1][0], points[next][1] - points[next - 1][1]], part);
  };
  return { path, corners: middles.map((i) => gone[i] / whole) };
}

/** Where, from 0 to 1, a way is nearest to the line between two points, or to one point. */
function crossingOf(path: (t: number) => Point, one: Box, other: Box): number {
  const [dx, dy] = [other.x - one.x, other.y - one.y];
  const isPoint = Math.hypot(dx, dy) < 0.01;
  let best = 0.5;
  let least = Infinity;
  for (let i = 1; i < STEPS; i++) {
    const [x, y] = path(i / STEPS);
    const far = isPoint ? Math.hypot(x - one.x, y - one.y) : Math.abs((x - one.x) * dy - (y - one.y) * dx);
    if (far < least) [least, best] = [far, i / STEPS];
  }
  return best;
}

export class DiagramElement extends HTMLElement {
  #sizes: ResizeObserver | null = null;

  connectedCallback() {
    this.draw();
    const grid = this.firstElementChild;
    if (!grid || typeof ResizeObserver === "undefined") return;
    // The size changes with the font and its size, and is none while it's hidden.
    this.#sizes = new ResizeObserver(() => this.draw());
    for (const part of [grid, ...grid.querySelectorAll(":scope > .xy-entry, :scope > .xy-label")]) this.#sizes.observe(part);
  }

  disconnectedCallback() {
    this.#sizes?.disconnect();
    this.#sizes = null;
  }

  draw() {
    const grid = this.firstElementChild as HTMLElement | null;
    const whole = grid?.getBoundingClientRect();
    if (!grid || !whole?.width || !grid.offsetWidth) return;
    // In ems, so that it stays right when all of it is scaled.
    const em = (Number.parseFloat(getComputedStyle(grid).fontSize) * whole.width) / grid.offsetWidth;
    const boxOf = (el: Element, [ox, oy]: Point = [whole.left, whole.top]) => {
      const { left, right, top, bottom } = el.getBoundingClientRect();
      return { left: (left - ox) / em, right: (right - ox) / em, top: (top - oy) / em, bottom: (bottom - oy) / em };
    };
    const boxes = new Map<string, Box>();
    for (const cell of grid.querySelectorAll<HTMLElement>(":scope > .xy-entry")) {
      const box = boxOf(cell);
      const y = boxOf(cell.firstElementChild!).bottom - AXIS;
      boxes.set(cell.dataset.cell!, { ...box, x: (box.left + box.right) / 2, y, top: Math.min(box.top, y), bottom: Math.max(box.bottom, y) });
    }
    /** An entry past a row's end is empty, in the middle of its column. */
    const cellAt = ({ row, column }: Cell): Box => {
      const known = boxes.get(`${row},${column}`);
      if (known) return known;
      const all = [...boxes];
      const x = all.find(([at]) => at.endsWith(`,${column}`))?.[1].x ?? 0;
      const y = all.find(([at]) => at.startsWith(`${row},`))?.[1].y ?? 0;
      return { x, y, left: x, right: x, top: y, bottom: y };
    };

    let lines = "";
    let dashes = "";
    let dots = "";
    const reach: Box = { x: 0, y: 0, left: 0, top: 0, right: whole.width / em, bottom: whole.height / em };
    const cover = (x: number, y: number) => {
      reach.left = Math.min(reach.left, x);
      reach.right = Math.max(reach.right, x);
      reach.top = Math.min(reach.top, y);
      reach.bottom = Math.max(reach.bottom, y);
    };
    const arrows = JSON.parse(this.dataset.arrows ?? "[]") as Arrow[];
    // All measured before any is moved, which would have the page laid out again for each.
    const names = Array.from(grid.querySelectorAll<HTMLElement>(":scope > .xy-label"), (name) => {
      const { left, right, top, bottom } = boxOf(name);
      return { name, width: right - left, height: bottom - top, ownEm: (Number.parseFloat(getComputedStyle(name).fontSize) * whole.width) / grid.offsetWidth };
    });
    let nth = 0;
    for (const arrow of arrows) {
      const from = cellAt(arrow.from);
      const to = cellAt(arrow.to);
      const turning = arrow.turns && turningPath(arrow, from, to, cellAt);
      let path = turning?.path ?? pathOf(arrow, from, to);
      // From one entry's edge to the other's.
      let first = 0;
      let last = STEPS;
      while (first < STEPS && isIn(path(first / STEPS), from, MARGIN)) first++;
      while (last > first && isIn(path(last / STEPS), to, MARGIN)) last--;
      if (arrow.cell !== undefined) {
        const left = leftOf(unit([to.x - from.x, to.y - from.y]));
        const middle = path((first + last) / 2 / STEPS);
        path = (t) => add(middle, left, arrow.cell! + (0.5 - t) * CELL_LENGTH);
        [first, last] = [0, STEPS];
      }
      const [start, end] = [first / STEPS, last / STEPS];
      const along = (t: number): Point => unit(add(path(t + 0.01), path(t - 0.01), -1));

      const partWay = (part: number, by: number) => {
        const begin = turning!.corners[part - 1] ?? start;
        return begin + ((turning!.corners[part] ?? end) - begin) * by;
      };

      const gaps: Box[] = [];
      for (const label of arrow.labels) {
        const t = label.crossing
          ? crossingOf(path, cellAt(label.crossing[0]), cellAt(label.crossing[1]))
          : turning
            ? partWay(label.turn ?? turning.corners.length, label.at)
          : label.edges
            ? start + (end - start) * label.at
            : label.at;
        let [x, y] = path(t);
        if (label.tex === "\\hole") {
          gaps.push({ x, y, left: x - 0.3, right: x + 0.3, top: y - 0.3, bottom: y + 0.3 });
          continue;
        }
        const { name, width, height, ownEm } = names[nth++];
        if (label.side !== "|") {
          const left = leftOf(along(t));
          const far = (Math.abs(left[0]) * width + Math.abs(left[1]) * height) / 2 + LABEL_MARGIN + (arrow.cell === undefined ? 0.06 : 0.12) * (arrow.lines - 1);
          [x, y] = add([x, y], left, label.side === "^" ? far : -far);
        } else gaps.push({ x, y, left: x - width / 2 - 0.12, right: x + width / 2 + 0.12, top: y - height / 2 - 0.12, bottom: y + height / 2 + 0.12 });
        name.style.left = `${((x - width / 2) * em) / ownEm}em`;
        name.style.top = `${((y - height / 2) * em) / ownEm}em`;
        cover(x - width / 2, y - height / 2);
        cover(x + width / 2, y + height / 2);
      }

      const a = path(start);
      const b = path(end);
      /** Its places, the way to the left at each, and how far they are from its start. */
      const places: { at: Point; left: Point; gone: number }[] = [];
      for (let i = first; i <= last; i++) {
        const at = path(i / STEPS);
        const before = places.at(-1);
        cover(...at);
        places.push({ at, left: leftOf(along(i / STEPS)), gone: before ? before.gone + Math.hypot(at[0] - before.at[0], at[1] - before.at[1]) : 0 });
      }
      if (arrow.line) {
        let drawn = "";
        for (let n = 0; n < arrow.lines; n++) {
          const aside = (n - (arrow.lines - 1) / 2) * 0.16;
          let run: Point[] = [];
          for (const { at, left, gone } of places) {
            const rest = Math.hypot(at[0] - b[0], at[1] - b[1]);
            // Lines side by side would stick out past the tip where they meet.
            const isPast = arrow.lines > 1 && ((/>/.test(arrow.head) && rest < 0.12) || (/</.test(arrow.tail) && gone < 0.12));
            if (isPast || gaps.some((gap) => isIn(at, gap))) {
              drawn += inline(run);
              run = [];
              continue;
            }
            const wave = arrow.line === "~" && rest > 0.35 && gone > 0.1 ? 0.09 * Math.sin(gone * 13) : 0;
            run.push(add(at, left, aside + wave));
          }
          drawn += inline(run);
        }
        if (arrow.line === "--") dashes += drawn;
        else if (arrow.line === ".") dots += drawn;
        else lines += drawn;
      }
      const isTail = arrow.tail === ">" || arrow.tail === ">>";
      lines += drawEnd(arrow.tail, isTail ? add(a, along(start), HEAD) : a, along(start), arrow.lines) + drawEnd(arrow.head, b, along(end), arrow.lines);
    }

    const svg = document.createElementNS(SVG, "svg");
    svg.setAttribute("viewBox", `0 0 ${whole.width / em} ${whole.height / em}`);
    svg.setAttribute("aria-hidden", "true");
    for (const [d, dash] of [
      [lines, ""],
      [dashes, "0.22 0.16"],
      [dots, "0.05 0.13"],
    ]) {
      if (!d) continue;
      const path = svg.appendChild(document.createElementNS(SVG, "path"));
      path.setAttribute("d", d);
      if (dash) path.setAttribute("stroke-dasharray", dash);
    }
    grid.querySelector(":scope > svg")?.remove();
    grid.append(svg);
    // Room for what bends out of the grid.
    this.style.padding = [-reach.top, reach.right - whole.width / em, reach.bottom - whole.height / em, -reach.left].map((n) => `${Math.max(0, n).toFixed(3)}em`).join(" ");
  }
}

const NAME = "orchid-xymatrix";

type Typeset = (tex: string, target: HTMLElement) => void;

/** Arrows that stretch only do so over or under something. */
const LEVEL_ARROW = /^[\u2190-\u21FF\u27F5-\u27FF]$/;

function build(matrix: Matrix, render: Typeset): HTMLElement {
  /** `at` is where an error in it is said to be: at the entry or arrow, rather than in its TeX. */
  const typeset = (tex: string, target: HTMLElement, at: number) => {
    try {
      render(forTemml(tex), target);
    } catch (error) {
      throw Object.assign(error as object, { position: at });
    }
    // WebKit can leave out one that could stretch but has nothing to stretch to.
    for (const sign of target.querySelectorAll("mo")) {
      if (LEVEL_ARROW.test(sign.textContent!) && !sign.closest("mover, munder, munderover")) sign.setAttribute("stretchy", "false");
    }
  };
  if (!customElements.get(NAME)) customElements.define(NAME, DiagramElement);
  const diagram = document.createElement(NAME);
  diagram.dataset.arrows = JSON.stringify(matrix.arrows);
  if (matrix.rows.length === 1) diagram.className = "xy-line";
  const grid = diagram.appendChild(document.createElement("span"));
  grid.className = "xy-grid";
  const columns = Math.max(...matrix.rows.map((row) => row.length));
  // The gaps are tracks too, which the labels of level arrows widen.
  const tracks = (count: number, gap: number, isEven: boolean) =>
    Array.from({ length: count }, () => (isEven ? "minmax(max-content, 1fr)" : "max-content")).join(` minmax(${Math.max(0, gap + 2 * MARGIN).toFixed(2)}em, max-content) `);
  grid.style.gridTemplateColumns = tracks(columns, matrix.columnGap, matrix.evenColumns);
  grid.style.gridTemplateRows = tracks(matrix.rows.length, matrix.rowGap, matrix.evenRows);

  matrix.rows.forEach((row, r) =>
    row.forEach((entry, c) => {
      const cell = grid.appendChild(document.createElement("span"));
      cell.className = `xy-entry${entry.frame && ` xy-${entry.frame}`}`;
      cell.dataset.cell = `${r},${c}`;
      cell.style.gridArea = `${2 * r + 1} / ${2 * c + 1}`;
      cell.append(document.createElement("i"));
      if (entry.tex) typeset(entry.tex, cell.appendChild(document.createElement("span")), entry.at);
    }),
  );
  for (const arrow of matrix.arrows) {
    for (const label of arrow.labels) {
      if (label.tex === "\\hole") continue;
      const name = grid.appendChild(document.createElement("span"));
      name.className = "xy-label";
      typeset(label.tex, name, arrow.at);
      const [left, right] = [arrow.from.column, arrow.to.column].sort((a, b) => a - b);
      if (arrow.from.row !== arrow.to.row || right - left !== 1) continue;
      const room = grid.appendChild(name.cloneNode(true) as HTMLElement);
      room.className = "xy-room";
      room.setAttribute("aria-hidden", "true");
      room.style.gridArea = `${2 * arrow.from.row + 1} / ${2 * left + 2}`;
    }
  }
  return diagram;
}

/** What stands for a diagram in the TeX around it: a character that is no letter in any script. */
const FIRST_MARK = 0xf0000;
const MARK = /[\u{F0000}-\u{F0FFF}]/u;
const MATRIX = /(?<!\\)(?:\\\\)*\\xymatrix(?![a-zA-Z])/g;

/** Takes the diagrams out of `tex`. `put` puts them in the MathML of what is left. */
export function takeDiagrams(tex: string, typeset: Typeset): { tex: string; put: (target: HTMLElement) => void } {
  const diagrams: HTMLElement[] = [];
  let rest = "";
  let end = 0;
  for (const found of tex.matchAll(MATRIX)) {
    if (found.index < end) continue;
    const at = found.index + found[0].length;
    const matrix = readMatrix(tex, at);
    const start = at - "\\xymatrix".length;
    // Its lines stay, so that errors after it are given the right one.
    rest += `${tex.slice(end, start)}\\text{${String.fromCodePoint(FIRST_MARK + diagrams.length)}}${tex.slice(start, matrix.end).replace(/[^\n]/g, "")}`;
    diagrams.push(build(matrix, typeset));
    end = matrix.end;
  }
  // These only choose the look of the arrows.
  rest = (rest + tex.slice(end)).replace(/\\(?:SelectTips\s*\{[^{}]*\}\s*\{[^{}]*\}|UseTips|NoTips|UseAllTwocells|CompileMatrices|NoCompileMatrices)(?![a-zA-Z])/g, "");
  return {
    tex: rest,
    put(target) {
      const texts = document.createTreeWalker(target, NodeFilter.SHOW_TEXT);
      const marks: Text[] = [];
      while (texts.nextNode()) if (MARK.test(texts.currentNode.nodeValue!)) marks.push(texts.currentNode as Text);
      for (const mark of marks) mark.replaceWith(...Array.from(mark.data, (sign) => diagrams[sign.codePointAt(0)! - FIRST_MARK] ?? sign));
    },
  };
}
