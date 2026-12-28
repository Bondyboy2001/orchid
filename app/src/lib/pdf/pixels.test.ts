import { afterEach, describe, expect, test, vi } from "vitest";
import { canvasPixels, MAX_CANVAS_PIXELS, wholePixelBox } from "./pdfjs";

describe("page canvas sizes (as the viewer's)", () => {
  afterEach(() => vi.unstubAllGlobals());

  test("at 83% on Retina (5/3) pages cover whole device pixels, one canvas pixel each", () => {
    vi.stubGlobal("devicePixelRatio", 5 / 3);
    const box = wholePixelBox(512, 662.6);
    expect(box).toEqual({ width: 510, height: 660 });
    expect(canvasPixels(box.width, box.height)).toEqual({ width: 850, height: 1100 });
  });

  test("at a whole ratio pages keep their width", () => {
    vi.stubGlobal("devicePixelRatio", 2);
    expect(wholePixelBox(511, 700.4)).toEqual({ width: 511, height: 700 });
    expect(canvasPixels(511, 700)).toEqual({ width: 1022, height: 1400 });
  });

  test("past the cap a canvas has fewer pixels, its shape kept", () => {
    vi.stubGlobal("devicePixelRatio", 2);
    const { width, height } = canvasPixels(3000, 4000);
    expect(width * height).toBeLessThanOrEqual(MAX_CANVAS_PIXELS * 1.001);
    expect(width / height).toBeCloseTo(0.75, 2);
  });
});
