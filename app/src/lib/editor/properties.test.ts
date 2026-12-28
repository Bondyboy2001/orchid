import { describe, expect, test } from "vitest";
import { addEntry, type Change, listText, parseEntry, readList, readProperties, removeProperty, setValues } from "./properties";

const apply = (text: string, c: Change | null) => (c ? text.slice(0, c.from) + c.insert + text.slice(c.to) : null);
const shown = (text: string) => readProperties(text).map((p) => `${p.kind} ${p.name}=${p.values.join("|")}`);
const named = (text: string, name: string) => readProperties(text).find((p) => p.name === name)!;

const NOTE = `---
# about it
tags: [statistics, inference]
course: Statistical Inference # this term
due: 2027-01-08
url: "https://x.org/a: b"
aliases:
  - MLE
  - "Max: likelihood"

nested:
  a: 1
long: |
  two
  lines
---

Body
`;

describe("properties", () => {
  test("reads the plain ones, and only names the rest", () => {
    expect(shown(NOTE)).toEqual([
      "tags tags=statistics|inference",
      "value course=Statistical Inference",
      "value due=2027-01-08",
      "value url=https://x.org/a: b",
      "list aliases=MLE|Max: likelihood",
      "other nested=",
      "other long=",
    ]);
    expect(shown("no frontmatter\n")).toEqual([]);
    expect(shown("---\ntags: a, b #c\n---\n")).toEqual(["tags tags=a|b"]);
    expect(shown("---\ntags:\n- a\n- b/c\nx:\n---\n")).toEqual(["tags tags=a|b/c", "value x="]);
    expect(shown("---\nx: {a: 1}\ny: [[a]]\nz: &k v\nk: it's\n---\n")).toEqual(["other x=", "other y=", "other z=", "value k=it's"]);
  });

  test("a change touches only its own lines", () => {
    expect(apply(NOTE, setValues(NOTE, named(NOTE, "course"), ["Causal Inference"]))).toBe(NOTE.replace("Statistical Inference #", "Causal Inference #"));
    expect(apply(NOTE, setValues(NOTE, named(NOTE, "tags"), ["inference"]))).toBe(NOTE.replace("[statistics, inference]", "[inference]"));
    expect(apply(NOTE, setValues(NOTE, named(NOTE, "aliases"), ["MLE", "a: b"]))).toBe(NOTE.replace('"Max: likelihood"', '"a: b"'));
    expect(apply(NOTE, removeProperty(NOTE, named(NOTE, "long")))).toBe(NOTE.replace("long: |\n  two\n  lines\n", ""));
    expect(apply("---\nx:\n---\n", setValues("---\nx:\n---\n", named("---\nx:\n---\n", "x"), ["- y"]))).toBe('---\nx: "- y"\n---\n');
    expect(apply("---\r\nx: 1\r\ntags:\r\n  - a\r\n---\r\n", addEntry("---\r\nx: 1\r\ntags:\r\n  - a\r\n---\r\n", "b"))).toBe("---\r\nx: 1\r\ntags:\r\n  - a\r\n  - b\r\n---\r\n");
  });

  test("a list's values keep their commas and #s", () => {
    for (const text of ['---\nl: [a]\n---\n', "---\nl:\n  - a\n---\n"])
      for (const values of [["Smith, John", "Lee"], ["Lee", "Smith, John"], ["C #1", "a"], ["it's", 'say "hi", you'], ["[x], y", "'q'"]]) {
        const list = named(apply(text, setValues(text, named(text, "l"), values))!, "l");
        expect([list.kind, list.values]).toEqual(["list", values]);
        // Through the chip's field and back.
        expect(readList(listText(values))).toEqual(values);
      }
    expect(readList("a, b,c , ")).toEqual(["a", "b", "c", ""]);
    expect(named("---\nl: [a, b] # why\n---\n", "l").values).toEqual(["a", "b"]);
  });

  test("the last property takes the frontmatter with it", () => {
    const text = "---\ntags: [a]\n---\n\nBody\n";
    expect(apply(text, setValues(text, named(text, "tags"), []))).toBe("Body\n");
    expect(apply("---\ntags: [a]\n---", removeProperty("---\ntags: [a]\n---", named("---\ntags: [a]\n---", "tags")))).toBe("");
  });

  test("Add takes tags or `name: value`", () => {
    expect(parseEntry("#stats exam")).toEqual({ tags: ["stats", "exam"] });
    expect(parseEntry("status: to revise")).toEqual({ name: "status", value: "to revise" });
    expect(parseEntry("2024")).toBeNull();
    expect(parseEntry("  ")).toBeNull();
    expect(apply("Body\n", addEntry("Body\n", "exam"))).toBe("---\ntags: [exam]\n---\nBody\n");
    expect(apply("---\nx: 1\n---\nB", addEntry("---\nx: 1\n---\nB", "status: a, b"))).toBe("---\nx: 1\nstatus: a, b\n---\nB");
    expect(apply("---\nx: 1\n---\nB", addEntry("---\nx: 1\n---\nB", "#a"))).toBe("---\ntags: [a]\nx: 1\n---\nB");
    expect(apply("---\nx: 1\n---\nB", addEntry("---\nx: 1\n---\nB", "X: 2"))).toBe("---\nx: 2\n---\nB");
    expect(addEntry(NOTE, "Statistics")).toBeNull();
    expect(apply("---\n---\nB", addEntry("---\n---\nB", "x: 1"))).toBe("---\nx: 1\n---\nB");
  });
});
