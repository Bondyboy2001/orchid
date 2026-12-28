// Lean files shown in English beside their text (LeanEnglish.svelte), by path.
import type { Backend, LeanReading } from "../ipc";
import { movedPath } from "../paths";
import { errorMessage } from "../primitives/errorMessage";
import { type KeyValueStore, vaultKey } from "../storage";
import { Places } from "./places";

/** Which Lean files were left with their English showing, per vault: it shows
 *  again when they're next opened. */
export class EnglishShown extends Places<boolean> {
  static load(storage: KeyValueStore | null, root: string): EnglishShown {
    return new EnglishShown(storage, vaultKey("lean-english", root), (saved) => (saved === true ? true : null), (a, b) => a === b);
  }
}

function sameReading(a: LeanReading | null, b: LeanReading | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.text !== b.text || a.errors.length !== b.errors.length) return false;
  return a.errors.every((e, i) => e.line === b.errors[i]!.line && e.text === b.errors[i]!.text);
}

export class Reading {
  /** What was last read, kept on screen while a newer version is. */
  text = $state.raw<LeanReading | null>(null);
  /** Why it couldn't be read. */
  error = $state<string | null>(null);
  running = $state(true);
  /** `text` is of an older version of the file than is being read. */
  old = $state(false);
  /** Hash of the saved file it was read from. */
  hash = "";
  id = 0;
}

export class English {
  #backend: Backend;
  #newId: () => number;
  #readings = $state<Record<string, Reading>>({});

  constructor(backend: Backend, newId: () => number) {
    this.#backend = backend;
    this.#newId = newId;
  }

  get(path: string): Reading | null {
    return this.#readings[path] ?? null;
  }

  /** Run a one-off check (e.g. from Copilot's `lean_check` tool) and sync any
   *  open In English reading so the side pane updates without re-running Lean. */
  async check(path: string, hash: string): Promise<LeanReading> {
    const id = this.#newId();
    const text = await this.#backend.leanInEnglish(path, id);
    const open = this.#readings[path];
    if (open && (!open.hash || open.hash === hash)) {
      if (!sameReading(open.text, text)) open.text = text;
      open.error = null;
      open.running = false;
      open.old = false;
      open.hash = hash;
    }
    return text;
  }

  /** Read `path` as saved (`hash`), unless that version is read already. */
  read(path: string, hash: string) {
    const reading = this.#readings[path] ?? new Reading();
    if (reading.id && reading.hash === hash) return;
    this.#stop(reading);
    reading.hash = hash;
    reading.id = this.#newId();
    reading.running = true;
    reading.old = reading.text !== null || reading.error !== null;
    this.#readings[path] = reading;
    void this.#load(path, reading, reading.id);
  }

  /** On a fresh open (app relaunch or reopened tab), serve the disk-cached
   *  translation directly when its file, translator, and import stamps match.
   *  If only the translator itself was upgraded (`saved.stale`), show the
   *  previous translation immediately while regenerating in the background. */
  async #load(path: string, reading: Reading, id: number) {
    if (!reading.old) {
      const saved = await this.#backend.savedLeanEnglish(path).catch(() => null);
      if (reading.id !== id) return;
      if (saved) {
        if (!sameReading(reading.text, saved)) reading.text = saved;
        reading.error = null;
        if (!saved.stale) {
          reading.running = false;
          return;
        }
        reading.old = true;
      }
    }
    await this.#read(path, reading, id);
  }

  async #read(path: string, reading: Reading, id: number) {
    let text: LeanReading | null = null;
    let error: string | null = null;
    try {
      text = await this.#backend.leanInEnglish(path, id);
    } catch (e) {
      error = errorMessage(e);
    }
    // A newer version is being read.
    if (reading.id !== id) return;
    if (!sameReading(reading.text, text)) reading.text = text;
    reading.error = error;
    reading.running = false;
  }

  #stop(reading: Reading) {
    if (reading.id && reading.running) void this.#backend.stopRun(reading.id).catch(() => {});
  }

  close(path: string) {
    const reading = this.#readings[path];
    if (!reading) return;
    this.#stop(reading);
    reading.id = 0;
    delete this.#readings[path];
  }

  release(open: Set<string>) {
    for (const path of Object.keys(this.#readings)) if (!open.has(path)) this.close(path);
  }

  renamed(from: string, to: string) {
    for (const path of Object.keys(this.#readings)) {
      const moved = movedPath(path, from, to);
      if (moved === null) continue;
      const reading = this.#readings[path]!;
      delete this.#readings[path];
      this.#readings[moved] = reading;
    }
  }
}
