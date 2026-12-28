import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { MockBackend } from "../ipc/mock";
import { Documents } from "./documents.svelte";

let backend: MockBackend;
let docs: Documents;

beforeEach(async () => {
  vi.useFakeTimers();
  backend = new MockBackend({ "a.md": "hello", "b.md": "bee" });
  await backend.openVault("/mock/V");
  docs = new Documents(backend, { autosaveMs: 500 });
  await backend.onVaultEvent((es) => {
    for (const e of es) docs.apply(e);
  });
});
afterEach(() => vi.useRealTimers());

/** Simulate an editor: holds text, reports edits, accepts reloads. */
function editor(path: string) {
  const doc = docs.get(path);
  let text = "";
  const view = {
    get text() { return text; },
    type(more: string) {
      text += more;
      docs.changed(path);
    },
  };
  docs.attach(path, { getText: () => text, replace: (t) => { text = t; } });
  return { doc, view, loaded: doc.load().then(() => { text = doc.loadedText; }) };
}

describe("Documents", () => {
  test("image cleanup waits for saves in other notes and stops on disposal", async () => {
    const cleanup = vi.fn(async () => {});
    Object.assign(backend, { trashRemovedImages: cleanup });
    const a = editor("a.md"), b = editor("b.md");
    await Promise.all([a.loaded, b.loaded]);
    a.view.type(" first");
    await docs.flush();
    await vi.advanceTimersByTimeAsync(1800);
    b.view.type(" second");
    await vi.advanceTimersByTimeAsync(300);
    expect(cleanup).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2300);
    expect(cleanup).toHaveBeenCalledOnce();
    a.view.type(" third");
    await docs.flush();
    docs.dispose();
    await vi.advanceTimersByTimeAsync(3000);
    expect(cleanup).toHaveBeenCalledOnce();
  });

  test("release returns only the detached document that was actually removed", async () => {
    const doc = docs.get("a.md");
    await doc.load();
    const detach = docs.attach("a.md", { getText: () => "updated", replace: () => {} });
    docs.changed("a.md");
    expect(await docs.release("a.md")).toBeUndefined();
    expect(docs.peek("a.md")).toBe(doc);
    detach();
    expect(await docs.release("a.md")).toBe(doc);
    expect(docs.peek("a.md")).toBeUndefined();
    expect((await backend.readNote("a.md")).text).toBe("updated");
    expect(await docs.release("a.md")).toBeUndefined();
  });

  test("a file renamed while it loads is read at its new name", async () => {
    // The read reaches the disk only after the rename (as the real backend's may).
    const read = backend.readNote.bind(backend);
    let go!: () => void;
    const gate = new Promise<void>((r) => (go = r));
    vi.spyOn(backend, "readNote").mockImplementation(async (p) => {
      await gate;
      return read(p);
    });
    const doc = docs.get("a.md");
    const loaded = doc.load();
    await backend.renamePath("a.md", "c.md", true);
    go();
    await loaded;
    expect(doc.path).toBe("c.md");
    expect(doc.status).toBe("ready");
    expect(doc.loadedText).toBe("hello");
  });

  test("autosaves 500 ms after the last edit", async () => {
    const { doc, view, loaded } = editor("a.md");
    await loaded;
    view.type(" w");
    await vi.advanceTimersByTimeAsync(300);
    view.type("orld");
    await vi.advanceTimersByTimeAsync(400);
    expect((await backend.readNote("a.md")).text).toBe("hello");
    await vi.advanceTimersByTimeAsync(200);
    expect((await backend.readNote("a.md")).text).toBe("hello world");
    expect(doc.dirty).toBe(false);
    expect(doc.status).toBe("ready");
  });

  test("a note loads without a heading at its top repeating its name, and is saved so", async () => {
    await backend.createNote("Plan.md", "# Plan\n\nGoals\n\n\n## Next");
    await backend.createNote("run.py", "# run\nprint(1)");
    const plan = docs.get("Plan.md");
    await plan.load();
    expect(plan.text()).toBe("Goals\n\n\n## Next"); // only the heading goes
    expect(plan.loadedText).toBe("# Plan\n\nGoals\n\n\n## Next"); // still what is on disk
    await vi.advanceTimersByTimeAsync(0);
    expect((await backend.readNote("Plan.md")).text).toBe("Goals\n\n\n## Next");
    const script = docs.get("run.py");
    await script.load();
    expect(script.text()).toBe("# run\nprint(1)");
    expect(script.dirty).toBe(false);
  });

  test("revision counts every change to the text: typing, app edits and reloads", async () => {
    const { doc, view, loaded } = editor("a.md");
    await loaded;
    const start = doc.revision;
    view.type("!");
    expect(doc.revision).toBe(start + 1);
    docs.edit("a.md", (t) => `${t}?`);
    expect(doc.revision).toBe(start + 2);
    await vi.advanceTimersByTimeAsync(600);
    backend.externalWrite("a.md", "from elsewhere");
    await vi.advanceTimersByTimeAsync(0);
    expect(view.text).toBe("from elsewhere");
    expect(doc.revision).toBe(start + 3);
  });

  test("edits made while a save is in flight are saved next", async () => {
    const { doc, view, loaded } = editor("a.md");
    await loaded;
    backend.latency = 100;
    view.type("1");
    await vi.advanceTimersByTimeAsync(550);
    view.type("2"); // during the slow write
    await vi.advanceTimersByTimeAsync(100);
    expect(doc.dirty).toBe(true);
    await vi.advanceTimersByTimeAsync(800);
    backend.latency = 0;
    expect((await backend.readNote("a.md")).text).toBe("hello12");
    expect(doc.dirty).toBe(false);
  });

  test("flush (quit) saves a note whose save found the file changed on disk, merged", async () => {
    const { doc, view, loaded } = editor("a.md");
    await loaded;
    const { hash } = await backend.readNote("a.md");
    await backend.writeNote("a.md", "sneaky\nhello", hash); // no event seen
    view.type("!");
    await docs.flush();
    expect(docs.unsaved()).toEqual([]);
    expect(doc.dirty).toBe(false);
    expect((await backend.readNote("a.md")).text).toBe("sneaky\nhello!");
  });

  test("typing without a pause still saves every 2 s", async () => {
    const { view, loaded } = editor("a.md");
    await loaded;
    for (let i = 0; i < 12; i++) {
      view.type(`${i % 10}`);
      await vi.advanceTimersByTimeAsync(200);
    }
    expect((await backend.readNote("a.md")).text).not.toBe("hello");
  });

  test("external change to a clean note reloads it", async () => {
    const { view, loaded } = editor("a.md");
    await loaded;
    backend.externalWrite("a.md", "from git");
    await vi.advanceTimersByTimeAsync(0);
    expect(view.text).toBe("from git");
  });

  test("an external change to a dirty note is merged with it and saved", async () => {
    const { doc, view, loaded } = editor("a.md");
    await loaded;
    view.type(" mine");
    backend.externalWrite("a.md", "hello\nadded elsewhere");
    await vi.advanceTimersByTimeAsync(0);
    expect(view.text).toBe("hello mine\nadded elsewhere");
    expect(doc.status).toBe("ready");
    await vi.advanceTimersByTimeAsync(10);
    expect((await backend.readNote("a.md")).text).toBe("hello mine\nadded elsewhere");
    expect(doc.dirty).toBe(false);
  });

  test("where both change the same line, the editor's text wins", async () => {
    const { view, loaded } = editor("a.md");
    await loaded;
    view.type(" mine");
    backend.externalWrite("a.md", "theirs");
    await vi.advanceTimersByTimeAsync(10);
    expect(view.text).toBe("hello mine");
    expect((await backend.readNote("a.md")).text).toBe("hello mine");
  });

  test("a save that finds the file changed (no event seen) merges too", async () => {
    const { doc, view, loaded } = editor("a.md");
    await loaded;
    // Change the file without an event reaching Documents.
    const { hash } = await backend.readNote("a.md");
    await backend.writeNote("a.md", "sneaky\nhello", hash);
    view.type("!");
    await vi.advanceTimersByTimeAsync(600);
    expect(view.text).toBe("sneaky\nhello!");
    expect((await backend.readNote("a.md")).text).toBe("sneaky\nhello!");
    expect(doc.status).toBe("ready");
  });

  test("typing during a save that merges is kept, and saved", async () => {
    const e = editor("a.md");
    await e.loaded;
    await backend.writeNote("a.md", "one\n\ntwo\n\nthree\n", e.doc.baseHash);
    await docs.reload("a.md");
    // Another app changes the first line, before its event is here.
    await backend.writeNote("a.md", "ONE\n\ntwo\n\nthree\n", e.doc.baseHash);
    const merge = backend.writeNoteMerged.bind(backend);
    vi.spyOn(backend, "writeNoteMerged").mockImplementationOnce(async (...args) => {
      const result = await merge(...args);
      expect(result.status).toBe("merged");
      e.view.type(" typed meanwhile");
      return result;
    });
    e.view.type("mine");
    await docs.save(e.doc);
    expect(e.view.text).toBe("ONE\n\ntwo\n\nthree\nmine typed meanwhile");
    await docs.flush();
    expect((await backend.readNote("a.md")).text).toBe("ONE\n\ntwo\n\nthree\nmine typed meanwhile");
    expect(e.doc.dirty).toBe(false);
  });

  test("our own save echoed back as an outside change changes nothing", async () => {
    const { doc, view, loaded } = editor("a.md");
    await loaded;
    view.type(" one");
    await vi.advanceTimersByTimeAsync(600);
    view.type(" two");
    backend.externalWrite("a.md", "hello one"); // the same text again
    await vi.advanceTimersByTimeAsync(600);
    expect(view.text).toBe("hello one two");
    expect((await backend.readNote("a.md")).text).toBe("hello one two");
    expect(doc.dirty).toBe(false);
  });

  test("rename moves the document; deletion marks it", async () => {
    const { doc, loaded } = editor("a.md");
    await loaded;
    await backend.renamePath("a.md", "c.md", false);
    expect(docs.get("c.md")).toBe(doc);
    expect(doc.path).toBe("c.md");
    backend.externalDelete("c.md");
    expect(doc.status).toBe("deleted");
  });

  test("saving a deleted note recreates it", async () => {
    const { doc, view, loaded } = editor("a.md");
    await loaded;
    backend.externalDelete("a.md");
    view.type("!");
    await vi.advanceTimersByTimeAsync(600);
    expect((await backend.readNote("a.md")).text).toBe("hello!");
    expect(doc.status).toBe("ready");
  });

  test("unsaved text survives the editor closing before autosave", async () => {
    const doc = docs.get("a.md");
    await doc.load();
    let text = doc.loadedText;
    const detach = docs.attach("a.md", { getText: () => text, replace: (t) => { text = t; } });
    text += " edited";
    docs.changed("a.md");
    detach(); // tab switched away within 500 ms
    await vi.advanceTimersByTimeAsync(600);
    expect((await backend.readNote("a.md")).text).toBe("hello edited");
    expect(doc.text()).toBe("hello edited");
  });

  test("flush waits for a save already in flight", async () => {
    const { view, loaded } = editor("a.md");
    await loaded;
    backend.latency = 50;
    view.type("1");
    await vi.advanceTimersByTimeAsync(510); // autosave started, write pending
    view.type("2");
    const flushed = docs.flush();
    await vi.advanceTimersByTimeAsync(200);
    await flushed;
    backend.latency = 0;
    expect((await backend.readNote("a.md")).text).toBe("hello12");
  });

  test("dispose stops pending saves and retries", async () => {
    const { view, loaded } = editor("a.md");
    await loaded;
    backend.failWrites = true;
    view.type("!");
    await vi.advanceTimersByTimeAsync(600); // fails, schedules a retry
    docs.dispose();
    backend.failWrites = false;
    await vi.advanceTimersByTimeAsync(5000);
    expect((await backend.readNote("a.md")).text).toBe("hello");
  });

  test("a note whose saves fail is reported once, not on every retry", async () => {
    const errors: string[] = [];
    docs = new Documents(backend, { autosaveMs: 500, onSaveError: (path, message) => errors.push(`${path}: ${message}`) });
    const { doc, view, loaded } = editor("a.md");
    await loaded;
    backend.failWrites = true;
    view.type("!");
    await vi.advanceTimersByTimeAsync(600 + 3 * 2000); // the save and three retries
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/^a\.md: /);
    backend.failWrites = false;
    await vi.advanceTimersByTimeAsync(2000);
    expect(doc.error).toBeNull();
    expect((await backend.readNote("a.md")).text).toBe("hello!");
  });

  test("unsaved lists dirty and failing notes", async () => {
    const { view, loaded } = editor("a.md");
    await loaded;
    expect(docs.unsaved()).toEqual([]);
    view.type("!");
    expect(docs.unsaved().map((d) => d.path)).toEqual(["a.md"]);
  });

  test("a rename racing a save saves at the new path", async () => {
    const { doc, view, loaded } = editor("a.md");
    await loaded;
    backend.latency = 50;
    view.type(" edited");
    await vi.advanceTimersByTimeAsync(510); // write in flight
    backend.latency = 0;
    await backend.renamePath("a.md", "c.md", false); // Finder rename lands first
    await vi.advanceTimersByTimeAsync(600);
    expect(doc.path).toBe("c.md");
    expect(doc.status).toBe("ready");
    expect((await backend.readNote("c.md")).text).toBe("hello edited");
  });

  test("a deleted note that comes back reloads (clean) or merges (dirty)", async () => {
    const a = editor("a.md");
    const b = editor("b.md");
    await a.loaded;
    await b.loaded;
    backend.externalDelete("a.md");
    backend.externalDelete("b.md");
    b.view.type(" mine");
    backend.externalWrite("a.md", "restored");
    backend.externalWrite("b.md", "restored b");
    await vi.advanceTimersByTimeAsync(0);
    expect(a.doc.status).toBe("ready");
    expect(a.view.text).toBe("restored");
    expect(b.doc.status).toBe("ready");
    expect(b.view.text).toBe("bee mine"); // the same line: the editor's wins
  });

  test("recreating a deleted note that already exists again merges with it", async () => {
    const { doc, view, loaded } = editor("a.md");
    await loaded;
    backend.externalDelete("a.md");
    view.type("!");
    backend.quietWrite("a.md", "hello\nsomeone else's"); // re-created without an event
    await vi.advanceTimersByTimeAsync(600);
    expect(doc.status).toBe("ready");
    expect(view.text).toBe("hello!\nsomeone else's");
    await vi.advanceTimersByTimeAsync(10);
    expect((await backend.readNote("a.md")).text).toBe("hello!\nsomeone else's");
  });

  test("missing note reports an error", async () => {
    const doc = docs.get("nope.md");
    await doc.load();
    expect(doc.status).toBe("error");
    expect(doc.error).toMatch(/Not found/);
  });
});

describe("Documents.insert", () => {
  /** An editor with a cursor at `at` that records inserts like CodeMirror would. */
  function cursorEditor(path: string, focusedAt: number) {
    let text = "";
    const inserts: string[] = [];
    const view = {
      focusedAt,
      getText: () => text,
      replace: (t: string) => { text = t; },
      insert(more: string) {
        inserts.push(more);
        text += more;
        docs.changed(path);
      },
    };
    docs.attach(path, view);
    return { view, inserts, get text() { return text; } };
  }

  test("insert picks the most recently focused view", async () => {
    await docs.get("a.md").load();
    const left = cursorEditor("a.md", 10);
    const right = cursorEditor("a.md", 20);
    expect(docs.insert("a.md", "X")).toBe(true);
    expect(right.inserts).toEqual(["X"]);
    expect(left.inserts).toEqual([]);
    left.view.focusedAt = 30;
    docs.insert("a.md", "Y");
    expect(left.inserts).toEqual(["Y"]);
  });

  test("insert without an editor appends and autosaves", async () => {
    const doc = docs.get("a.md");
    await doc.load();
    expect(docs.insert("a.md", "## Added")).toBe(true);
    expect(doc.dirty).toBe(true);
    await vi.advanceTimersByTimeAsync(600);
    expect((await backend.readNote("a.md")).text).toBe("hello\n## Added");
  });

  test("insert into a note that isn't open returns false", async () => {
    expect(docs.insert("b.md", "X")).toBe(false);
    await vi.advanceTimersByTimeAsync(600);
    expect((await backend.readNote("b.md")).text).toBe("bee");
  });
});
