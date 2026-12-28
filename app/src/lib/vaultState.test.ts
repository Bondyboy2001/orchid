import { describe, expect, test } from "vitest";
import { MockBackend } from "./ipc/mock";
import { type KeyValueStore, vaultKey } from "./storage";
import { DEFAULT_SETTINGS } from "./state/settings.svelte";
import { VaultStateStore } from "./vaultState";

function memory(entries: Record<string, string> = {}): KeyValueStore & { map: Map<string, string> } {
  const map = new Map(Object.entries(entries));
  return { map, getItem: (k) => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v) };
}

async function opened(root: string) {
  const backend = new MockBackend({});
  await backend.openVault(root);
  return backend;
}

describe("a vault's remembered state", () => {
  test("its own keys move into files on first open, the vault's to .orchid and the machine's apart; others stay put", async () => {
    const backend = await opened("/v");
    const under = memory({ "orchid:settings:/v": '{"a":1}', "orchid:workspace:/v": '{"panes":[]}', "orchid:theme": "paper" });
    const store = new VaultStateStore(backend, under);
    store.load(await backend.vaultState());
    await store.flush();
    expect(Object.fromEntries(backend.stateFiles.get("/v")!)).toEqual({ "vault/settings": '{"a":1}', "machine/workspace": '{"panes":[]}' });
    expect(store.getItem("orchid:theme")).toBe("paper");
  });

  test("the web tabs are kept in this machine's files, where a cache cleaner can't reach them", async () => {
    const backend = await opened("/v");
    const store = new VaultStateStore(backend, memory());
    store.load(await backend.vaultState());
    store.setItem(vaultKey("web-tabs", "/v"), '{"a":1}');
    await store.flush();
    expect(backend.stateFiles.get("/v")!.get("machine/web-tabs")).toBe('{"a":1}');
  });

  test("files win over the WebView's storage, and changes go to both", async () => {
    const backend = await opened("/v");
    await backend.writeVaultState("/v", "vault", "settings", '{"from":"other machine"}');
    const under = memory({ "orchid:settings:/v": '{"from":"here"}' });
    const store = new VaultStateStore(backend, under);
    store.load(await backend.vaultState());
    expect(store.getItem("orchid:settings:/v")).toBe('{"from":"other machine"}');
    store.setItem("orchid:settings:/v", '{"b":2}');
    expect(under.map.get("orchid:settings:/v")).toBe('{"b":2}');
    await store.flush();
    expect(backend.stateFiles.get("/v")!.get("vault/settings")).toBe('{"b":2}');
  });

  test("with no files (none open, or unreadable) it's just the storage underneath", async () => {
    const backend = await opened("/v");
    const under = memory();
    const store = new VaultStateStore(backend, under);
    store.load(null);
    store.setItem("orchid:settings:/v", "{}");
    await store.flush();
    expect(under.map.get("orchid:settings:/v")).toBe("{}");
    expect(backend.stateFiles.size).toBe(0);
  });

  test("a change waiting as another vault opens is written to its own vault", async () => {
    const backend = await opened("/a");
    const store = new VaultStateStore(backend, memory());
    store.load(await backend.vaultState());
    store.setItem("orchid:locked:/a", '["x.md"]');
    const writes: string[] = [];
    backend.writeVaultState = async (root, scope, name) => {
      writes.push(`${root} ${scope}/${name}`);
      return null;
    };
    store.load({ root: "/b", vault: {}, machine: {} });
    await store.flush();
    expect(writes).toEqual(["/a vault/locked"]);
  });

  /** This machine's store, and the other machine writing the same files. */
  async function shared(files: Record<string, string> = {}) {
    const backend = await opened("/v");
    for (const [name, text] of Object.entries(files)) await backend.writeVaultState("/v", "vault", name, text);
    const store = new VaultStateStore(backend, memory());
    store.load(await backend.vaultState());
    const news: string[] = [];
    store.onNews = (names) => {
      news.push(...names);
      store.reread(names);
    };
    const on = (name: string) => JSON.parse(backend.stateFiles.get("/v")!.get(`vault/${name}`)!) as unknown;
    return { backend, store, news, on, there: (name: string, value: unknown) => backend.writeVaultState("/v", "vault", name, JSON.stringify(value)) };
  }
  const key = (name: Parameters<typeof vaultKey>[0]) => vaultKey(name, "/v");

  test("a place kept here leaves those the other machine kept", async () => {
    const { store, news, on, there } = await shared({ "text-places": '{"a.md":1,"b.md":1}' });
    await there("text-places", { "a.md": 1, "b.md": 7, "c.md": 9 });
    store.setItem(key("text-places"), '{"b.md":1,"a.md":2}');
    await store.flush();
    expect(on("text-places")).toEqual({ "a.md": 2, "b.md": 7, "c.md": 9 });
    expect(news).toEqual(["text-places"]);
  });

  test("a UI that hasn't read the news yet doesn't take it back with its next change", async () => {
    const { store, on, there } = await shared({ "text-places": '{"a.md":1}' });
    store.onNews = null;
    await there("text-places", { "a.md": 1, "c.md": 9 });
    for (const text of ['{"a.md":2}', '{"a.md":3}']) {
      store.setItem(key("text-places"), text);
      await store.flush();
    }
    expect(on("text-places")).toEqual({ "a.md": 3, "c.md": 9 });
  });

  test("changing one setting keeps the other machine's, though this one had none saved", async () => {
    const { store, on, there } = await shared();
    await there("settings", { ...DEFAULT_SETTINGS, lineLength: 40 });
    store.setItem(key("settings"), JSON.stringify({ ...DEFAULT_SETTINGS, hoverPreview: false }));
    await store.flush();
    expect(on("settings")).toEqual({ ...DEFAULT_SETTINGS, lineLength: 40, hoverPreview: false });
  });

  test("a note unlocked here stays unlocked beside one locked there", async () => {
    const { store, on, there } = await shared({ locked: '["a.md","b.md"]' });
    await there("locked", ["a.md", "b.md", "c.md"]);
    store.setItem(key("locked"), '["b.md"]');
    await store.flush();
    expect(on("locked")).toEqual(["b.md", "c.md"]);
  });

  test("refreshing reads what the other machine wrote, and says nothing of what this one did", async () => {
    const { store, news, there } = await shared({ "pdf-places": '{"a.pdf":1}' });
    store.setItem(key("pdf-places"), '{"a.pdf":2}');
    await store.refresh();
    expect(news).toEqual([]);
    await there("pdf-places", { "a.pdf": 2, "b.pdf": 240 });
    await store.refresh();
    expect(news).toEqual(["pdf-places"]);
    expect(store.getItem(key("pdf-places"))).toBe('{"a.pdf":2,"b.pdf":240}');
  });

  test("a read overtaken by a write is dropped", async () => {
    const { backend, store, news, on } = await shared({ "pdf-places": '{"a.pdf":1}' });
    const old = await backend.vaultState();
    let answer = (_: typeof old) => {};
    backend.vaultState = () => new Promise((done) => (answer = done));
    const refreshing = store.refresh();
    await Promise.resolve();
    await Promise.resolve();
    store.setItem(key("pdf-places"), '{"a.pdf":2}');
    await store.flush();
    answer(old);
    await refreshing;
    expect(news).toEqual([]);
    expect(store.getItem(key("pdf-places"))).toBe('{"a.pdf":2}');
    expect(on("pdf-places")).toEqual({ "a.pdf": 2 });
  });
});
