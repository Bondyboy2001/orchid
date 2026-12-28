import { emit } from "@tauri-apps/api/event";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { readdirSync, readFileSync } from "node:fs";
import { afterEach, describe, expect, test } from "vitest";
import { BackendError } from "./backend";
import { TauriBackend } from "./tauri";

describe("TauriBackend", () => {
  afterEach(() => clearMocks());

  test("sends command names and camelCase args", async () => {
    const calls: [string, unknown][] = [];
    mockIPC((cmd, args) => {
      calls.push([cmd, args]);
      if (cmd === "open_vault") return { root: "/v/Notes", name: "Notes" };
      if (cmd === "write_note") return { status: "written", hash: "h2" };
      if (cmd === "rename_path") return { rewritten: [], skipped: [] };
      return null;
    });
    const b = new TauriBackend();
    expect(await b.openVault("/v/Notes")).toEqual({ root: "/v/Notes", name: "Notes" });
    await b.writeNote("a.md", "text", "h1");
    await b.renamePath("a.md", "b.md", true);
    await b.tags();
    expect(calls).toEqual([
      ["open_vault", { path: "/v/Notes" }],
      ["write_note", { path: "a.md", text: "text", baseHash: "h1" }],
      ["rename_path", { from: "a.md", to: "b.md", updateLinks: true }],
      ["tags", {}],
    ]);
  });

  test("search delivers every batch in order even when the command returns early", async () => {
    const hit = (line: number) => ({ path: line + ".md", line, snippet: "" });
    let channel!: { onmessage: (hits: ReturnType<typeof hit>[]) => void };
    mockIPC((_cmd, args) => {
      channel = (args as { onHit: typeof channel }).onHit;
      channel.onmessage([hit(0)]);
      return 3;
    });
    const lines: number[] = [];
    const done = new TauriBackend().search("garden", 100, (h) => lines.push(h.line))
      .then((count) => ({ count, lines: [...lines] }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(lines).toEqual([0]);
    channel.onmessage([hit(1), hit(2)]);
    expect(await done).toEqual({ count: 3, lines: [0, 1, 2] });
  });

  test("Finder drops arrive with their paths, at window points even on a 2× screen", async () => {
    mockWindows("main");
    mockIPC(() => null, { shouldMockEvents: true });
    const ratio = window.devicePixelRatio;
    Object.defineProperty(window, "devicePixelRatio", { value: 2, configurable: true });
    try {
      const got: unknown[] = [];
      const stop = await new TauriBackend().onFileDrop((paths, at) => got.push([paths, at]));
      await emit("tauri://drag-over", { position: { x: 1, y: 1 } });
      await emit("tauri://drag-drop", { paths: ["/Users/me/a.png"], position: { x: 300, y: 120 } });
      // wry on macOS sends points, though Tauri types them as physical pixels.
      expect(got).toEqual([[["/Users/me/a.png"], { x: 300, y: 120 }]]);
      stop();
    } finally {
      Object.defineProperty(window, "devicePixelRatio", { value: ratio, configurable: true });
    }
  });

  test("listens for Finder drops where Tauri sends them: this window's webview", async () => {
    mockWindows("main");
    const listened: { event: string; target: unknown }[] = [];
    mockIPC((cmd, args) => {
      if (cmd === "plugin:event|listen") listened.push(args as (typeof listened)[number]);
      return listened.length;
    });
    await new TauriBackend().onFileDrop(() => {});
    const drop = listened.find((l) => l.event === "tauri://drag-drop");
    // A listener on the window (kind "Window") is never told.
    expect(drop?.target).toEqual({ kind: "WebviewWindow", label: "main" });
  });

  test("turns command errors into BackendError", async () => {
    mockIPC(() => {
      throw { kind: "notFound", message: "x.md" };
    });
    const err = await new TauriBackend().readNote("x.md").catch((e) => e);
    expect(err).toBeInstanceOf(BackendError);
    expect(err.kind).toBe("notFound");
    expect(err.message).toBe("Not found: x.md");
  });
});

describe("attachments", () => {
  afterEach(() => clearMocks());

  test("TauriBackend sends the bytes as a raw body and the path in a header", async () => {
    mockIPC(() => null);
    const sent: unknown[][] = [];
    const internals = (window as unknown as { __TAURI_INTERNALS__: { invoke: (...a: unknown[]) => Promise<unknown> } })
      .__TAURI_INTERNALS__;
    internals.invoke = async (...args: unknown[]) => {
      sent.push(args);
      return args[0] === "create_attachment" ? "img/Pasted é 1.png" : "img/drop.txt";
    };
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const b = new TauriBackend();
    expect(await b.createAttachment("img/Pasted é.png", bytes)).toBe("img/Pasted é 1.png");
    expect(await b.importFile("/Users/me/drop.txt", "img")).toBe("img/drop.txt");
    expect(sent[0]).toEqual(["create_attachment", bytes, { headers: { path: "img%2FPasted%20%C3%A9.png" } }]);
    expect(sent[1].slice(0, 2)).toEqual(["import_file", { src: "/Users/me/drop.txt", destDir: "img" }]);
    await b.replaceFile("docs/Paper é.pdf", bytes);
    expect(sent[2]).toEqual(["replace_file", bytes, { headers: { path: "docs%2FPaper%20%C3%A9.pdf" } }]);
  });
});

describe("what the page and the shell call each other by", () => {
  const rust = (file: string) => readFileSync(`src-tauri/src/${file}`, "utf8");
  const names = (text: string, pattern: RegExp) => new Set(Array.from(text.matchAll(pattern), (m) => m[1]));
  const page = readFileSync("src/lib/ipc/tauri.ts", "utf8");

  test("every command called is registered, and every one registered is called", () => {
    const registered = names(rust("lib.rs").split("generate_handler![")[1].split("]")[0], /(\w+),/g);
    expect(registered.size).toBeGreaterThan(150);
    const pattern = /\b(?:call|callRaw|invoke|ask)(?:<.*?>)?\(\s*"(\w+)"/g;
    const called = names(page + readFileSync("public/prepaint.js", "utf8") + rust("lib.rs"), pattern);
    expect([...called].sort()).toEqual([...registered].sort());
  });

  test("every event the shell sends is listened for, and the other way round", () => {
    const files = readdirSync("src-tauri/src").filter((f) => f.endsWith(".rs"));
    const sent = names(files.map(rust).join(""), /const \w*EVENT: &str = "([^"]+)"/g);
    const heard = names(page, /\blisten(?:Window)?(?:<.*?>)?\(\s*"([^"]+)"/g);
    expect([...heard].sort()).toEqual([...sent].sort());
  });
});
