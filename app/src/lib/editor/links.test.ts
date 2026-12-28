import { CompletionContext, type CompletionResult, insertCompletionText } from "@codemirror/autocomplete";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { beforeEach, describe, expect, test } from "vitest";
import { MockBackend } from "../ipc/mock";
import { headingCompletion, hoverLinks, type LinkHover, linkAt, tagCompletion, wikilinkCompletion } from "./links";
import { subpathLine } from "../state/navigation";
import { obsidian } from "./syntax";
import { parsed } from "./testing";

const stateOf = (doc: string, cursor = doc.length) =>
  parsed(
    EditorState.create({
      doc,
      selection: { anchor: cursor },
      extensions: [markdown({ base: markdownLanguage, extensions: obsidian })],
    }),
  );

/** Text and cursor after choosing option `label` of `r` (a string `apply`),
 *  as CodeMirror applies it: over `r.from` to `r.to` (or the cursor). */
function chosen(state: EditorState, r: CompletionResult, label: string): [string, number] {
  const option = r.options.find((o) => o.label === label)!;
  const next = state.update(insertCompletionText(state, option.apply as string, r.from, r.to ?? state.selection.main.head)).state;
  return [next.doc.toString(), next.selection.main.head];
}

describe("linkAt", () => {
  test.each([
    ["see [[Note#Head|alias]] x", 8, { kind: "wiki", target: "Note#Head" }],
    ["![[pic.png]]", 4, { kind: "embed", target: "pic.png" }],
    ["[site](https://e.com/a)", 2, { kind: "url", target: "https://e.com/a" }],
    // Markdown hrefs as written: decoded after the `#` split (splitLink).
    ["[note](other%20note.md)", 2, { kind: "markdown", target: "other%20note.md" }],
    ["[c](C%23%20notes.md)", 2, { kind: "markdown", target: "C%23%20notes.md" }],
    ["[t](Note.md#Heading)", 2, { kind: "markdown", target: "Note.md#Heading" }],
    ["[note](<My Note.md>)", 2, { kind: "markdown", target: "My Note.md" }],
    ["see [[Note]]", 12, { kind: "wiki", target: "Note" }], // cursor just after ]]
    ["[[Note]] after", 0, { kind: "wiki", target: "Note" }], // cursor just before [[
    ["plain text", 3, null],
    // A tag (nested, a trailing `/` dropped), never in code, a URL or a number.
    ["see #maths/linear here", 7, { kind: "tag", target: "maths/linear" }],
    ["#revision", 9, { kind: "tag", target: "revision" }],
    ["#todo/ x", 2, { kind: "tag", target: "todo" }],
    ["a`#code` b", 3, null],
    ["see https://e.com/#frag", 20, { kind: "url", target: "https://e.com/#frag" }],
    ["see <https://e.com/b>", 10, { kind: "url", target: "https://e.com/b" }],
    ["#2024 plan", 2, null],
    ["mid#word", 4, null],
  ])("%s @%d", (doc, pos, expected) => {
    expect(linkAt(stateOf(doc), pos)).toEqual(expected);
  });
});

describe("wikilink completion", () => {
  let backend: MockBackend;
  beforeEach(async () => {
    backend = new MockBackend({ "Ideas.md": "", "Projects/Idea Board.md": "", "Other/Ideas.md": "", "pic.png": "" });
    await backend.openVault("/v");
  });
  const notes = () => ["Ideas.md", "Projects/Idea Board.md", "Other/Ideas.md"];

  async function complete(doc: string) {
    const state = stateOf(doc);
    const source = wikilinkCompletion(backend, notes, () => "Home.md");
    return (await source(new CompletionContext(state, doc.length, false))) as CompletionResult | null;
  }

  test("only after [[", async () => {
    expect(await complete("no link here")).toBeNull();
  });

  test("offers matching notes; ambiguous names insert their path", async () => {
    const r = (await complete("see [[Idea"))!;
    expect(r.from).toBe(6);
    const options = r.options.map((o) => [o.label, o.detail, o.apply]);
    expect(options).toContainEqual(["Idea Board", undefined, "Idea Board]]"]); // unique: bare name
    expect(options).toContainEqual(["Ideas", undefined, "Ideas]]"]);
    expect(options).toContainEqual(["Ideas", undefined, "Other/Ideas]]"]);
  });

  test("with the ]] there already, adds none and moves the cursor past it", async () => {
    const state = stateOf("see [[Idea]] then", 10);
    const source = wikilinkCompletion(backend, notes, () => "Home.md");
    const r = (await source(new CompletionContext(state, 10, false))) as CompletionResult;
    expect(chosen(state, r, "Ideas")).toEqual(["see [[Ideas]] then", 13]);
  });

  test("a note matched by its name and an alias is offered once", async () => {
    backend = new MockBackend({ "Ideas.md": "---\naliases: [Ideas list]\n---\n", "Other.md": "" });
    await backend.openVault("/v");
    const state = stateOf("[[Ideas");
    const source = wikilinkCompletion(backend, () => ["Ideas.md", "Other.md"], () => "Home.md");
    const r = (await source(new CompletionContext(state, state.doc.length, false))) as CompletionResult;
    expect(r.options.map((o) => o.label)).toEqual(["Ideas"]);
  });

  test("a note found by its folder is labelled with its folders", async () => {
    backend = new MockBackend({ "apps/Admiral Money/Notes.md": "", "Admiral.md": "" });
    await backend.openVault("/v");
    const source = wikilinkCompletion(backend, () => ["apps/Admiral Money/Notes.md", "Admiral.md"], () => "Home.md");
    const labels = async (doc: string) => {
      const r = (await source(new CompletionContext(stateOf(doc), doc.length, false))) as CompletionResult;
      return r.options.map((o) => [o.label, o.apply]);
    };
    expect(await labels("[[admiral")).toEqual([
      ["Admiral", "Admiral]]"],
      ["apps/Admiral Money/Notes", "Notes]]"],
    ]);
    expect(await labels("[[notes")).toEqual([["Notes", "Notes]]"]]);
  });

  test("note names are gathered again only when files change", async () => {
    let listed = 0;
    let all = ["Ideas.md", "Projects/Idea Board.md"];
    let version = 1;
    const source = wikilinkCompletion(backend, () => (listed++, all), () => "Home.md", () => version);
    const apply = async (doc: string) => {
      const state = stateOf(doc);
      const r = (await source(new CompletionContext(state, doc.length, false))) as CompletionResult;
      return r.options.map((o) => o.apply);
    };
    expect(await apply("[[Idea")).toContain("Ideas]]");
    await apply("[[Ideas");
    expect(listed).toBe(1);
    all = [...all, "Other/Ideas.md"]; // another note with the same name came
    version++;
    expect(await apply("[[Ideas")).toContain("Other/Ideas]]");
    expect(listed).toBe(2);
  });

  test("empty query lists notes", async () => {
    const r = (await complete("[["))!;
    expect(r.options.map((o) => o.label)).toEqual(["Idea Board", "Ideas", "Ideas"]);
  });

  test("empty query lists the notes opened last first, not this one, then the rest by name", async () => {
    const recent = () => ["Home.md", "Other/Ideas.md", "pic.png", "Gone.md"];
    const source = wikilinkCompletion(backend, notes, () => "Home.md", undefined, recent);
    const r = (await source(new CompletionContext(stateOf("[["), 2, false))) as CompletionResult;
    expect(r.options.map((o) => o.apply)).toEqual(["Other/Ideas]]", "Idea Board]]", "Ideas]]"]);
  });
});

describe("heading completion", () => {
  let backend: MockBackend;
  beforeEach(async () => {
    backend = new MockBackend({
      "Plan.md": "---\ntitle: x\n---\n# Plan\n\n## Weekly goals ##\n```\n# not a heading\n```\n## Goals | done\n### C# tips\nA paragraph ^para-1\n",
      "Home.md": "",
      "pic.png": "",
    });
    await backend.openVault("/v");
  });

  async function complete(doc: string, openText?: (path: string) => string | null) {
    const state = stateOf(doc);
    const source = headingCompletion(backend, () => "Home.md", openText);
    return (await source(new CompletionContext(state, doc.length, false))) as CompletionResult | null;
  }

  test("only after [[Note#", async () => {
    expect(await complete("[[Plan")).toBeNull();
    expect(await complete("#Plan")).toBeNull();
  });

  test("offers the note's headings, inserted as written", async () => {
    const r = (await complete("see [[plan#"))!;
    expect(r.from).toBe(11);
    expect(r.options.map((o) => [o.label, o.apply])).toEqual([
      ["Plan", "Plan]]"],
      ["Weekly goals", "Weekly goals]]"],
      ["Goals | done", "Goals done]]"],
      ["C# tips", "C# tips]]"],
    ]);
  });

  test("matches each word as a substring, never scattered letters", async () => {
    expect((await complete("[[Plan#goals wee"))!.options.map((o) => o.label)).toEqual(["Weekly goals"]);
    expect((await complete("[[Plan#wkly"))!.options).toEqual([]);
  });

  test("[[# completes the note being edited, from the editor's text", async () => {
    const r = (await complete("# Top\n## Second\nsee [[#sec"))!;
    expect(r.options.map((o) => o.label)).toEqual(["Second"]);
  });

  test("an open note's unsaved text wins over the saved file", async () => {
    const r = (await complete("[[Plan#", (p) => (p === "Plan.md" ? "# Fresh\n" : null)))!;
    expect(r.options.map((o) => o.label)).toEqual(["Fresh"]);
  });

  test("with the ]] there already, a heading or block id moves the cursor past it", async () => {
    for (const [doc, label, done] of [
      ["[[Plan#Week]]", "Weekly goals", "[[Plan#Weekly goals]]"],
      ["[[Plan#^pa]]", "^para-1", "[[Plan#^para-1]]"],
    ]) {
      const state = stateOf(doc, doc.length - 2);
      const source = headingCompletion(backend, () => "Home.md");
      const r = (await source(new CompletionContext(state, doc.length - 2, false))) as CompletionResult;
      expect(chosen(state, r, label)).toEqual([done, done.length]);
    }
  });

  test("[[Note#^ offers block ids", async () => {
    const r = (await complete("[[Plan#^pa"))!;
    expect(r.from).toBe(7);
    expect(r.options.map((o) => [o.label, o.apply])).toEqual([["^para-1", "^para-1]]"]]);
  });

  test("every heading offered is found again by following the link", async () => {
    const text =
      "---\ntags: [x]\n---\n# Plan\n## Notes on [[Topic]] | more\nSetext Title\n============\n   ### Indented\n> ## Quoted **bold**\n- ## In a list\n```\n## In code\n```\n## Closing ##\n";
    backend = new MockBackend({ "Plan.md": text, "Home.md": "" });
    await backend.openVault("/v");
    const r = (await complete("[[Plan#"))!;
    expect(r.options.map((o) => o.label)).toEqual(["Plan", "Notes on [[Topic]] | more", "Setext Title", "Indented", "Quoted bold", "In a list", "Closing"]);
    const subpaths = r.options.map((o) => (o.apply as string).replace(/\]\]$/, ""));
    expect(subpaths.map((sub) => subpathLine(text, sub))).toEqual([3, 4, 5, 7, 8, 9, 13]);
    expect(subpathLine(text, "In code")).toBeNull();
  });

  test("a note named by its folder path, or the one beside this note", async () => {
    backend = new MockBackend({
      "Home.md": "",
      "Projects/Plan.md": "# Project plan\n",
      "Archive/Plan.md": "# Old plan\n",
      "Archive/Here.md": "",
    });
    await backend.openVault("/v");
    const source = headingCompletion(backend, () => "Archive/Here.md");
    const labels = async (doc: string) =>
      ((await source(new CompletionContext(stateOf(doc), doc.length, false))) as CompletionResult).options.map((o) => o.label);
    expect(await labels("[[Projects/Plan#")).toEqual(["Project plan"]);
    expect(await labels("[[Plan#")).toEqual(["Old plan"]);
  });

  test("nothing for a missing note or one that isn't a note", async () => {
    expect(await complete("[[Nope#")).toBeNull();
    expect(await complete("[[pic.png#")).toBeNull();
  });
});

describe("tag completion", () => {
  let backend: MockBackend;
  beforeEach(async () => {
    backend = new MockBackend({
      "a.md": "#project #project/alpha #idea",
      "b.md": "#project #reading",
      "c.md": "#project/alpha",
    });
    await backend.openVault("/v");
  });

  /** `|` marks the cursor (the end without one). */
  async function complete(doc: string, version?: () => number) {
    const at = doc.includes("|") ? doc.indexOf("|") : doc.length;
    doc = doc.replace("|", "");
    const source = tagCompletion(backend, version);
    return (await source(new CompletionContext(stateOf(doc, at), at, false))) as CompletionResult | null;
  }
  const labels = async (doc: string) => (await complete(doc))?.options.map((o) => o.label) ?? null;

  test("completes #tag in body text, most used first, matching a substring", async () => {
    const r = (await complete("some text #pro"))!;
    expect(r.from).toBe(10);
    expect(r.options.map((o) => [o.label, o.apply])).toEqual([
      ["#project", "#project"],
      ["#project/alpha", "#project/alpha"],
    ]);
    expect(await labels("#alp")).toEqual(["#project/alpha"]);
    expect(await labels("x #ead")).toEqual(["#reading"]);
    expect(await labels("x #pjt")).toEqual([]);
  });

  test("not for headings, ## or a # inside a word", async () => {
    expect(await complete("# ")).toBeNull();
    expect(await complete("## Pro")).toBeNull();
    expect(await complete("##pro")).toBeNull();
    expect(await complete("x #")).toBeNull();
    expect(await complete("C#pro")).toBeNull();
  });

  test("not in code, links, URLs, math or frontmatter", async () => {
    expect(await complete("`#pro|`")).toBeNull();
    expect(await complete("```\n#pro")).toBeNull();
    expect(await complete("[[Note #pro|]]")).toBeNull();
    expect(await complete("see https://e.com/#pro")).toBeNull();
    expect(await complete("$x #pro|$")).toBeNull();
    expect(await complete("---\ntags: #pro|\n---\nbody")).toBeNull();
    expect(await complete("---\ntitle: x\n---\n#pro")).not.toBeNull();
  });

  test("not inside a code span, math or link not closed yet, nor for #123", async () => {
    expect(await complete("$x #pro")).toBeNull();
    expect(await complete("`x #pro")).toBeNull();
    expect(await complete("[text #pro")).toBeNull();
    expect(await complete("[[Note #pro")).toBeNull();
    expect(await complete("x #123")).toBeNull();
    expect(await complete("costs \\$5 [done] `a` $y$ #pro")).not.toBeNull();
    expect(await complete("x #2024-review")).not.toBeNull();
  });

  test("tags are fetched once per tag typed, and again when the vault changes", async () => {
    let fetched = 0;
    const tags = backend.tags.bind(backend);
    backend.tags = () => (fetched++, tags());
    let version = 1;
    const source = tagCompletion(backend, () => version);
    const run = (doc: string) => source(new CompletionContext(stateOf(doc), doc.length, false));
    await run("x #p");
    await run("x #pr");
    await run("x #pro");
    expect(fetched).toBe(1);
    await run("x #pro #i");
    expect(fetched).toBe(2);
    version++;
    await run("x #pro #id");
    expect(fetched).toBe(3);
  });
});

describe("hoverLinks", () => {
  function mount(doc = "see [[Note]]", enabled = () => true) {
    const events: (LinkHover | null)[] = [];
    const parent = document.createElement("div");
    document.body.append(parent);
    const view = new EditorView({
      state: EditorState.create({
        doc,
        extensions: [
          markdown({ base: markdownLanguage, extensions: obsidian }),
          hoverLinks((hover) => events.push(hover), enabled),
        ],
      }),
      parent,
    });
    const img = document.createElement("img");
    img.className = "cm-embed-img";
    img.dataset.target = "figure.png";
    view.contentDOM.append(img);
    const move = (target: EventTarget, init: MouseEventInit = {}) =>
      target.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, ...init }));
    const destroy = () => {
      view.destroy();
      parent.remove();
    };
    return { view, img, events, move, destroy };
  }

  test("only previews an embedded image while Option/Alt is held over it", () => {
    const { img, events, move, destroy } = mount();
    try {
      move(img);
      move(img, { metaKey: true, ctrlKey: true });
      expect(events).toEqual([]);

      move(img, { altKey: true });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ link: { kind: "wiki", target: "figure.png" }, image: true, immediate: true });

      window.dispatchEvent(new KeyboardEvent("keyup", { key: "Alt" }));
      expect(events).toHaveLength(2);
      expect(events[1]).toBeNull();
    } finally {
      destroy();
    }
  });

  test("opens when Option/Alt is pressed while already hovering an image, even without editor focus", () => {
    const { img, events, move, destroy } = mount();
    try {
      move(img);
      expect(events).toEqual([]);

      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Alt", altKey: true }));
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ link: { kind: "wiki", target: "figure.png" }, image: true, immediate: true });

      window.dispatchEvent(new KeyboardEvent("keyup", { key: "Alt" }));
      expect(events[1]).toBeNull();
    } finally {
      destroy();
    }
  });

  test("clears image preview when moving off the image or leaving the editor, and respects enabled()", () => {
    let on = true;
    const { view, img, events, move, destroy } = mount("plain", () => on);
    try {
      move(img, { altKey: true });
      expect(events).toHaveLength(1);

      move(view.contentDOM, { altKey: true });
      expect(events[1]).toBeNull();

      move(img, { altKey: true });
      expect(events).toHaveLength(3);
      view.contentDOM.dispatchEvent(new MouseEvent("mouseleave", { bubbles: false }));
      expect(events[3]).toBeNull();

      on = false;
      move(img, { altKey: true });
      expect(events).toHaveLength(4);
    } finally {
      destroy();
    }
  });

  test("only previews links while Option/Alt is held over them", () => {
    const { view, events, move, destroy } = mount("see [[Note]]");
    view.posAtCoords = () => 6;
    view.coordsAtPos = () => ({ left: 10, right: 40, top: 20, bottom: 36 });
    try {
      move(view.contentDOM);
      move(view.contentDOM, { metaKey: true, ctrlKey: true });
      expect(events).toEqual([]);

      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Alt", altKey: true }));
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ link: { kind: "wiki", target: "Note" }, immediate: true });
      expect(events[0]?.image).toBeUndefined();

      window.dispatchEvent(new KeyboardEvent("keyup", { key: "Alt" }));
      expect(events).toHaveLength(2);
      expect(events[1]).toBeNull();

      move(view.contentDOM, { altKey: true });
      expect(events).toHaveLength(3);
      expect(events[2]).toMatchObject({ link: { kind: "wiki", target: "Note" }, immediate: true });
    } finally {
      destroy();
    }
  });
});
