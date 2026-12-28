import { expect, test } from "vitest";
import { pointerMoved } from "./pointerMoved";

test("a list opening or scrolling under a still pointer isn't the pointer moving", () => {
  const moved = pointerMoved();
  const at = (clientX: number, clientY: number) => moved(new MouseEvent("mousemove", { clientX, clientY }));
  expect(at(10, 10)).toBe(false); // opened under it
  expect(at(10, 10)).toBe(false); // scrolled under it
  expect(at(10, 11)).toBe(true);
  expect(at(10, 11)).toBe(false);
});
