import { expect, it } from "vitest";
import { spaceBeside } from "./popupSpace";

const screen = { left: 0, top: 0, right: 1000, bottom: 800 };

it("leaves the window's room but a website's beside the editor", () => {
  const left = { left: 0, top: 80, right: 500, bottom: 800 };
  const right = { left: 500, top: 80, right: 1000, bottom: 800 };
  expect(spaceBeside(left, [], screen)).toEqual(screen);
  expect(spaceBeside(left, [right], screen)).toEqual({ ...screen, right: 494 });
  expect(spaceBeside(right, [left], screen)).toEqual({ ...screen, left: 506 });
  const upper = { left: 0, top: 80, right: 1000, bottom: 400 };
  expect(spaceBeside(upper, [{ ...upper, top: 400, bottom: 800 }], screen)).toEqual({ ...screen, bottom: 394 });
});
