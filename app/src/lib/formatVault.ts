// "Format vault": every note formatted, several at a time, yielding to the
// window as it goes. An open note is edited in its editor, the rest on disk;
// one that changes meanwhile is skipped. Loaded when first asked for.
import type { Orchid } from "./app.svelte";
import { BoundedMap } from "./boundedMap";
import { parentOf, titleAbove } from "./paths";
import { preloadTextWasm } from "./wasm/textWasm";

export class VaultFormatter {
  #app: Orchid;
  // Retain only disk hashes and shared config fingerprints for repeat passes.
  #formatted = new BoundedMap<string, { hash: string; config: string | null }>(32_768);

  constructor(app: Orchid) {
    this.#app = app;
  }

  /** Returns how many notes it changed. */
  async run(): Promise<number> {
    const docs = this.#app.docs;
    const active = () => this.#app.docs === docs && !this.#app.vault.unavailable;
    const paths = this.#app.vault.notes();
    const [{ formatNoteText, vaultBatches }] = await Promise.all([
      import("./editor/codeFormat"),
      preloadTextWasm(),
    ]);
    let changed = 0;
    let failed = 0;
    let skipped = 0;
    let completed = 0;
    let cursor = 0;
    const batch = vaultBatches(this.#app.backend, active);
    const configs = new Map<string, Promise<string | undefined>>();
    const configFor = (path: string) => {
      const folder = parentOf(path);
      let lookup = configs.get(folder);
      if (!lookup) {
        lookup = this.#app.backend.formatConfig(path).catch(() => undefined);
        configs.set(folder, lookup);
      }
      return lookup;
    };
    const hashes = new Map<string, string | null>();
    const read = async (path: string) => {
      const doc = docs.peek(path);
      if (doc?.status === "loading") await doc.load();
      if (!active()) return;
      const open = docs.openText(path);
      if (doc && open === null) {
        skipped++;
        return;
      }
      const cached = this.#formatted.get(path);
      if (!doc && cached && hashes.get(path) === cached.hash) {
        if (cached.config === null || cached.config === await configFor(path)) return;
        if (!active()) return;
      }
      const disk = open === null ? await this.#app.backend.readNote(path) : null;
      if (!active()) return;
      const text = open ?? disk!.text;
      const config = text.includes("```") || text.includes("~~~") ? await configFor(path) : null;
      if (disk && cached?.hash === disk.hash && cached.config === config) return;
      return { path, text, doc, disk, config };
    };
    type Snapshot = NonNullable<Awaited<ReturnType<typeof read>>>;
    const commit = async ({ path, text, doc, disk, config }: Snapshot, result: Awaited<ReturnType<typeof formatNoteText>>) => {
      let hash = disk?.hash;
      if (!active()) return;
      if (result.text !== text) {
        // A formatter can outlive an edit, a tab, or the vault itself.
        if (doc) await docs.flush(path);
        const unchanged = () => active() && docs.peek(path) === doc &&
          (!doc || (!doc.dirty && docs.openText(path) === text));
        if (!unchanged()) {
          skipped++;
          return;
        }
        await this.#app.backend.keepNoteVersion(path);
        if (!unchanged()) {
          skipped++;
          return;
        }
        if (disk) {
          const write = await this.#app.backend.writeNote(path, result.text, disk.hash);
          if (write.status !== "written") {
            skipped++;
            return;
          }
          hash = write.hash;
        }
        const outputs = active() && result.cells ? this.#app.notebooks.reformattedNote(path, result.cells, active) : null;
        if (!disk) docs.edit(path, () => result.text);
        changed++;
        if (outputs) await outputs;
      }
      if (result.failed) failed++;
      else if (hash && config !== undefined && active()) this.#formatted.set(path, { hash, config });
    };
    // Share one yield across workers so even cached results leave time for input.
    let deadline = performance.now() + 8;
    let pause: Promise<void> | undefined;
    const work = async (more: () => boolean, next: () => Promise<void>) => {
      while (active() && more()) {
        if (performance.now() >= deadline && !document.hidden) {
          pause ??= new Promise<void>((resolve) => setTimeout(resolve, 0)).then(() => {
            deadline = performance.now() + 8;
            pause = undefined;
          });
          await pause;
          continue;
        }
        try {
          await next();
        } catch {
          failed++;
          completed++;
        }
      }
    };
    const parallel = (more: () => boolean, next: () => Promise<void>) =>
      Promise.all(Array.from({ length: 8 }, () => work(more, next)));
    let progress: number | undefined;
    const timer = setInterval(() => {
      if (active() && (!this.#app.ui.notice || this.#app.ui.notice.seq === progress)) {
        progress = this.#app.notify(`Formatting vault… ${completed} of ${paths.length} notes`, { lasting: true });
      }
    }, 500);
    try {
      // Limit both the number of snapshots and their text. At most eight
      // already-started reads can cross the size limit.
      while (active() && cursor < paths.length) {
        configs.clear();
        const snapshots: Snapshot[] = [];
        const end = Math.min(paths.length, cursor + 384);
        hashes.clear();
        if (this.#app.backend.noteHashes && this.#formatted.size) {
          const known = paths.slice(cursor, end).filter((p) => this.#formatted.has(p) && !docs.peek(p));
          if (known.length) {
            const current = await this.#app.backend.noteHashes(known).catch(() => []);
            current.forEach((hash, i) => hashes.set(known[i], hash));
          }
        }
        let chars = 0;
        await parallel(() => cursor < end && chars < 2 * 1024 * 1024, async () => {
          const snapshot = await read(paths[cursor++]);
          if (!snapshot) {
            completed++;
            return;
          }
          chars += snapshot.text.length;
          snapshots.push(snapshot);
        });
        if (!active()) break;
        const pending = snapshots.map(({ text, path, config }) =>
          formatNoteText(text, titleAbove(path), this.#app.backend, path, { batch, config: config ?? undefined }).catch(() => null),
        );
        let index = 0;
        await parallel(() => index < pending.length, async () => {
          const i = index++;
          const result = await pending[i];
          if (result) await commit(snapshots[i], result);
          else failed++;
          completed++;
        });
      }
    } finally {
      clearInterval(timer);
      if (progress && this.#app.ui.notice?.seq === progress) this.#app.ui.notice = null;
    }
    if (!active()) return changed;
    const notes = (n: number) => (n === 1 ? "1 note" : `${n} notes`);
    const summary = [];
    if (changed) summary.push(`Formatted ${notes(changed)}`);
    if (failed) summary.push(`Couldn't fully format ${notes(failed)}`);
    if (skipped) summary.push(`Skipped ${notes(skipped)}`);
    if (summary.length) this.#app.notify(summary.join(". "));
    return changed;
  }
}
