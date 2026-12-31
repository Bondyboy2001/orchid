import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { Burst } from "./burst";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

test("acts at once when asked now and then, and once at the end of a burst", () => {
  const burst = new Burst(60);
  const done: number[] = [];
  const ask = (n: number) => burst.run(() => done.push(n));
  ask(1);
  vi.advanceTimersByTime(60);
  ask(2);
  expect(done).toEqual([1, 2]);
  for (const n of [3, 4, 5]) {
    vi.advanceTimersByTime(30);
    ask(n);
  }
  expect(done).toEqual([1, 2]);
  vi.advanceTimersByTime(60);
  expect(done).toEqual([1, 2, 5]);
});

test("cancelled, what was put off isn't done", () => {
  const burst = new Burst(60);
  const act = vi.fn();
  burst.run(() => {});
  burst.run(act);
  burst.cancel();
  vi.advanceTimersByTime(200);
  expect(act).not.toHaveBeenCalled();
});
