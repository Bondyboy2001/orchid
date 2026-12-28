import { describe, expect, test } from "vitest";
import { type GraphCell, plan } from "./reactive";

/** A cell: "a,b < x,y" defines a and b and uses x and y; `stale` hasn't run. */
function cell(spec: string, { stale = false, imports = false } = {}): GraphCell {
  const [defines, uses] = spec.split("<").map((s) => s.split(",").map((n) => n.trim()).filter(Boolean));
  return { defines, uses: uses ?? [], imports, fresh: !stale };
}

describe("reactive plan", () => {
  test("running a cell runs the cells that use it, in dependency order", () => {
    const cells = [cell("x"), cell("y < x"), cell("z < y"), cell("w")];
    expect(plan(cells, [0])).toEqual([0, 1, 2]);
  });

  test("ties go in document order", () => {
    const cells = [cell("x"), cell("b < x"), cell("a < x")];
    expect(plan(cells, [0])).toEqual([0, 1, 2]);
  });

  test("stale cells it depends on run first, fresh ones don't", () => {
    const cells = [cell("a", { stale: true }), cell("b < a"), cell("c < b")];
    // b is fresh, but its own input is stale: a runs, then everything below it.
    expect(plan(cells, [2])).toEqual([0, 1, 2]);
    const fresh = [cell("a"), cell("b < a"), cell("c < b")];
    expect(plan(fresh, [2])).toEqual([2]);
  });

  test("nothing unrelated runs", () => {
    const cells = [cell("a", { stale: true }), cell("b", { stale: true }), cell("c < b")];
    expect(plan(cells, [2])).toEqual([1, 2]);
  });

  test("stale cells importing packages above run first", () => {
    const cells = [cell("np", { stale: true, imports: true }), cell("x"), cell("y < x, array")];
    expect(plan(cells, [2])).toEqual([0, 2]);
    // One below doesn't.
    expect(plan([cell("y"), cell("np", { stale: true, imports: true })], [0])).toEqual([0]);
  });

  test("running a wildcard import cell re-runs later cells with unresolved uses only", () => {
    const cells = [cell("<", { stale: true, imports: true }), cell("x"), cell("y < x, foo")];
    expect(plan(cells, [0])).toEqual([0, 2]);
    // A named import doesn't invalidate unrelated unresolved uses.
    const named = [cell("np", { stale: true, imports: true }), cell("x"), cell("y < x, foo")];
    expect(plan(named, [0])).toEqual([0]);
    // Wildcard import with a top-level definition still invalidates non-builtin unresolved uses,
    // while cells that only use builtins stay untouched.
    const withBuiltins: GraphCell[] = [
      { defines: ["x"], uses: [], imports: true, openImport: true, fresh: false },
      { defines: [], uses: ["print", "x"], builtins: ["print"], imports: false, fresh: true },
      { defines: ["y"], uses: ["sin"], imports: false, fresh: true },
    ];
    expect(plan(withBuiltins, [0])).toEqual([0, 1, 2]);
    // Unrelated cell with only builtin unresolved uses is not triggered by openImport.
    const unrelatedBuiltin: GraphCell[] = [
      { defines: [], uses: [], imports: true, openImport: true, fresh: false },
      { defines: ["x"], uses: [], imports: false, fresh: true },
      { defines: [], uses: ["print", "x"], builtins: ["print"], imports: false, fresh: true },
    ];
    expect(plan(unrelatedBuiltin, [0])).toEqual([0]);
    // Shadowing a builtin still creates a normal dependency edge.
    const shadowed: GraphCell[] = [
      { defines: ["print"], uses: [], imports: false, fresh: true },
      { defines: [], uses: ["print"], builtins: ["print"], imports: false, fresh: true },
    ];
    expect(plan(shadowed, [0])).toEqual([0, 1]);
  });

  test("a name defined twice is overwritten: cells use the nearest definition above", () => {
    const cells = [cell("x"), cell("y < x"), cell("x"), cell("z < x")];
    expect(plan(cells, [0])).toEqual([0, 1]);
    expect(plan(cells, [2])).toEqual([2, 3]);
    // A cell that rebinds a name from above depends on it.
    expect(plan([cell("x"), cell("x < x"), cell("y < x")], [0])).toEqual([0, 1, 2]);
  });

  test("cells never use a definition below them, so they can't loop", () => {
    // Each uses the other's name: the first only fails, as in a script.
    const cells = [cell("a < b"), cell("b < a"), cell("c < a")];
    expect(plan(cells, [0])).toEqual([0, 1, 2]);
    expect(plan(cells, [1])).toEqual([1]);
  });

  test("running everything runs in document order", () => {
    const cells = [cell("b < a"), cell("a"), cell("c < b")];
    expect(plan(cells, [0, 1, 2])).toEqual([0, 1, 2]);
  });
});

test("deep dependency chains run in order without recursive calls", () => {
  const chain = Array.from({ length: 20_000 }, (_, i) => cell(`v${i} < v${i - 1}`, { stale: i === 0 }));
  const order = plan(chain, [chain.length - 1]);
  expect(order).toEqual(chain.map((_, i) => i));
});
