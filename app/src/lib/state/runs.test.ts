import { describe, expect, test, vi } from "vitest";
import { BackendError } from "../ipc";
import { openApp } from "../test-utils";

const files = {
  "code/hello.py": "hello\nworld",
  "code/fail.sh": "before\nexit 3",
  "code/slow.js": "started\nwait",
  "code/a.lua": "print(1)",
  "anim/scenes.py": "from manim import *\nclass A(Scene): pass",
  "site/index.html": "<p>Hi</p>",
  "Home.md": "",
  "data.json": "{}",
};

describe("Run file", () => {
  test.each(["js", "rs", "cpp", "go", "kt", "swift", "ml", "java", "scala", "cs", "lean", "hs", "zig", "c"])("compile .%s without running it", async (ext) => {
    const path = `code/test.${ext}`;
    const { app, backend } = await openApp({ ...files, [path]: "wait" });
    app.open(path);
    await app.runCommand("compile-file");
    const run = app.runs.get(path)!;
    await vi.waitFor(() => expect(run.exit?.code).toBe(0));
    expect(run.kind).toBe("compile");
    expect(run.output).toEqual([{ kind: "command", text: `compile test.${ext}` }]);
    expect(backend.runs).toEqual([]);
    app.open("code/hello.py");
    await app.runCommand("compile-file");
    expect(app.runs.get("code/hello.py")).toBeNull();
  });

  test("⌘R runs the active file and collects its output by stream", async () => {
    const { app, backend } = await openApp(files);
    app.open("code/hello.py");
    await app.runCommand("run-file");
    const run = app.runs.get("code/hello.py")!;
    await vi.waitFor(() => expect(run.running).toBe(false));
    expect(run.kind).toBe("program");
    expect(run.output).toEqual([
      { kind: "command", text: "run hello.py" },
      { kind: "stdout", text: "hello\nworld\n" },
    ]);
    expect(run.exit).toMatchObject({ code: 0, stopped: false });
    expect(backend.runs).toEqual(["code/hello.py"]);

    app.open("code/fail.sh");
    await app.runCommand("run-file");
    const failed = app.runs.get("code/fail.sh")!;
    await vi.waitFor(() => expect(failed.exit?.code).toBe(3));
    expect(failed.output.at(-1)).toEqual({ kind: "stderr", text: "exit 3\n" });
  });

  test("a manim file renders as a preview, keeping the last render up while it renders again", async () => {
    const { app } = await openApp(files);
    app.open("anim/scenes.py");
    await app.docs.get("anim/scenes.py").load();
    await app.runCommand("run-file");
    const run = app.runs.get("anim/scenes.py")!;
    expect(run.kind).toBe("scene");
    await vi.waitFor(() => expect(run.running).toBe(false));
    expect(run.media).toHaveLength(1);
    expect(run.media[0].mime).toBe("image/png");
    expect(run.media[0].path).toBe("/cache/run/media/scenes.py.png");
    expect(run.output.map((p) => p.kind)).not.toContain("media");

    // Rendering again (until stopped here): the last render stays up.
    app.docs.edit("anim/scenes.py", () => "from manim import *\nwait");
    await app.runCommand("run-file");
    const again = app.runs.get("anim/scenes.py")!;
    expect(again).not.toBe(run);
    expect(again.running).toBe(true);
    expect(again.media).toEqual(run.media);

    // Changed on disk meanwhile: it waits for the render, then one caller gets it.
    const hash = app.docs.get("anim/scenes.py").baseHash;
    expect(app.runs.stale("anim/scenes.py", "other")).toBe(false);
    app.runs.stop("anim/scenes.py");
    await vi.waitFor(() => expect(again.running).toBe(false));
    // It rendered nothing of its own, so the old render is gone.
    expect(again.media).toEqual([]);
    expect(app.runs.stale("anim/scenes.py", hash)).toBe(false);
    expect(app.runs.stale("anim/scenes.py", "other")).toBe(true);
    expect(app.runs.stale("anim/scenes.py", "other")).toBe(false);
  });

  test("saves the file first, and refuses if that fails", async () => {
    const { app, backend } = await openApp(files);
    app.open("code/hello.py");
    const doc = app.docs.get("code/hello.py");
    await doc.load();
    app.docs.edit("code/hello.py", () => "edited");
    await app.runCommand("run-file");
    const run = app.runs.get("code/hello.py")!;
    await vi.waitFor(() => expect(run.running).toBe(false));
    expect(run.output[1]).toEqual({ kind: "stdout", text: "edited\n" });

    backend.failWrites = true;
    app.docs.edit("code/hello.py", () => "unsaved");
    await app.runCommand("run-file");
    expect(app.ui.notice?.text).toBe("“hello.py” couldn't be saved, so it wasn't run");
    expect(backend.runs).toHaveLength(1);
  });

  test("Stop ends a run; running again replaces the output", async () => {
    const { app } = await openApp(files);
    app.open("code/slow.js");
    await app.runCommand("run-file");
    const run = app.runs.get("code/slow.js")!;
    await vi.waitFor(() => expect(run.output).toHaveLength(2));
    expect(run.running).toBe(true);
    app.runs.stop("code/slow.js");
    await vi.waitFor(() => expect(run.running).toBe(false));
    expect(run.exit).toMatchObject({ code: null, stopped: true });
    await app.runCommand("run-file");
    expect(app.runs.get("code/slow.js")).not.toBe(run);
  });

  test("files that aren't programs (notes, data, HTML) run nothing, quietly", async () => {
    const { app, backend } = await openApp(files);
    for (const path of ["Home.md", "data.json", "site/index.html"]) {
      app.open(path);
      await app.runCommand("run-file");
      expect(app.ui.notice).toBeNull();
      expect(app.runs.get(path)).toBeNull();
    }
    expect(backend.runs).toEqual([]);
  });

  test("a file with no program installed shows why in its panel", async () => {
    const { app, backend } = await openApp(files);
    vi.spyOn(backend, "runFile").mockRejectedValueOnce(
      new BackendError({ kind: "cantRun", message: "“lua” isn't installed (looked in your shell's PATH)." }),
    );
    app.open("code/a.lua");
    await app.runCommand("run-file");
    const run = app.runs.get("code/a.lua")!;
    await vi.waitFor(() => expect(run.error).toBe("Can't run this file: “lua” isn't installed (looked in your shell's PATH)."));
  });

  test("closing the tab or the vault stops the run; renames carry the panel", async () => {
    const { app, backend } = await openApp(files);
    const stop = vi.spyOn(backend, "stopRun");
    app.open("code/slow.js");
    await app.runCommand("run-file");
    await vi.waitFor(() => expect(app.runs.get("code/slow.js")?.running).toBe(true));
    await app.rename("code/slow.js", "slower.js");
    expect(app.runs.get("code/slow.js")).toBeNull();
    const run = app.runs.get("code/slower.js")!;
    expect(run.running).toBe(true);
    await app.runCommand("close-tab");
    expect(app.runs.get("code/slower.js")).toBeNull();
    expect(stop).toHaveBeenCalledWith(run.id);
    await vi.waitFor(() => expect(run.running).toBe(false));

    app.open("code/slower.js");
    await app.runCommand("run-file");
    const again = app.runs.get("code/slower.js")!;
    await vi.waitFor(() => expect(again.running).toBe(true));
    await app.closeVault();
    expect(stop).toHaveBeenCalledWith(again.id);
  });

  test("opening a Typst file has the backend find its fonts, once", async () => {
    const { app, backend } = await openApp(files);
    const prepare = vi.spyOn(backend, "prepareTypeset");
    app.runs.prepare("code/hello.py");
    app.runs.prepare("paper.tex");
    expect(prepare).not.toHaveBeenCalled();
    app.runs.prepare("paper.typ");
    app.runs.prepare("other.TYP");
    expect(prepare).toHaveBeenCalledTimes(1);
  });

  test("opening a Lean file has the backend look up its toolchain", async () => {
    const { app, backend } = await openApp(files);
    const prepare = vi.spyOn(backend, "prepareRun");
    app.runs.prepare("code/hello.py");
    expect(prepare).not.toHaveBeenCalled();
    app.runs.prepare("proofs/Odd.lean");
    expect(prepare).toHaveBeenCalledWith("proofs/Odd.lean");
  });

  test("rapid ⌘R starts supersede in-flight sceneFile checks without overlapping runs", async () => {
    const { app, backend } = await openApp(files);
    let resolveFirst!: (v: boolean) => void;
    let calls = 0;
    vi.spyOn(backend, "sceneFile").mockImplementation(() => {
      calls++;
      if (calls === 1) return new Promise<boolean>((r) => (resolveFirst = r));
      return Promise.resolve(false);
    });
    const first = app.runs.start("code/hello.py");
    const second = app.runs.start("code/hello.py");
    await second;
    resolveFirst(false);
    await first;
    expect(backend.runs).toEqual(["code/hello.py"]);
  });

  test("addBatch coalesces small consecutive same-stream chunks under 4 KB", async () => {
    const { app } = await openApp(files);
    app.open("code/hello.py");
    await app.runCommand("run-file");
    const run = app.runs.get("code/hello.py")!;
    await vi.waitFor(() => expect(run.running).toBe(false));
    run.output = [];
    run.addBatch([{ type: "stdout", text: "line 1\n" }]);
    run.addBatch([{ type: "stdout", text: "line 2\n" }]);
    expect(run.output).toEqual([{ kind: "stdout", text: "line 1\nline 2\n" }]);
    // A large batch (> 4 KB) starts a new output part instead of copying.
    const big = "x".repeat(4096);
    run.addBatch([{ type: "stdout", text: big }]);
    expect(run.output).toHaveLength(2);
    expect(run.output[1]).toEqual({ kind: "stdout", text: big });
  });
});
