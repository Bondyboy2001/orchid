// The mock's quick switcher must match like the core's (nucleo, fuzzy.rs):
// each space-separated word as a substring, smart case, paths without `.md`,
// frontmatter aliases, best match first.
import { describe, expect, test } from "vitest";
import { MockBackend } from "./mock";

async function vault() {
  const b = new MockBackend({
    "Projects/Orchid Plan.md": "",
    "Daily/2026-10-09.md": "",
    "Areas/Gardening.md": "---\naliases: [Plants, Greenhouse]\n---\nbody",
    "img/orchid.png": "",
    "Plan.md": "",
    "People later and now.md": "",
  });
  await b.openVault("/v");
  return b;
}
const paths = async (b: MockBackend, q: string) => (await b.quickSwitch(q, 10)).map((m) => m.path);

describe("MockBackend.quickSwitch", () => {
  test("a name that doesn't match is found by its folder, after every name match", async () => {
    const b = new MockBackend({
      "job stuff/README.md": "",
      "Notes/Diff tools.md": "",
      "apps/Admiral Money/Notes.md": "",
      "apps/Admiral Money/Job advert.md": "",
    });
    await b.openVault("/v");
    expect(await paths(b, "admiral")).toEqual(["apps/Admiral Money/Notes.md", "apps/Admiral Money/Job advert.md"]);
    const hits = await b.quickSwitch("admiral notes", 10);
    expect(hits.map((h) => h.path)).toEqual(["apps/Admiral Money/Notes.md"]);
    expect(hits[0].ranges[0]).toEqual([5, 6]);
    expect(await paths(b, "notes")).toEqual(["apps/Admiral Money/Notes.md", "Notes/Diff tools.md"]);
    const ff = await b.quickSwitch("ff", 10);
    expect(ff.map((h) => h.path)).toEqual(["Notes/Diff tools.md", "job stuff/README.md"]);
    expect(ff[0].ranges).toEqual([[8, 9], [9, 10]]);
    expect(await paths(b, "amrl")).toEqual([]);
    const byPath = await b.quickSwitch("stuff/read", 10);
    expect(byPath.map((h) => h.path)).toEqual(["job stuff/README.md"]);
    expect(byPath[0].ranges[0]).toEqual([4, 5]);
  });

  test("each word matches with its letters together, in any order", async () => {
    const b = await vault();
    expect(await paths(b, "Plan")).toContain("Projects/Orchid Plan.md");
    expect(await paths(b, "orpl")).toEqual([]);
    expect(await paths(b, "pl or")).toEqual(["Projects/Orchid Plan.md"]);
    expect(await paths(b, "orchid")).toEqual(expect.arrayContaining(["Projects/Orchid Plan.md", "img/orchid.png"]));
    expect(await paths(b, "orchid")).toHaveLength(2);
  });

  test("ranks exact matches first, and never scatters a word", async () => {
    const b = await vault();
    // Ties (same score) go to the shorter path; "Plants" is an alias of Gardening.
    // "People later and now" has p…l…a…n, but not "plan" together.
    expect(await paths(b, "plan")).toEqual(["Plan.md", "Areas/Gardening.md", "Projects/Orchid Plan.md"]);
  });

  test("smart case: lowercase ignores case, uppercase must match", async () => {
    const b = await vault();
    expect(await paths(b, "orchid plan")).toEqual(["Projects/Orchid Plan.md"]);
    expect(await paths(b, "PLAN")).toEqual([]);
  });

  test("searches the path without .md, and aliases", async () => {
    const b = await vault();
    expect(await paths(b, ".md")).toEqual([]);
    expect(await paths(b, "projects/orch")).toEqual(["Projects/Orchid Plan.md"]);
    expect(await paths(b, "proj/orch")).toEqual([]);
    const hits = await b.quickSwitch("greenh", 10);
    expect(hits).toEqual([expect.objectContaining({ path: "Areas/Gardening.md", alias: "Greenhouse" })]);
    expect(await b.quickSwitch("   ", 10)).toEqual([]);
    expect(await b.quickSwitch("o", 1)).toHaveLength(1);
  });
});
