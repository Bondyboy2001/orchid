import { describe, expect, test, vi } from "vitest";
import { MockBackend } from "../ipc/mock";
import type { Backend, SearchHit } from "../ipc";
import { SearchPanel, searchable } from "./panels.svelte";

describe("SearchPanel", () => {
  test("streams hits for the latest query only", async () => {
    const backend = new MockBackend({ "a.md": "orchid garden", "b.md": "orchid river", "c.md": "nothing" });
    await backend.openVault("/v");
    const panel = new SearchPanel(backend);
    await panel.run("orchid");
    expect(panel.hits.map((h) => h.path).sort()).toEqual(["a.md", "b.md"]);
    expect(panel.running).toBe(false);
    await panel.run("r");
    expect(panel.hits).toEqual([]); // too short to search
  });
});

test("the PDFs filter goes when a search finds none, whose tab isn't there to leave", async () => {
  const backend = new MockBackend({ "a.md": "zebra" });
  await backend.openVault("/v");
  const panel = new SearchPanel(backend);
  panel.scope = "pdfs";
  await panel.run("zebra");
  expect(panel.scope).toBe("all");
});

describe("SearchPanel options", () => {
  test("match case, whole word and regex scan the notes and rerun on toggle", async () => {
    const backend = new MockBackend({ "a.md": "Cell one\ncell two", "b.md": "Cell Cell Cell", "c.md": "cells" });
    await backend.openVault("/v");
    const panel = new SearchPanel(backend);
    await panel.run("Cell");
    panel.toggle("matchCase");
    await vi.waitFor(() => expect(panel.hits.map((h) => h.path)).toEqual(["b.md", "a.md"]));
    panel.toggle("matchCase");
    panel.toggle("wholeWord");
    await panel.run("cell");
    expect(panel.hits.map((h) => [h.path, h.snippet])).toEqual([
      ["b.md", "\u0002Cell\u0003 \u0002Cell\u0003 \u0002Cell\u0003"],
      ["a.md", "\u0002Cell\u0003 one"],
    ]);
    panel.toggle("wholeWord");
    panel.toggle("regex");
    await panel.run("c");
    expect(panel.hits).toHaveLength(3); // one letter is enough with an option on
    await panel.run("(");
    expect(panel.error).toBe("Invalid regex");
  });
});

describe("searchable", () => {
  test("plain words need two letters; tag filters can be one", () => {
    for (const q of ["ab", "a b", "#a", "tag:a", "tag:#a", "#a/b", "TAG:x words"]) expect(searchable(q), q).toBe(true);
    for (const q of ["", "a", " a ", "#", "#1", "!"]) expect(searchable(q), q).toBe(false);
  });
});

/** A backend whose search hands out hits when the test says so. */
function streaming() {
  const calls: { onHit: (hit: SearchHit) => void; finish: () => void }[] = [];
  const backend = {
    search: (_q: string, _limit: number, onHit: (hit: SearchHit) => void) =>
      new Promise<number>((resolve) => calls.push({ onHit, finish: () => resolve(0) })),
  } as unknown as Backend;
  const hit = (path: string): SearchHit => ({ path, snippet: "", line: 0, more: [] });
  /** Send a hit to the latest search (or search number `call`). */
  const send = (path: string, call = calls.length - 1) => calls[call].onHit(hit(path));
  return { backend, send, finish: () => calls.at(-1)!.finish() };
}

describe("SearchPanel batching", () => {
  test("the first hit shows at once; later ones once per frame", async () => {
    const s = streaming();
    const frames: (() => void)[] = [];
    const panel = new SearchPanel(s.backend, { frame: (f) => frames.push(f) });
    const done = panel.run("orchid");
    s.send("a.md");
    expect(panel.hits.map((h) => h.path)).toEqual(["a.md"]);
    s.send("b.md");
    s.send("c.md");
    expect(panel.hits).toHaveLength(1);
    expect(frames).toHaveLength(1); // one frame asked for, however many hits
    frames.shift()!();
    expect(panel.hits.map((h) => h.path)).toEqual(["a.md", "b.md", "c.md"]);
    s.send("d.md");
    s.finish();
    await done;
    expect(panel.hits.map((h) => h.path)).toEqual(["a.md", "b.md", "c.md", "d.md"]); // the rest when done
    expect(panel.running).toBe(false);
    for (const f of frames) f(); // a late frame adds nothing twice
    expect(panel.hits).toHaveLength(4);
  });

  test("a newer search drops the older one's buffered hits", async () => {
    const s = streaming();
    const frames: (() => void)[] = [];
    const panel = new SearchPanel(s.backend, { frame: (f) => frames.push(f) });
    void panel.run("orchid");
    s.send("old1.md");
    s.send("old2.md");
    void panel.run("river");
    s.send("old3.md", 0);
    for (const f of frames) f();
    expect(panel.hits.map((h) => h.path)).toEqual(["old1.md"]); // listed till the new one answers
  });

  test("a new search's hits replace the last one's on the next frame, or when nothing is found", async () => {
    const s = streaming();
    const frames: (() => void)[] = [];
    const panel = new SearchPanel(s.backend, { frame: (f) => frames.push(f) });
    const search = async (query: string, ...paths: string[]) => {
      const done = panel.run(query);
      for (const path of paths) s.send(path);
      return { shown: () => panel.hits.map((h) => h.path), end: () => (s.finish(), done) };
    };
    await (await search("orchid", "a.md", "b.md")).end();
    const next = await search("orchids", "b.md", "c.md");
    expect(next.shown()).toEqual(["a.md", "b.md"]);
    for (const f of frames.splice(0)) f();
    expect(next.shown()).toEqual(["b.md", "c.md"]);
    await next.end();
    const none = await search("orchidz");
    expect(none.shown()).toEqual(["b.md", "c.md"]);
    await none.end();
    expect(none.shown()).toEqual([]);
    await (await search("orchid", "a.md")).end();
    await panel.run("o"); // too short to search
    expect(panel.hits).toEqual([]);
  });
});

describe("search results follow the vault", () => {
  test("renamed notes are renamed in the results; deleted ones leave", async () => {
    const backend = new MockBackend({ "a.md": "orchid", "f/b.md": "orchid", "c.md": "orchid" });
    await backend.openVault("/v");
    const panel = new SearchPanel(backend);
    await panel.run("orchid");
    panel.changed({ type: "renamed", from: "a.md", to: "z.md" });
    panel.changed({ type: "renamed", from: "f", to: "g" });
    panel.changed({ type: "removed", path: "c.md" });
    expect(panel.hits.map((h) => h.path)).toEqual(["z.md", "g/b.md"]);
  });
});

