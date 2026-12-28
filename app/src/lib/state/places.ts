// Where each file of a kind was left, per vault (vaultState.ts), so it opens
// there again. It moves along when the file is renamed, moved or deleted.
import type { VaultEvent } from "../ipc";
import { movedEntries } from "../paths";
import { readObject, writeJson, type KeyValueStore, type PathStore } from "../storage";

/** Files remembered; the least recently read is forgotten first. */
const LIMIT = 300;

export abstract class Places<T> implements PathStore {
  /** In order of reading, oldest first. */
  #places = new Map<string, T>();
  #storage: KeyValueStore | null;
  #key: string;
  #lastPath: string | null = null;
  #saveTimer: ReturnType<typeof setTimeout> | null = null;
  #same: (a: T, b: T) => boolean;

  /** This vault's places under `key`; anything unreadable is left out. */
  protected constructor(storage: KeyValueStore | null, key: string, read: (saved: unknown) => T | null, same: (a: T, b: T) => boolean) {
    this.#storage = storage;
    this.#key = key;
    this.#same = same;
    for (const [path, entry] of Object.entries(readObject(storage, key))) {
      const place = read(entry);
      if (place) {
        this.#places.set(path, place);
        this.#lastPath = path;
      }
    }
  }

  get(path: string): T | null {
    return this.#places.get(path) ?? null;
  }

  /** Whether recording `place` would change nothing: it is already `path`'s,
   *  and `path` the latest read. */
  protected unchanged(path: string, place: T): boolean {
    return this.#lastPath === path && this.holds(path, place);
  }

  protected holds(path: string, place: T): boolean {
    const held = this.#places.get(path);
    return held !== undefined && this.#same(held, place);
  }

  set(path: string, place: T) {
    if (this.unchanged(path, place)) return;
    this.#record(path, place);
    this.#save();
  }

  /** Record `place` immediately in memory and debounce `localStorage` serialization. */
  setSoon(path: string, place: T, ms = 1500) {
    if (this.unchanged(path, place)) return;
    this.#record(path, place);
    if (this.#saveTimer !== null) clearTimeout(this.#saveTimer);
    this.#saveTimer = setTimeout(() => {
      this.#saveTimer = null;
      this.#save();
    }, ms);
  }

  flush() {
    if (this.#saveTimer === null) return;
    clearTimeout(this.#saveTimer);
    this.#saveTimer = null;
    this.#save();
  }

  #record(path: string, place: T) {
    this.#places.delete(path);
    this.#places.set(path, place);
    this.#lastPath = path;
    for (const oldest of this.#places.keys()) {
      if (this.#places.size <= LIMIT) break;
      this.#places.delete(oldest);
    }
  }

  /** Keep up with renames, moves and deletions (a folder's contents too). */
  applyBatch(events: readonly VaultEvent[]) {
    const moved = movedEntries(this.#places, events);
    if (!moved) return;
    this.#places = new Map(moved);
    this.#lastPath = null;
    this.#save();
  }

  #save() {
    if (this.#saveTimer !== null) {
      clearTimeout(this.#saveTimer);
      this.#saveTimer = null;
    }
    writeJson(this.#storage, this.#key, Object.fromEntries(this.#places));
  }
}
