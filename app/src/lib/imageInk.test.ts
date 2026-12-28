import { expect, test } from "vitest";
import { hasDarkInk } from "./imageInk";

const CLEAR = [0, 0, 0, 0];
const BLACK = [0, 0, 0, 255];
const WHITE = [255, 255, 255, 255];
/** A 5×5 picture: a 3×3 `ring` around `middle`, on `around`. */
const picture = (around: number[], ring: number[], middle: number[]) =>
  new Uint8ClampedArray(Array.from({ length: 25 }, (_, i) => {
    const far = Math.max(Math.abs((i % 5) - 2), Math.abs(Math.floor(i / 5) - 2));
    return far === 2 ? around : far === 1 ? ring : middle;
  }).flat());

test("dark lines on nothing need a page behind them; light ones and opaque pictures don't", () => {
  expect(hasDarkInk(picture(CLEAR, BLACK, CLEAR), 5)).toBe(true);
  expect(hasDarkInk(picture(CLEAR, BLACK, WHITE), 5)).toBe(true);
  expect(hasDarkInk(picture(CLEAR, WHITE, CLEAR), 5)).toBe(false);
  expect(hasDarkInk(picture(CLEAR, WHITE, BLACK), 5)).toBe(false);
  expect(hasDarkInk(picture(WHITE, BLACK, WHITE), 5)).toBe(false);
});

test("pale boxes don't outvote the dark lines beside them", () => {
  const width = 40;
  const rgba = new Uint8ClampedArray(Array.from({ length: width * width }, (_, i) => {
    const x = i % width;
    const y = Math.floor(i / width);
    return y > 2 && y < 25 && x > 2 && x < 37 ? WHITE : y === 32 && x > 8 && x < 20 ? BLACK : CLEAR;
  }).flat());
  expect(hasDarkInk(rgba, width)).toBe(true);
});
