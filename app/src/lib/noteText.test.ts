import { describe, expect, test } from "vitest";
import rawFrontmatter from "../../../crates/orchid-core/tests/fixtures/frontmatter.json?raw";
import { orchidMarkdownParser } from "./editor/syntax";
import { blockIdOf, dropBlockId, fenceReader, frontmatterEnd } from "./noteText";

const fixtures = JSON.parse(rawFrontmatter) as { name: string; text: string; body: string }[];

describe("frontmatter", () => {
  test.each(fixtures)("$name", ({ text, body }) => {
    expect(text.slice(frontmatterEnd(text))).toBe(body);
  });

  // The editor's parser sees one line ahead, so it also hides frontmatter that
  // is still being typed; where one closes, the two must agree.
  test.each(fixtures.filter((f) => f.body !== f.text && !/[\r\uFEFF]/.test(f.text)))("the editor's parser agrees: $name", ({ text, body }) => {
    const node = orchidMarkdownParser.parse(text).topNode.firstChild!;
    expect(node.name).toBe("Frontmatter");
    expect(text.slice(node.to).replace(/^[ \t]*\n?/, "")).toBe(body);
  });
});

test("fenced code ends at its own kind of fence, in quotes too", () => {
  const fenced = (lines: string[]) => lines.map(fenceReader());
  expect(fenced(["a", "```js", "~~~", "x", "```", "b"])).toEqual([false, true, true, true, true, false]);
  expect(fenced(["````", "```", "````", "b"])).toEqual([true, true, true, false]);
  expect(fenced(["> ~~~", "> x", "> ~~~", "> b"])).toEqual([true, true, true, false]);
});

test("a block id ends its line, after a space or alone", () => {
  expect(blockIdOf("text ^a-1  ")).toEqual({ id: "a-1", from: 5 });
  expect(blockIdOf("  ^a")).toEqual({ id: "a", from: 2 });
  for (const line of ["x^a", "^a b", "a ^b_c", "a ^"]) expect(blockIdOf(line)).toBeNull();
  expect(dropBlockId("text ^a")).toBe("text");
  expect(dropBlockId("^a")).toBe("^a");
});
