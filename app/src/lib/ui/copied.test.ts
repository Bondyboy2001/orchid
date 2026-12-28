import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { COPIED_MS, Copied } from "./copied.svelte";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

test("a copy shows the tick for a moment; a failed one leaves the button as it was", async () => {
  const copied = new Copied();
  await copied.copy(() => Promise.resolve());
  expect(copied.on).toBe(true);
  vi.advanceTimersByTime(COPIED_MS - 1);
  expect(copied.on).toBe(true);
  vi.advanceTimersByTime(1);
  expect(copied.on).toBe(false);
  await copied.copy(() => Promise.reject(new Error("no clipboard")));
  expect(copied.on).toBe(false);
});

test("copying again keeps the tick a full moment from the last copy", async () => {
  const copied = new Copied();
  await copied.copy(() => {});
  vi.advanceTimersByTime(COPIED_MS - 100);
  await copied.copy(() => {});
  vi.advanceTimersByTime(200);
  expect(copied.on).toBe(true);
});
