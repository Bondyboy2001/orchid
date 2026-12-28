// The shape of a freehand highlight: the line drawn, eased a little, made
// as wide as the highlight by the Rust `orchid-stroke-wasm` module (`i_overlay`
// polygon offsetting), with round ends and round corners, as a marker draws.
// pdf.js's own outliner offsets each step of the line to either side, so a
// sharp turn folds over on the inside and notches the outside. vite.ts
// makes pdf.js's FreeHighlightOutliner extend this class, so a stroke being
// drawn, one saved, and one opened again or made thicker are all outlined
// here.
// Part of the PDF module.
import { strokeOutlineWasm } from "./strokeWasm";

/** x, y, width, height: what the points are in (the text layer's box on
 *  screen while drawing, the page in PDF units when read back). */
type Box = [number, number, number, number];

/** How far each point is drawn toward the last one eased: hand shake is
 *  taken out, a corner kept. The last point is where the pointer is. */
const EASE = 0.75;
/** How far a round end or corner may stray from a true arc, in the box's units. */
const ARC = 0.05;
/** How far the line may be straightened before it's widened, in PDF units:
 *  points that don't change its shape are left out. */
const STRAIGHTEN = 0.2;
/** The SVG path's numbers are rounded to this (of the box: well under a pixel). */
const PLACES = 1e5;

/** Half-circle vertex arrays by step count: unit offsets from -PI/2 to +PI/2 along +X. */
const ARC_VECTORS = new Map<number, Float64Array>();

function arcVectors(steps: number): Float64Array {
  let cached = ARC_VECTORS.get(steps);
  if (cached) return cached;
  cached = new Float64Array((steps + 1) * 2);
  for (let i = 0; i <= steps; i++) {
    const a = -Math.PI / 2 + (i * Math.PI) / steps;
    cached[2 * i] = Math.cos(a);
    cached[2 * i + 1] = Math.sin(a);
  }
  ARC_VECTORS.set(steps, cached);
  return cached;
}

export class FreehandOutliner {
  #points: number[] = [];
  /** The points eased, each toward the last eased. */
  #eased: number[] = [];
  /** Committed SVG path for finalized eased segments, plus current collinear run. */
  #keptSVG = "";
  #svgAt = 0;
  #svgAx = 0;
  #svgAy = 0;
  #svgMx = 0;
  #svgMy = 0;
  #svgReady = false;
  #svgPending = false;
  #box: Box;
  #scaleFactor: number;
  #radius: number;
  #arc: Float64Array;
  #isLTR: boolean;
  #innerMargin: number;

  /** As pdf.js's: `thickness` is half the stroke's width, in PDF units, and
   *  `scaleFactor` how many of the box's units there are to one. */
  constructor(x: number, y: number, box: Box, scaleFactor: number, thickness: number, isLTR: boolean, innerMargin = 0) {
    this.#box = box;
    this.#scaleFactor = scaleFactor;
    this.#radius = thickness * scaleFactor;
    const cos = Math.max(0, 1 - ARC / Math.max(this.#radius, ARC));
    const steps = Math.max(4, Math.min(16, Math.ceil(Math.PI / (2 * Math.acos(cos)))));
    this.#arc = arcVectors(steps);
    this.#isLTR = isLTR;
    this.#innerMargin = innerMargin;
    this.#push(x, y);
  }

  /** One point is a press, not a stroke (pdf.js makes nothing of it). */
  isEmpty() {
    return this.#points.length < 4;
  }

  /** Short enough to be the start of a pinch rather than a stroke. */
  isCancellable() {
    return this.#points.length <= 10;
  }

  removeLastElement() {
    this.#points.length = this.#eased.length = this.#svgAt = 0;
    this.#svgReady = this.#svgPending = false;
    this.#keptSVG = "";
    return { path: { d: "" } };
  }

  /** Adds a point unless it's within a PDF unit of the last; whether the
   *  outline changed. */
  add(x: number, y: number) {
    const n = this.#points.length;
    if (n) {
      const dx = x - this.#points[n - 2];
      const dy = y - this.#points[n - 1];
      if (dx * dx + dy * dy < this.#scaleFactor * this.#scaleFactor) return false;
    }
    this.#push(x, y);
    return !this.isEmpty();
  }

  #push(x: number, y: number) {
    const n = this.#eased.length;
    const ex = n ? this.#eased[n - 2] : x;
    const ey = n ? this.#eased[n - 1] : y;
    this.#points.push(x, y);
    this.#eased.push(ex + (x - ex) * EASE, ey + (y - ey) * EASE);
  }

  /** One round-capped segment `(ax, ay) -> (bx, by)` as an SVG subpath in 0–1 of the box. */
  #capsule(ax: number, ay: number, bx: number, by: number): string {
    const [bx0, by0, bw, bh] = this.#box;
    const dx = bx - ax;
    const dy = by - ay;
    const len = Math.hypot(dx, dy);
    const ux = len > 0 ? dx / len : 1;
    const uy = len > 0 ? dy / len : 0;
    const r = this.#radius;
    const arc = this.#arc;
    const n = arc.length >> 1;
    let out = "";
    for (let i = 0; i < n; i++) {
      const ct = arc[2 * i];
      const st = arc[2 * i + 1];
      const vx = (ux * ct - uy * st) * r;
      const vy = (ux * st + uy * ct) * r;
      const px = (Math.round(((bx + vx - bx0) / bw) * PLACES) / PLACES) || 0;
      const py = (Math.round(((by + vy - by0) / bh) * PLACES) / PLACES) || 0;
      out += i ? ` L${px} ${py}` : `M${px} ${py}`;
    }
    for (let i = 0; i < n; i++) {
      const ct = arc[2 * i];
      const st = arc[2 * i + 1];
      const vx = (ux * ct - uy * st) * r;
      const vy = (ux * st + uy * ct) * r;
      const px = (Math.round(((ax - vx - bx0) / bw) * PLACES) / PLACES) || 0;
      const py = (Math.round(((ay - vy - by0) / bh) * PLACES) / PLACES) || 0;
      out += ` L${px} ${py}`;
    }
    return `${out} Z `;
  }

  /** The stroke being drawn as an SVG path, in 0–1 of the box (as pdf.js
   *  draws it): committed segments kept, plus the moving tip. */
  toSVGPath() {
    if (this.isEmpty()) return "";
    const count = this.#points.length / 2;
    const tol = STRAIGHTEN * this.#scaleFactor;
    const tol2 = tol * tol;
    if (!this.#svgReady) {
      this.#svgAx = this.#eased[0];
      this.#svgAy = this.#eased[1];
      this.#svgAt = 1;
      this.#svgReady = true;
    }
    while (this.#svgAt < count - 1) {
      const cx = this.#eased[2 * this.#svgAt];
      const cy = this.#eased[2 * this.#svgAt + 1];
      this.#svgAt++;
      if (!this.#svgPending) {
        this.#svgMx = cx;
        this.#svgMy = cy;
        this.#svgPending = true;
      } else if (withinSegment(this.#svgAx, this.#svgAy, cx, cy, this.#svgMx, this.#svgMy, tol2)) {
        this.#svgMx = cx;
        this.#svgMy = cy;
      } else {
        this.#keptSVG += this.#capsule(this.#svgAx, this.#svgAy, this.#svgMx, this.#svgMy);
        this.#svgAx = this.#svgMx;
        this.#svgAy = this.#svgMy;
        this.#svgMx = cx;
        this.#svgMy = cy;
      }
    }
    const lx = this.#points[2 * (count - 1)];
    const ly = this.#points[2 * (count - 1) + 1];
    if (!this.#svgPending) return this.#keptSVG + this.#capsule(this.#svgAx, this.#svgAy, lx, ly);
    if (withinSegment(this.#svgAx, this.#svgAy, lx, ly, this.#svgMx, this.#svgMy, tol2)) {
      return this.#keptSVG + this.#capsule(this.#svgAx, this.#svgAy, lx, ly);
    }
    return this.#keptSVG + this.#capsule(this.#svgAx, this.#svgAy, this.#svgMx, this.#svgMy) + this.#capsule(this.#svgMx, this.#svgMy, lx, ly);
  }

  /** pdf.js's outline of the stroke: one closed run of corners, each as
   *  [NaN ×4, x, y] (a straight line to it), its edge then each hole a loop
   *  leaves, reached and left along the same line (so filled nonzero, the
   *  holes stay empty); and the points drawn; both in 0–1 of the box. */
  getOutlines(): unknown {
    const count = this.#points.length >> 1;
    const input: number[] = new Array(count * 2);
    for (let i = 0; i < count; i++) {
      const xy = i === count - 1 ? this.#points : this.#eased;
      input[2 * i] = xy[2 * i];
      input[2 * i + 1] = xy[2 * i + 1];
    }
    const corners = strokeOutlineWasm(input, this.#radius, STRAIGHTEN * this.#scaleFactor, ARC);
    const cornerCount = corners.length >> 1;
    const [bx, by, bw, bh] = this.#box;
    const outline = new Float32Array(cornerCount * 6).fill(NaN);
    for (let i = 0; i < cornerCount; i++) {
      outline[i * 6 + 4] = (corners[2 * i] - bx) / bw;
      outline[i * 6 + 5] = (corners[2 * i + 1] - by) / bh;
    }
    const pts = this.#points;
    const points = new Float32Array(pts.length);
    for (let i = 0; i < pts.length; i += 2) {
      points[i] = (pts[i] - bx) / bw;
      points[i + 1] = (pts[i + 1] - by) / bh;
    }
    return this.newFreeDrawOutline(outline, points, this.#box, this.#scaleFactor, this.#innerMargin, this.#isLTR);
  }

  /** pdf.js's FreeHighlightOutliner gives its own outline class. */
  newFreeDrawOutline(outline: Float32Array, points: Float32Array, box: Box, scaleFactor: number, innerMargin: number, isLTR: boolean): unknown {
    return { outline, points, box, scaleFactor, innerMargin, isLTR };
  }
}

/** Whether `(px, py)` lies within squared distance `tol2` of segment `(ax, ay) -> (bx, by)`. */
function withinSegment(ax: number, ay: number, bx: number, by: number, px: number, py: number, tol2: number): boolean {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const dot = (px - ax) * dx + (py - ay) * dy;
  if (len2 === 0 || dot < 0 || dot > len2) {
    const t = len2 ? Math.max(0, Math.min(1, dot / len2)) : 0;
    const ex = px - ax - t * dx;
    const ey = py - ay - t * dy;
    return ex * ex + ey * ey <= tol2;
  }
  const cross = dx * (py - ay) - dy * (px - ax);
  return cross * cross <= tol2 * len2;
}

/** Grow `out` (its left, top, right and bottom) to hold the points of `sub`, a
 *  piece of the path text written here. */
export function growBox(sub: string, out: [number, number, number, number]) {
  const n = sub.length;
  let i = 0;
  while (i < n) {
    const ch = sub.charCodeAt(i);
    if (ch === 77 /* M */ || ch === 76 /* L */) {
      i++;
      const sp = sub.indexOf(" ", i);
      if (sp < 0) break;
      const x = parseFloat(sub.slice(i, sp));
      i = sp + 1;
      let end = sub.indexOf(" ", i);
      if (end < 0) end = n;
      const y = parseFloat(sub.slice(i, end));
      i = end + 1;
      if (x < out[0]) out[0] = x;
      if (y < out[1]) out[1] = y;
      if (x > out[2]) out[2] = x;
      if (y > out[3]) out[3] = y;
    } else {
      i++;
    }
  }
}

/** Where the part of a stroke's path text `d` that no longer changes ends:
 *  before its last two closed shapes. */
export function finishedEnd(d: string): number {
  const last = d.lastIndexOf("Z ");
  if (last < 0) return 0;
  const prev = d.lastIndexOf("Z ", last - 1);
  if (prev < 0) return 0;
  const before = d.lastIndexOf("Z ", prev - 1);
  return before < 0 ? 0 : before + 2;
}
