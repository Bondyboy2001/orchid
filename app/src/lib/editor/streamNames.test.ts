import { expect, test } from "vitest";
import { highlightNow, loadLanguage } from "../agent/highlight";
import { codeHighlight } from "./theme";

/** Each piece of `code` with the colour variable it's given. */
async function colours(code: string, language: string): Promise<Record<string, string>> {
  await loadLanguage(language);
  const rules = new Map<string, string>([["cm-keyword", "keyword"], ["cm-number", "number"], ["cm-type", "type"]]);
  for (const rule of codeHighlight.module?.getRules().split("\n") ?? []) {
    const m = /^\.(\S+) \{[^}]*color: var\(--code-([a-z]+)/.exec(rule);
    if (m) rules.set(m[1], m[2]);
  }
  const out: Record<string, string> = {};
  for (const { text, cls } of highlightNow(code, language)!.flat()) {
    const own = cls.split(" ").map((c) => rules.get(c)).filter(Boolean);
    if (own.length) out[text.trim()] = own.at(-1)!;
  }
  return out;
}

test.each([
  ["csharp", "class Foo { static void Main() { Run(MAX_SIZE); } }", { Foo: "type", void: "keyword", Main: "function", Run: "function", MAX_SIZE: "type" }],
  ["kotlin", "fun go(): Int { return Point(1) }", { go: "function", Point: "type" }],
  ["ruby", "def greet(name)\n  Foo.new\nend", { greet: "function", Foo: "type" }],
  ["julia", "function f(x)\n  sin(x)\nend", { f: "function", sin: "function" }],
  ["sh", "x=1\necho $x", { echo: "function", $x: "type" }],
  ["toml", "[owner]\nname = \"x\"", { '"x"': "string" }],
  ["haskell", "f (x) = x", {}],
])("%s: names are told by their spelling and what follows", async (language, code, wanted) => {
  expect(await colours(code, language)).toMatchObject(wanted);
});

test("a name that isn't called is left plain", async () => {
  expect(await colours("var foo = bar;", "csharp")).not.toHaveProperty("bar");
  expect(await colours("f (x) = x", "haskell")).not.toHaveProperty("f");
});

test("C, TypeScript, JSON, YAML and CSS are coloured as Cursor colours them", async () => {
  expect(await colours("#include <a>\nint f(void) { return 1; }", "c")).toMatchObject({ "#include": "keyword", int: "keyword", f: "function" });
  expect(await colours("const n: number = obj.x; new Map();", "ts")).toMatchObject({ n: "type", number: "keyword", Map: "function" });
  expect(await colours("let m: Thing;", "ts")).toMatchObject({ Thing: "type" });
  expect(await colours('{"key": true}', "json")).toMatchObject({ '"key"': "tag", true: "type" });
  expect(await colours("key: some text\non: true\nn: 3", "yaml")).toMatchObject({ key: "tag", "some text": "string", true: "type", 3: "number" });
  expect(await colours("a { color: red }", "css")).toMatchObject({ color: "attribute" });
  expect(await colours("<style>a { color: red }</style>", "html")).toMatchObject({ style: "tag", color: "attribute" });
});
