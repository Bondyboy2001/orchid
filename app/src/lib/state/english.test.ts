import { describe, expect, test, vi } from "vitest";
import { openApp } from "../test-utils";

const files = { "a.lean": "theorem one : 1 = 1", "b.lean": "error", "Home.md": "" };

describe("A Lean file in English", () => {
  test("is read beside the file, again once it changes, and closed", async () => {
    const { app, backend } = await openApp(files);
    const read = vi.spyOn(backend, "leanInEnglish");
    app.open("a.lean");
    await app.toggleEnglish("a.lean");
    const { english } = app.runs;
    await vi.waitFor(() => expect(english.get("a.lean")?.text?.text).toContain("**one**"));

    const { hash, text: first } = english.get("a.lean")!;
    english.read("a.lean", hash);
    expect(read).toHaveBeenCalledTimes(1);
    english.read("a.lean", "newer");
    expect(read).toHaveBeenCalledTimes(2);
    // The last text stays until the new one is in, and identical output keeps
    // its reference so Markdown/KaTeX isn't re-rendered for comment edits.
    expect(english.get("a.lean")?.text).toBe(first);
    await vi.waitFor(() => expect(english.get("a.lean")?.running).toBe(false));
    expect(english.get("a.lean")?.text).toBe(first);

    await app.toggleEnglish("a.lean");
    expect(english.get("a.lean")).toBeNull();
  });

  test("serves a fresh disk-cached translation without re-running Lean, and re-reads after an edit", async () => {
    const { app, backend } = await openApp(files);
    vi.spyOn(backend, "savedLeanEnglish").mockResolvedValue({ errors: [], text: "saved" });
    const read = vi.spyOn(backend, "leanInEnglish").mockResolvedValue({ errors: [], text: "read" });
    const { english } = app.runs;
    app.open("a.lean");
    await app.toggleEnglish("a.lean");
    await vi.waitFor(() => expect(english.get("a.lean")?.running).toBe(false));
    expect(english.get("a.lean")?.text?.text).toBe("saved");
    expect(read).not.toHaveBeenCalled();

    // After an edit (new hash), Lean runs to produce the updated translation.
    english.read("a.lean", "edited");
    await vi.waitFor(() => expect(english.get("a.lean")?.text?.text).toBe("read"));
    expect(read).toHaveBeenCalledTimes(1);
    expect(app.englishShown.get("a.lean")).toBe(true);
    await app.toggleEnglish("a.lean");
    expect(app.englishShown.get("a.lean")).toBe(false);
  });

  test("shows a stale cache entry immediately while refreshing after a translator upgrade", async () => {
    const { app, backend } = await openApp(files);
    let done = (_: { errors: []; text: string }) => {};
    vi.spyOn(backend, "savedLeanEnglish").mockResolvedValue({ errors: [], text: "old-format", stale: true });
    vi.spyOn(backend, "leanInEnglish").mockImplementation(() => new Promise((resolve) => { done = resolve; }));
    const { english } = app.runs;
    app.open("a.lean");
    await app.toggleEnglish("a.lean");
    await vi.waitFor(() => expect(english.get("a.lean")?.text?.text).toBe("old-format"));
    expect(english.get("a.lean")).toMatchObject({ running: true, old: true });
    done({ errors: [], text: "new-format" });
    await vi.waitFor(() => expect(english.get("a.lean")?.text?.text).toBe("new-format"));
    expect(english.get("a.lean")?.running).toBe(false);
  });

  test("an older reading never replaces a newer one, and is stopped", async () => {
    const { app, backend } = await openApp(files);
    const ends: ((name: string) => void)[] = [];
    vi.spyOn(backend, "leanInEnglish").mockImplementation(() => new Promise((resolve) => {
      ends.push((name) => resolve({ errors: [], text: name }));
    }));
    const stop = vi.spyOn(backend, "stopRun");
    const { english } = app.runs;
    english.read("a.lean", "1");
    await vi.waitFor(() => expect(ends).toHaveLength(1));
    english.read("a.lean", "2");
    expect(stop).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(ends).toHaveLength(2));
    ends[1]!("new");
    ends[0]!("old");
    await vi.waitFor(() => expect(english.get("a.lean")?.running).toBe(false));
    expect(english.get("a.lean")?.text?.text).toBe("new");
    english.renamed("a.lean", "c.lean");
    expect(english.get("c.lean")).not.toBeNull();
    english.release(new Set());
    expect(english.get("c.lean")).toBeNull();
  });
});
