// What Orchid remembers about the open vault, kept in files rather than only
// in the WebView's storage (which a cache cleaner can wipe and nothing
// syncs): the vault's own things (settings, reading places, locked notes,
// icons) in its hidden `.orchid/` folder, so they travel with it; this
// machine's (open tabs, recent files, expanded folders) in the app's data
// folder. Reads are synchronous, as the stores expect: the files are read
// once as the vault opens (`load`) and writes go out after a short pause.
// Everything is mirrored to the storage underneath too, so an older Orchid
// still finds it, and keys the files don't cover stay there alone.
// Another machine may change the vault's own while it's open here: a file is
// only written over the text last seen in it, and the two are merged entry by
// entry otherwise. `take` brings in what the other machine wrote.
import { DEFAULT_SETTINGS } from "./state/settings.svelte";
import type { Backend, StateScope, VaultStateFiles } from "./ipc";
import { type KeyValueStore, VAULT_STATE, vaultKey, type VaultStateName } from "./storage";

const NAMES = Object.keys(VAULT_STATE) as VaultStateName[];

/** How long after a change its file is written. */
const WRITE_MS = 300;

interface Waiting {
  root: string;
  scope: StateScope;
  name: VaultStateName;
  text: string;
  /** What its file was known to hold when this was given. */
  seen: string;
}

type Entries = Map<string, unknown>;

/** `text`'s entries: an object's, or a list's items; null if it's neither. */
function entriesOf(text: string): { list: boolean; entries: Entries } | null {
  try {
    const value: unknown = JSON.parse(text);
    if (Array.isArray(value)) return { list: true, entries: new Map(value.map((v) => [String(v), v])) };
    return value && typeof value === "object" ? { list: false, entries: new Map(Object.entries(value)) } : null;
  } catch {
    return null;
  }
}

/** `theirs` with what changed from `base` to `ours`. Ours alone if either
 *  can't be read. A setting `base` lacks had its default. */
export function mergeState(name: VaultStateName, base: string, ours: string, theirs: string): string {
  if (theirs === base) return ours;
  if (ours === base || ours === theirs) return theirs;
  const [was, own, other] = [entriesOf(base || "null"), entriesOf(ours), entriesOf(theirs)];
  if (!own || !other || own.list !== other.list) return ours;
  const before: Entries = new Map([...(name === "settings" ? Object.entries(DEFAULT_SETTINGS) : []), ...(was?.entries ?? [])]);
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const merged = other.entries;
  for (const key of before.keys()) if (!own.entries.has(key) && was?.entries.has(key)) merged.delete(key);
  for (const [key, value] of own.entries) {
    if (before.has(key) && same(before.get(key), value)) continue;
    // Last: the latest used, for the reading places.
    merged.delete(key);
    merged.set(key, value);
  }
  return JSON.stringify(own.list ? [...merged.values()] : Object.fromEntries(merged));
}

/** Times a file is tried again when the other machine changes it meanwhile. */
const TRIES = 4;

export class VaultStateStore implements KeyValueStore {
  #under: KeyValueStore | null;
  #backend: Backend;
  /** The vault whose files are loaded, and their texts by `scope/name`. */
  #root: string | null = null;
  #files = new Map<string, string>();
  /** What each file is known to hold on disk. */
  #disk = new Map<string, string>();
  /** What was last read from or given to the store by the UI, which has all
   *  of it in memory: what it gives next is a change to this. */
  #said = new Map<string, string>();
  /** Files changed and not yet written, by vault and `scope/name`: one
   *  waiting as another vault opens still goes to its own. */
  #pending = new Map<string, Waiting>();
  /** Counts writes as they start and end. */
  #writes = 0;
  /** Another machine changed these: read them again, then tell `reread`. */
  onNews: ((names: VaultStateName[]) => void) | null = null;
  #timer: ReturnType<typeof setTimeout> | null = null;

  constructor(backend: Backend, under: KeyValueStore | null) {
    this.#backend = backend;
    this.#under = under;
  }

  /** Take the open vault's files (`null`: none open). Any of its keys
   *  with no file yet (the first launch since they moved out of the
   *  WebView's storage) gets one from what the storage holds. */
  load(state: VaultStateFiles | null) {
    this.#root = state?.root ?? null;
    for (const map of [this.#files, this.#disk, this.#said]) map.clear();
    if (!state) return;
    for (const scope of ["vault", "machine"] as const) {
      for (const [name, text] of Object.entries(state[scope])) this.#files.set(`${scope}/${name}`, text);
    }
    for (const [file, text] of this.#files) {
      this.#disk.set(file, text);
      this.#said.set(file, text);
    }
    for (const name of NAMES) {
      if (this.#files.has(`${VAULT_STATE[name]}/${name}`)) continue;
      const old = this.#under?.getItem(vaultKey(name, state.root));
      if (old != null) this.#write(VAULT_STATE[name], name, old);
    }
  }

  /** The file `key` is kept in, if it's one of the open vault's. */
  #route(key: string): { scope: StateScope; name: VaultStateName } | null {
    const root = this.#root;
    const name = root === null ? undefined : NAMES.find((n) => key === vaultKey(n, root));
    return name ? { scope: VAULT_STATE[name], name } : null;
  }

  getItem(key: string): string | null {
    const file = this.#route(key);
    return (file && this.#files.get(`${file.scope}/${file.name}`)) ?? this.#under?.getItem(key) ?? null;
  }

  setItem(key: string, value: string) {
    const route = this.#route(key);
    if (route) {
      const file = `${route.scope}/${route.name}`;
      const said = this.#said.get(file) ?? "";
      if (said !== value) {
        this.#said.set(file, value);
        this.#write(route.scope, route.name, mergeState(route.name, said, value, this.#files.get(file) ?? said));
      }
    }
    this.#under?.setItem(key, value);
  }

  /** Take in the vault's own files as they are on disk now, keeping changes
   *  not yet written; `onNews` tells which the UI is to read again. */
  async refresh(): Promise<void> {
    await this.flush();
    const writes = this.#writes;
    const state = await this.#backend.vaultState().catch(() => null);
    // Written meanwhile: what was read may be older. The next time will do.
    if (!state || state.root !== this.#root || writes !== this.#writes) return;
    const news = NAMES.filter((name) => VAULT_STATE[name] === "vault" && state.vault[name] !== undefined && this.#takeIn(name, state.vault[name]));
    if (news.length) this.onNews?.(news);
  }

  /** `name`'s file holds `theirs`. Whether that's news to the UI. */
  #takeIn(name: VaultStateName, theirs: string): boolean {
    const file = `vault/${name}`;
    const disk = this.#disk.get(file) ?? "";
    if (theirs === disk) return false;
    const text = mergeState(name, disk, this.#files.get(file) ?? disk, theirs);
    this.#files.set(file, text);
    this.#disk.set(file, theirs);
    const waiting = this.#pending.get(`${this.#root}\n${file}`);
    if (waiting) waiting.text = text;
    return text !== this.#said.get(file);
  }

  /** The UI has read `names` again. */
  reread(names: readonly VaultStateName[]) {
    for (const name of names) this.#said.set(`vault/${name}`, this.#files.get(`vault/${name}`) ?? "");
  }

  #write(scope: StateScope, name: VaultStateName, text: string) {
    const root = this.#root;
    if (root === null) return;
    const file = `${scope}/${name}`;
    this.#files.set(file, text);
    this.#pending.set(`${root}\n${file}`, { root, scope, name, text, seen: this.#disk.get(file) ?? "" });
    this.#timer ??= setTimeout(() => void this.flush(), WRITE_MS);
  }

  /** Write every file changed since the last write, now. */
  async flush(): Promise<void> {
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    const writes = [...this.#pending.values()];
    this.#pending.clear();
    // Still in the WebView's storage if a write fails: nothing is lost.
    await Promise.all(writes.map(async (w) => {
      this.#writes++;
      await this.#put(w).catch(() => {});
      this.#writes++;
    }));
  }

  async #put({ root, scope, name, text, seen }: Waiting) {
    if (scope === "machine") return void (await this.#backend.writeVaultState(root, scope, name, text));
    const file = `${scope}/${name}`;
    let news = false;
    for (let left = TRIES; left > 0; left--) {
      const theirs = await this.#backend.writeVaultState(root, scope, name, text, left > 1 ? seen : undefined);
      const open = root === this.#root;
      if (theirs === null) {
        if (open) this.#disk.set(file, text);
        if (open && news) this.onNews?.([name]);
        return;
      }
      text = mergeState(name, seen, text, theirs);
      seen = theirs;
      if (open) news = this.#takeIn(name, theirs) || news;
    }
  }
}
