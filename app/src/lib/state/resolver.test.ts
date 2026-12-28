// The same cases as the core's resolver tests (crates/orchid-core/src/links.rs).
import { describe, expect, test } from "vitest";
import raw from "../../../../crates/orchid-core/tests/fixtures/link-targets.json?raw";
import { LinkIndex, splitLink } from "./resolver";

// Shared with the core's `split_target` (crates/orchid-core/src/parse/tests.rs).
const targets = JSON.parse(raw) as { raw: string; markdown: boolean; file: string; subpath: string }[];

function index() {
  const r = new LinkIndex();
  for (const p of ["Home.md", "a/Note.md", "b/Note.md", "b/deep/Note.md", "a/Only A.md", "img/pic.png", "x/y/Target.md", "z/Target.md"]) {
    r.insert(p);
  }
  return r;
}

describe("LinkIndex.resolves", () => {
  test.each([
    // exact path, with or without .md, case-insensitive
    ["Home.md", "a/Note", false, true],
    ["Home.md", "b/deep/Note.md", false, true],
    ["Home.md", "A/NOTE", false, true],
    ["Home.md", "/a/Note", false, true],
    // by name anywhere
    ["b/x.md", "Note", false, true],
    ["Home.md", "note", false, true],
    ["Home.md", "Only A", false, true],
    // partial path matches on suffix
    ["Home.md", "deep/Note", false, true],
    ["Home.md", "y/Target", false, true],
    // attachments need their extension
    ["Home.md", "pic.png", false, true],
    ["Home.md", "pic", false, false],
    // markdown links are relative to the source folder first
    ["b/deep/x.md", "../Note.md", true, true],
    ["a/x.md", "Note.md", true, true],
    ["a/x.md", "../../escape.md", true, false],
    // so are wikilinks written as ./ or ../ paths
    ["b/deep/x.md", "../Note", false, true],
    ["img/x.md", "./pic.png", false, true],
    ["a/x.md", "../img/pic.png", false, true],
    ["a/x.md", "../../escape.md", false, false],
    // self link and unresolved
    ["a/Only A.md", "", false, true],
    ["Home.md", "Missing", false, false],
    ["Home.md", "q/Note", false, false],
  ] as const)("resolves(%s, %s, markdown %s) = %s", (from, target, markdown, want) => {
    expect(index().resolves(from, target, markdown)).toBe(want);
  });

  test("subpaths don't affect existence", () => {
    const r = index();
    expect(r.resolves("Home.md", "Note#Heading", false)).toBe(true);
    expect(r.resolves("Home.md", "Note#^block", false)).toBe(true);
    expect(r.resolves("Home.md", "#Local heading", false)).toBe(true);
    expect(r.resolves("Home.md", "Missing#Heading", false)).toBe(false);
  });

  test("Unicode forms fold together", () => {
    const r = new LinkIndex();
    r.insert("Café.md");
    expect(r.resolves("Home.md", "café", false)).toBe(true);
  });

  test("insert and remove keep it current", () => {
    const r = index();
    r.remove("a/Note.md");
    expect(r.resolves("Home.md", "Note", false)).toBe(true);
    r.remove("b/Note.md");
    r.remove("b/deep/Note.md");
    expect(r.resolves("Home.md", "Note", false)).toBe(false);
    expect(r.resolves("Home.md", "a/Note", false)).toBe(false);
    r.insert("New/Note.MD");
    expect(r.resolves("Home.md", "note", false)).toBe(true);
    r.insert("New/Note.MD"); // twice is harmless
    r.remove("New/Note.MD");
    expect(r.resolves("Home.md", "note", false)).toBe(false);
  });
});

describe("splitLink", () => {
  test.each(targets.map((t) => [t.raw, t] as const))("splits %j as the core does", (_raw, t) => {
    expect(splitLink(t.raw, t.markdown)).toEqual({ file: t.file, subpath: t.subpath });
  });

  test("resolves a Markdown href with an encoded `#` in its name", () => {
    const r = new LinkIndex();
    r.insert("C# notes.md");
    r.insert("Note.md");
    expect(r.resolves("x.md", "C%23%20notes.md", true)).toBe(true);
    expect(r.resolves("x.md", "Note.md#Heading", true)).toBe(true);
    expect(r.resolves("x.md", "C#%20notes.md", true)).toBe(false); // names `C`
  });
});
