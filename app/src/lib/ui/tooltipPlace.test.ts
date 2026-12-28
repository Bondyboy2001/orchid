import { describe, expect, it } from "vitest";
import type { Box } from "../primitives/layers";
import { placeTooltip, sides } from "./tooltipPlace";

const screen = { width: 1000, height: 800 };
const size = { width: 200, height: 40 };
const box = (left: number, top: number, width: number, height: number): Box => ({ left, top, right: left + width, bottom: top + height });

describe("tooltip placement", () => {
  it("centres under the element, over it at the window's bottom", () => {
    expect(placeTooltip(box(490, 100, 20, 10), size, [], screen)).toEqual({ left: 400, top: 117, arrow: 100, above: false });
    expect(placeTooltip(box(490, 780, 20, 10), size, [], screen)).toMatchObject({ top: 733, above: true });
  });

  it("stays inside the window", () => {
    expect(placeTooltip(box(0, 100, 10, 10), size, [], screen).left).toBe(6);
    expect(placeTooltip(box(990, 100, 10, 10), size, [], screen).left).toBe(794);
  });

  it("keeps clear of a website in the pane beside it", () => {
    const mark = box(502, 300, 10, 3);
    const at = placeTooltip(mark, size, [box(0, 80, 500, 720)], screen);
    expect(at).toMatchObject({ left: 506, top: 310, arrow: 1 });
    expect(placeTooltip(box(485, 300, 10, 3), size, [box(500, 80, 500, 720)], screen).left).toBe(294);
    expect(sides(mark, 40, [box(0, 80, 500, 720)], 1000)).toEqual({ left: 506, right: 994 });
  });

  it("goes over a button with a website right under it", () => {
    expect(placeTooltip(box(100, 50, 20, 20), { width: 60, height: 26 }, [box(0, 76, 1000, 700)], screen)).toMatchObject({ top: 17, above: true });
  });
});
