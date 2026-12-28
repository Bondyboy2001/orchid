import { describe, expect, test } from "vitest";
import { random } from "../editor/testing";
import { merge3Wasm as merge3 } from "./diffWasm";

const base = "a\nb\nc\nd\ne\n";

describe("merge3", () => {
  test("takes each side's edits when they touch different lines", () => {
    expect(merge3(base, "a\nB\nc\nd\ne\n", "a\nb\nc\nD\ne\n")).toBe("a\nB\nc\nD\ne\n");
  });

  test("an edit on one side only is kept", () => {
    expect(merge3(base, base, "a\nb\nc\nd\ne\nf\n")).toBe("a\nb\nc\nd\ne\nf\n");
    expect(merge3(base, "x\na\nb\nc\nd\ne\n", base)).toBe("x\na\nb\nc\nd\ne\n");
  });

  test("the same edit on both sides counts once", () => {
    expect(merge3(base, "a\nB\nc\nd\ne\n", "a\nB\nc\nd\ne\n")).toBe("a\nB\nc\nd\ne\n");
  });

  test("where both change the same lines, the editor's text wins", () => {
    expect(merge3(base, "a\nmine\nc\nd\ne\n", "a\ntheirs\nc\nd\nE\n")).toBe("a\nmine\nc\nd\nE\n");
  });

  test("a line added just above a line the other side changed keeps both", () => {
    expect(merge3("hello", "hello!", "sneaky\nhello")).toBe("sneaky\nhello!");
  });

  test("insertions at the same place keep the editor's", () => {
    expect(merge3("a\nb\n", "a\nmine\nb\n", "a\ntheirs\nb\n")).toBe("a\nmine\nb\n");
  });

  test("a deletion on one side and an edit elsewhere on the other", () => {
    expect(merge3(base, "a\nc\nd\ne\n", "a\nb\nc\nd\nE\n")).toBe("a\nc\nd\nE\n");
  });

  test("ticking a box while the title heading was dropped on disk", () => {
    const orig = "# Note\n\n- [ ] one\n- [ ] two\n";
    const mine = "# Note\n\n- [x] one\n- [x] two\n";
    const disk = "- [ ] one\n- [ ] two\n";
    expect(merge3(orig, mine, disk)).toBe("- [x] one\n- [x] two\n");
  });

  test("no trailing newline and empty texts", () => {
    expect(merge3("", "mine", "")).toBe("mine");
    expect(merge3("", "", "theirs")).toBe("theirs");
    expect(merge3("a\nb", "a\nB", "A\nb")).toBe("A\nB");
  });
});

type Pick = (n: number) => number;

/** `line` after one random edit, new lines named `tag`-something. */
function edit(line: string, pick: Pick, tag: string, at: number): string[] {
  switch (pick(4)) {
    case 0: return [];
    case 1: return [`${tag}-replaced-${at}`];
    case 2: return [`${tag}-before-${at}`, line];
    default: return [line, `${tag}-after-${at}`];
  }
}

/** `base` with about a third of its lines edited at random. */
const scrambled = (base: string[], pick: Pick, tag: string) =>
  base.flatMap((line, i) => (pick(3) === 0 ? edit(line, pick, tag, i) : [line]));

const inOrder = (wanted: string[], lines: string[]) => {
  let at = 0;
  for (const line of lines) if (line === wanted[at]) at++;
  return at === wanted.length;
};

describe("merge3 under random edits", () => {
  const seeds = Array.from({ length: 600 }, (_, i) => i + 1);
  const baseLines = (pick: Pick) => Array.from({ length: 1 + pick(40) }, (_, i) => `base-${i}`);

  test("nothing of the editor's is lost, and nothing comes from nowhere", () => {
    for (const seed of seeds) {
      const pick = random(seed);
      const base = baseLines(pick);
      const mine = scrambled(base, pick, "mine");
      const theirs = scrambled(base, pick, "theirs");
      const end = pick(2) ? "\n" : "";
      const merged = merge3(base.join("\n") + end, mine.join("\n") + end, theirs.join("\n") + end).split("\n");
      expect(inOrder(mine.filter((l) => l.startsWith("mine")), merged), `the editor's lines, seed ${seed}`).toBe(true);
      expect(inOrder(base.filter((l) => mine.includes(l) && theirs.includes(l)), merged), `lines left alone, seed ${seed}`).toBe(true);
      const beaten = theirs.filter((l) => l.startsWith("theirs-replaced-") && mine.includes(l.replace("theirs", "mine")));
      expect(merged.filter((l) => beaten.includes(l)), `clashes go the editor's way, seed ${seed}`).toEqual([]);
      const known = new Set([...base, ...mine, ...theirs, ""]);
      expect(merged.filter((l) => !known.has(l)), `seed ${seed}`).toEqual([]);
    }
  });

  test("edits to different lines all land", () => {
    for (const seed of seeds) {
      const pick = random(seed);
      const base = baseLines(pick);
      const mine: string[] = [];
      const theirs: string[] = [];
      const both: string[] = [];
      base.forEach((line, i) => {
        const changed = edit(line, pick, i % 4 === 0 ? "mine" : "theirs", i);
        mine.push(...(i % 4 === 0 ? changed : [line]));
        theirs.push(...(i % 4 === 2 ? changed : [line]));
        both.push(...(i % 2 === 0 ? changed : [line]));
      });
      expect(merge3(base.join("\n"), mine.join("\n"), theirs.join("\n")), `seed ${seed}`).toBe(both.join("\n"));
    }
  });
});
