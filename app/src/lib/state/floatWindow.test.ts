import { describe, expect, test } from "vitest";
import { FloatWindow, nearestCorner } from "./floatWindow.svelte";

describe("floating copilot window", () => {
  const area = { left: 100, top: 0, width: 800, height: 600 };
  test("lands in the corner nearest where it was let go", () => {
    expect(nearestCorner(150, 50, area)).toBe("tl");
    expect(nearestCorner(850, 50, area)).toBe("tr");
    expect(nearestCorner(150, 550, area)).toBe("bl");
    expect(nearestCorner(850, 550, area)).toBe("br");
  });
  test("ignores damaged saved values", () => {
    const win = new FloatWindow();
    win.restore({ corner: "middle", width: Number.NaN, height: 20 });
    expect([win.corner, win.width, win.height]).toEqual(["br", 400, 240]);
  });
});
