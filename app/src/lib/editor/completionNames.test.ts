import { beforeAll, expect, test } from "vitest";
import { preloadTextWasm, tryCompletionNamesWasm } from "../wasm/textWasm";
import { scanDefinitions, writtenNames } from "./codeCompletion";

beforeAll(async () => { expect(await preloadTextWasm()).toBe(true); });

const sample = "a.b ..range x::method $col @field _var .name 1e5 0xFF ..12a f(x, how = 2, y==3)\n";

test.each(["python", "r", "rust", "other"] as const)("WASM matches %s completion names", (dialect) => {
  const code = sample.repeat(30);
  const spans = tryCompletionNamesWasm(code, dialect);
  expect(spans).not.toBeNull();
  const word = { dialect, token: "range", access: false, start: 6 };
  const { calls, ...names } = writtenNames(code, word);
  expect(names).toEqual(writtenNames(code, word, false));
  expect(calls).toEqual(new Map([["f", true]]));
});

test("Unicode identifiers use the Unicode-aware scanner", () => {
  const code = "café = π + 变量\n".repeat(100);
  expect(tryCompletionNamesWasm(code, "python")).toBeNull();
  expect(writtenNames(code, { dialect: "python", access: false, token: "", start: 0 }).written).toEqual(["café", "π", "变量"]);
});

test("ties keep their first occurrence, and calls use the first argument list", () => {
  const code = "f() g(x, key=value) f(x) g() obj.method() tail";
  const word = { dialect: "python" as const, token: "tail", access: false, start: code.length - 4 };
  const { calls, ...names } = writtenNames(code, word, true);
  expect(names).toEqual(writtenNames(code, word, false));
  expect(names.written.slice(0, 2)).toEqual(["f", "g"]);
  expect(names.own.has("tail")).toBe(true);
  expect(calls).toEqual(new Map([["f", false], ["g", true]]));
});

test.each([
  "async def f(x: dict[str, int], y=pair(1, 2)):\n    pass\nclass A:\n    def __init__(self, a, b): pass",
  "class Empty:\n    pass\ndef next(): pass\nclass B:\n    def __init__(self): pass",
  "class Base:\n    def __init__(self, x): pass\nclass Sub(Base): pass",
  "@dataclass\nclass Record:\n    value: int",
  "def f(a='quoted )', b=42): pass",
  "def f(a, # second parameter\n b): pass",
  "def π(δ): pass",
  "def unfinished(a,",
])("Python headers match the editor parser for %s", code => {
  expect(scanDefinitions(code, true)).toEqual(scanDefinitions(code, false));
});

test.each([false, true])("the nearer of two names comes first, in either scanner (WASM: %s)", (useWasm) => {
  const code = "far = 1\nfar\nfar\n" + "\n".repeat(20) + "near = 2\nxx\n" + "\n".repeat(20) + "below = far\n";
  const word = { dialect: "python" as const, token: "xx", access: false, start: code.indexOf("xx") };
  expect(writtenNames(code, word, useWasm).written).toEqual(["near", "far", "below"]);
});
