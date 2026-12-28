import { describe, expect, test } from "vitest";
import { finishedEnd, FreehandOutliner, growBox } from "./freehand";
import { distanceToLine } from "./model";

type Made = { outline: Float32Array; points: Float32Array };

/** A stroke through `points`, 12 wide (radius 6), in a 1000 × 1000 box. */
function stroke(points: [number, number][]) {
  const o = new FreehandOutliner(...points[0], [0, 0, 1000, 1000], 1, 6, true);
  for (const [x, y] of points.slice(1)) o.add(x, y);
  return o;
}

/** The outline's corners, back in the box's units. */
const corners = (made: Made) => {
  const out: [number, number][] = [];
  for (let i = 0; i < made.outline.length; i += 6) out.push([made.outline[i + 4] * 1000, made.outline[i + 5] * 1000]);
  return out;
};

/** A sharp V: down and right, then straight back up and right. */
const vee: [number, number][] = [];
for (let i = 0; i <= 20; i++) vee.push([100 + i * 5, 100 + i * 10]);
for (let i = 1; i <= 20; i++) vee.push([200 + i * 5, 300 - i * 10]);

describe("a freehand highlight's outline", () => {
  test("a press alone is no stroke", () => {
    const o = stroke([[10, 10]]);
    expect(o.isEmpty()).toBe(true);
    expect(o.toSVGPath()).toBe("");
    o.add(30, 10);
    expect(o.isEmpty()).toBe(false);
  });

  test("points within a unit of the last are skipped", () => {
    const o = stroke([[10, 10]]);
    expect(o.add(10.5, 10)).toBe(false);
    expect(o.add(20, 10)).toBe(true);
  });

  test("keeps its width round a sharp corner: never further out than its radius, nor cut short", () => {
    const made = stroke(vee).getOutlines() as Made;
    const outline = corners(made);
    // No notch or spike: every corner of the outline is about a radius from the line.
    for (const p of outline) expect(distanceToLine(vee.flat(), ...p)).toBeLessThan(6 * 1.1);
    // The tip is covered, with a round end beyond it.
    const tipReach = Math.max(...outline.map(([, y]) => y));
    expect(tipReach).toBeGreaterThan(300 - 6);
  });

  test("a loop leaves its middle empty: a hole, reached along a line of no width", () => {
    const ring: [number, number][] = [];
    for (let i = 0; i <= 40; i++) ring.push([500 + 100 * Math.cos((i / 40) * 2 * Math.PI), 500 + 100 * Math.sin((i / 40) * 2 * Math.PI)]);
    const outline = corners(stroke(ring).getOutlines() as Made);
    // Nonzero winding at the middle: 0, so it isn't filled.
    let winding = 0;
    for (let i = 1; i < outline.length; i++) {
      const [[ax, ay], [bx, by]] = [outline[i - 1], outline[i]];
      if (ay <= 500 && by > 500 && (bx - ax) * (500 - ay) - (500 - ax) * (by - ay) > 0) winding++;
      else if (ay > 500 && by <= 500 && (bx - ax) * (500 - ay) - (500 - ax) * (by - ay) < 0) winding--;
    }
    expect(winding).toBe(0);
    // While on the ring itself it is.
    expect(outline.some(([x, y]) => Math.hypot(x - 500, y - 500) < 100 - 5)).toBe(true);
  });

  test("hands pdf.js its outline as straight lines, and the points drawn, both in 0–1 of the box", () => {
    const made = stroke([[100, 100], [200, 100], [300, 100]]).getOutlines() as Made;
    expect(made.outline.length % 6).toBe(0);
    expect(Number.isNaN(made.outline[0])).toBe(true);
    expect(Array.from(made.points)).toEqual([0.1, 0.1, 0.2, 0.1, 0.3, 0.1].map(Math.fround));
  });

  test("its SVG path is a closed outline in 0–1 of the box", () => {
    const d = stroke([[100, 100], [300, 100]]).toSVGPath();
    expect(d).toMatch(/^(M[\d.]+ [\d.]+ (L[\d.]+ [\d.]+ )+Z )+$/);
  });

  test("what's finished of a growing path stays as it was, and its box holds every point", () => {
    const points: [number, number][] = [[100, 100], [300, 100], [300, 300], [100, 300], [100, 500], [400, 500]];
    const shorter = stroke(points.slice(0, 5)).toSVGPath();
    const longer = stroke(points).toSVGPath();
    const kept = shorter.slice(0, finishedEnd(shorter));
    expect(kept).not.toBe("");
    expect(longer.startsWith(kept)).toBe(true);
    const numbers = longer.match(/[\d.]+/g)!.map(Number);
    const xs = numbers.filter((_, i) => i % 2 === 0);
    const ys = numbers.filter((_, i) => i % 2 === 1);
    const box: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
    growBox(longer, box);
    expect(box).toEqual([Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]);
  });
});
