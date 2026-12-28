import { describe, expect, test } from "vitest";
import type { Cell } from "../state/notebooks.svelte";
import { describeAll, errorLine, shares } from "./blockTools";

const cell = (id: number, status: string, text: string) =>
  ({ id, status, language: "python", error: null, outputs: text ? [{ type: "stream", name: "stdout", text }] : [] }) as unknown as Cell;

test("short outputs are given whole and the long ones share what is left", () => {
  expect(shares([10, 5_000, 20, 5_000], 1_030)).toEqual([10, 500, 20, 500]);
  // 50 shares of 100 would say too little: those are left out.
  expect(shares([...Array(50).fill(1_000), 30], 5_000).at(-1)).toBe(30);
});

test("the line of an error that says what it was, at its top or its end", () => {
  expect(errorLine("error[E0308]: mismatched types\n --> src/main.rs:2\n  |\n5 | x")).toBe("error[E0308]: mismatched types");
  expect(errorLine("Traceback (most recent call last)\n  File x\nNameError: name 'y' is not defined")).toBe("NameError: name 'y' is not defined");
  expect(errorLine("something\nwent wrong")).toBe("went wrong");
});

describe("a whole notebook's run", () => {
  test("goes by line, keeps a lone failure whole and counts what printed nothing", () => {
    const trace = `Traceback\n${"  File x\n".repeat(100)}NameError: y`;
    const text = describeAll([cell(2, "error", trace), cell(1, "ok", "42"), cell(3, "ok", "")], (c) => c.id * 10);
    expect(text).toBe(`Ran 3 blocks, 1 failed, 1 ok with no output.\nLine 10: 42\nLine 20 (error):\n${trace}`);
  });

  test("with hundreds of failures, says what each was and keeps short outputs", () => {
    const cells = Array.from({ length: 300 }, (_, i) => (i % 3 ? cell(i, "ok", `n${i}`) : cell(i, "error", `error[E${i}]: bad\n${"  | code\n".repeat(60)}`)));
    const text = describeAll(cells, (c) => c.id + 1);
    for (let i = 0; i < 300; i++) expect(text).toContain(i % 3 ? `Line ${i + 1}: n${i}\n` : `error[E${i}]: bad`);
    expect(text.length).toBeLessThan(20_000);
  });

  test("numbers the blocks when their lines aren't known", () => {
    expect(describeAll([cell(1, "ok", "a"), cell(2, "stopped", "")], () => null)).toBe("Ran 2 blocks, 0 failed, 1 stopped with no output.\nBlock 1: a");
  });
});
