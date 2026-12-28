// Notes locked in reading view (right-click → Lock), per vault
// (vaultState.ts). It moves along when a note is renamed or moved (or its
// folder is) and is dropped when it's deleted.
import type { VaultEvent } from "../ipc";
import { movedEntries } from "../paths";
import { writeJson, type KeyValueStore, type PathStore, vaultKey } from "../storage";

export class LockedFiles implements PathStore {
  // Raw: every change replaces the whole set.
  #paths = $state.raw<Set<string>>(new Set());
  #storage: KeyValueStore | null;
  #key: string;

  private constructor(storage: KeyValueStore | null, root: string) {
    this.#storage = storage;
    this.#key = vaultKey("locked", root);
  }

  /** This vault's locked notes; anything unreadable is left out. */
  static load(storage: KeyValueStore | null, root: string): LockedFiles {
    const locked = new LockedFiles(storage, root);
    try {
      const saved: unknown = JSON.parse(storage?.getItem(locked.#key) ?? "[]");
      if (Array.isArray(saved)) locked.#paths = new Set(saved.filter((p): p is string => typeof p === "string"));
    } catch {
      // Broken saved data: nothing locked.
    }
    return locked;
  }

  get paths(): readonly string[] {
    return [...this.#paths];
  }

  has(path: string): boolean {
    return this.#paths.has(path);
  }

  set(path: string, locked: boolean) {
    if (locked === this.#paths.has(path)) return;
    const next = new Set(this.#paths);
    if (locked) next.add(path);
    else next.delete(path);
    this.#paths = next;
    this.#save();
  }

  /** Keep up with renames, moves and deletions (a folder's contents too). */
  applyBatch(events: readonly VaultEvent[]) {
    const moved = movedEntries([...this.#paths].map((p) => [p, true] as [string, boolean]), events);
    if (!moved) return;
    this.#paths = new Set(moved.map(([p]) => p));
    this.#save();
  }

  #save() {
    writeJson(this.#storage, this.#key, [...this.#paths]);
  }
}
