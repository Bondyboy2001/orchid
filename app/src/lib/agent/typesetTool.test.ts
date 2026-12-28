import { describe, expect, test } from "vitest";
import { errorList, TypesetResults } from "../state/typesetResults";
import { typesetTool, type TypesetToolDeps } from "./typesetTool";

describe("typeset results", () => {
  test("a wait for a revision ends at its compile, or a later one", async () => {
    const results = new TypesetResults();
    results.report("a.typ", 1, [{ message: "old", line: 1 }]);
    const waiting = results.compiled("a.typ", 3, 1_000);
    results.report("a.typ", 2, []);
    results.report("a.typ", 4, [{ message: "new", line: 2 }]);
    expect(await waiting).toEqual([{ message: "new", line: 2 }]);
    expect(await results.compiled("a.typ", 4, 1_000)).toEqual([{ message: "new", line: 2 }]);
    expect(await results.compiled("a.typ", 5, 20)).toBeNull();
    results.forget("a.typ");
    expect(results.errors("a.typ")).toEqual([]);
  });

  test("errors read as lines, long ones cut, past ten counted", () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ message: `e${i}`, line: i + 1 }));
    const twoKinds = [
      { message: "whole file", line: null },
      { message: " x ", line: 3 },
    ];
    expect(errorList(twoKinds)).toBe("- whole file\n- line 3: x");
    expect(errorList(many).split("\n").at(-1)).toBe("(and 2 more)");
    expect(errorList([{ message: "y".repeat(900), line: null }])).toHaveLength(502);
  });
});

describe("typeset_errors", () => {
  const deps = (results: TypesetResults, revision: number | null = 2): TypesetToolDeps => ({
    vaultPath: (path) => {
      if (path.startsWith("/elsewhere")) throw new Error("outside");
      return path;
    },
    shown: async () => revision,
    compiled: (path, at, ms) => results.compiled(path, at, ms),
  });

  test("says whether the file compiles as it is now", async () => {
    const results = new TypesetResults();
    results.report("a.tex", 1, []);
    const asked = typesetTool(deps(results), { path: "a.tex" });
    results.report("a.tex", 2, [{ message: "Undefined control sequence", line: 7 }]);
    expect(await asked).toEqual({
      text: "It doesn't compile:\n- line 7: Undefined control sequence",
      isError: false,
    });

    results.report("a.tex", 2, []);
    const clean = await typesetTool(deps(results), { path: "a.tex" });
    expect(clean).toEqual({ text: "It compiles, with no errors.", isError: false });
  });

  test("refuses what it can't check", async () => {
    const results = new TypesetResults();
    const ask = (args: Record<string, unknown>, revision: number | null = 2, wait?: number) =>
      typesetTool(deps(results, revision), args, wait);

    expect(await ask({})).toMatchObject({ isError: true, text: "Give the file's path" });
    expect(await ask({ path: "/elsewhere/a.typ" })).toMatchObject({ isError: true });
    expect(await ask({ path: "a.md" })).toMatchObject({
      isError: true,
      text: "“a.md” isn't a Typst or LaTeX file",
    });
    expect(await ask({ path: "a.typ" }, null)).toMatchObject({
      isError: true,
      text: "Couldn't open “a.typ”",
    });
    expect(await ask({ path: "a.typ" }, 2, 20)).toMatchObject({
      isError: true,
      text: "“a.typ” is still compiling after 0 s.",
    });
  });
});
