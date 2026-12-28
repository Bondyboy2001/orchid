// The files shown lately in a vault, newest first: the sidebar's Recent files
// tab, and the quick switcher before anything is typed. Kept on this
// machine (vaultState.ts), and moved along when a file is renamed, moved or
// deleted.
import type { VaultEvent } from "../ipc";
import { movedEntries } from "../paths";
import { writeJson, type KeyValueStore, type PathStore, vaultKey } from "../storage";

/** How many are remembered. */
const LIMIT = 50;

/** Strings, most recent first, each once and at most `limit` of them, kept
 *  under `key`; anything unreadable there is left out. */
export class RecentList {
  // Raw: every change replaces the list.
  #items = $state.raw<string[]>([]);
  #storage: KeyValueStore | null;
  #key: string;
  #limit: number;

  constructor(storage: KeyValueStore | null, key: string, limit: number) {
    this.#storage = storage;
    this.#key = key;
    this.#limit = limit;
    let saved: unknown;
    try {
      saved = JSON.parse(storage?.getItem(key) ?? "[]");
    } catch {
      saved = [];
    }
    if (Array.isArray(saved)) this.#items = this.#fit(saved.filter((p): p is string => typeof p === "string"));
  }

  get items(): readonly string[] {
    return this.#items;
  }

  /** `item` was used: it goes to the top. */
  visit(item: string) {
    if (this.#items[0] !== item) this.replace([item, ...this.#items]);
  }

  replace(items: string[]) {
    this.#items = this.#fit(items);
    writeJson(this.#storage, this.#key, this.#items);
  }

  #fit(items: string[]) {
    return once(items).slice(0, this.#limit);
  }
}

export class RecentFiles implements PathStore {
  #list: RecentList;

  private constructor(list: RecentList) {
    this.#list = list;
  }

  /** This vault's recent files; anything unreadable is left out. */
  static load(storage: KeyValueStore | null, root: string): RecentFiles {
    return new RecentFiles(new RecentList(storage, vaultKey("recent-files", root), LIMIT));
  }

  get paths(): readonly string[] {
    return this.#list.items;
  }

  /** `path` was shown: it goes to the top. */
  visit(path: string) {
    this.#list.visit(path);
  }

  /** Keep up with renames, moves and deletions (a folder's contents too). */
  applyBatch(events: readonly VaultEvent[]) {
    const moved = movedEntries(
      this.paths.map((p) => [p, null] as [string, null]),
      events,
    );
    if (moved) this.#list.replace(moved.map(([p]) => p));
  }
}

/** `paths` with each one only where it first comes. */
const once = (paths: string[]) => [...new Set(paths)];
