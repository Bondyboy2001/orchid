// Open notes: loading, autosave (a moment after the last edit, and at least
// every 2 s of typing without a pause), and what to do
// when the file changes on disk: a clean note reloads silently, and a note
// with unsaved edits merges the two (via `diffWasm`), then saves.
import { type Backend, isBackendError, type NoteContent, type VaultEvent } from "../ipc";
import { movedPath, titleAbove, under } from "../paths";
import { errorMessage } from "../primitives/errorMessage";

/** The longest a note's edits wait for a pause in the typing to be saved. */
const MAX_UNSAVED_MS = 2000;

type DocStatus = "loading" | "ready" | "deleted" | "error";

/** An editor showing a document. */
export interface Attached {
  getText(): string;
  /** The editor text without flattening it (an immutable rope/tree). */
  getSnapshot?(): { toString(): string };
  /** Replace the editor's whole text (with a minimal change, to keep the
   *  cursor); `flash` briefly highlights what changed. */
  replace(text: string, options?: { flash?: boolean; reveal?: boolean }): void;
  /** Type `text` over the selection, as the user would (reports the change itself). */
  insert?(text: string): void;
  /** When the editor last had focus (ms timestamp). */
  focusedAt?: number;
}

const RETRY_MS = 2000;

export class Doc {
  path = $state("");
  status = $state<DocStatus>("loading");
  dirty = $state(false);
  saving = $state(false);
  error = $state<string | null>(null);
  /** Text as last read from or saved to disk (editors start from it; the
   *  base a merge compares both sides with). */
  loadedText = "";
  /** Text of the last editor to close, until it is saved or replaced. An
   *  editor snapshot stays unflattened until text is actually needed. */
  detachedText: string | { toString(): string } | null = null;
  /** Hash of the text on disk; reactive, so an HTML preview reloads on save. */
  baseHash = $state("");
  version = 0;
  /** Bumped whenever the text changes (typing, app edits, reloads), for
   *  views that follow the text, such as the outline. */
  revision = $state(0);
  /** Line (0-based) of the cursor in the editor last moved, so the outline
   *  can show which section it is in; null until an editor reports one. */
  cursorLine = $state<number | null>(null);
  /** The first line showing in its editor, once it's scrolled away from the cursor. */
  topLine = $state<number | null>(null);
  /** Text is selected in the editor last moved (for Ask Copilot). */
  selected = $state(false);
  views = new Set<Attached>();
  #textAt: { revision: number; text: string } | null = null;
  #loading: Promise<void> | null = null;
  #backend: Backend;

  #onLoad: (doc: Doc) => void | Promise<void>;

  constructor(path: string, backend: Backend, onLoad: (doc: Doc) => void | Promise<void>) {
    this.path = path;
    this.#backend = backend;
    this.#onLoad = onLoad;
  }

  load(): Promise<void> {
    this.#loading ??= this.#read();
    return this.#loading;
  }

  /** Read a document that failed to open again (an iCloud file that wasn't
   *  downloaded yet, a timeout). */
  retry(): Promise<void> {
    if (this.status !== "error") return this.load();
    this.status = "loading";
    this.error = null;
    this.#loading = this.#read();
    return this.#loading;
  }

  async #read() {
    // Renamed before the read reached the disk (a new file named just as it
    // opens): read it again by its new name.
    let path, read;
    do {
      path = this.path;
      read = await this.#backend.readNote(path).then((note) => ({ note }), (e: unknown) => ({ error: errorMessage(e) }));
    } while (this.path !== path);
    if ("error" in read) {
      this.status = "error";
      this.error = read.error;
      return;
    }
    this.loadedText = read.note.text;
    this.baseHash = read.note.hash;
    this.#textAt = null;
    await this.#onLoad(this);
    this.status = "ready";
  }

  text(): string {
    if (this.status === "ready" && this.#textAt?.revision === this.revision) return this.#textAt.text;
    const [view] = this.views;
    const text = view ? view.getText() : (this.detachedText?.toString() ?? this.loadedText);
    if (this.status === "ready") this.#textAt = { revision: this.revision, text };
    return text;
  }

  /** Put `text` in every editor, or keep it for the next one. */
  show(text: string, options?: { flash?: boolean; reveal?: boolean }) {
    if (this.views.size > 0) for (const v of this.views) v.replace(text, options);
    else this.detachedText = text;
  }

  /** Show `text` in every editor and treat it as what is on disk. The
   *  change is highlighted: it came from elsewhere (an agent, another app). */
  replaceAll(text: string, hash: string) {
    this.loadedText = text;
    this.detachedText = null;
    this.baseHash = hash;
    for (const v of this.views) v.replace(text, { flash: true });
    this.revision++;
  }
}

export class Documents {
  #docs = new Map<string, Doc>();
  #timers = new Map<Doc, ReturnType<typeof setTimeout>>();
  #inflight = new Map<Doc, Promise<void>>();
  #externalSeq = new Map<Doc, number>();
  /** When each note's oldest unsaved edit was made. */
  #since = new Map<Doc, number>();
  #imageCleanup?: ReturnType<typeof setTimeout>;
  #closed = false;
  #paused = false;
  #onTrouble: () => void;
  #onSaveError: (path: string, message: string) => void;
  #userEditListeners = new Set<(path: string) => void>();
  #backend: Backend;
  #autosaveMs: number;

  /** `onTrouble` runs when a save fails in a way that may mean the vault
   *  folder itself is gone (not found / I/O error); `onSaveError` when a
   *  note's saves start failing (once, not on every retry). */
  constructor(
    backend: Backend,
    {
      autosaveMs,
      onTrouble = () => {},
      onSaveError = () => {},
    }: { autosaveMs: number; onTrouble?: () => void; onSaveError?: (path: string, message: string) => void },
  ) {
    this.#backend = backend;
    this.#autosaveMs = autosaveMs;
    this.#onTrouble = onTrouble;
    this.#onSaveError = onSaveError;
  }

  /** Stop writing (the vault folder is unavailable); edits stay unsaved. */
  pause() {
    this.#paused = true;
    for (const t of this.#timers.values()) clearTimeout(t);
  }

  /** Writing is possible again: save what piled up. */
  async resume() {
    this.#paused = false;
    await this.flush();
  }

  /** Forget documents at or under `path` without saving (the user deleted them). */
  discard(path: string) {
    for (const [p, doc] of [...this.#docs]) {
      if (under(p, path)) {
        clearTimeout(this.#timers.get(doc));
        this.#timers.delete(doc);
        this.#since.delete(doc);
        doc.dirty = false;
        this.#docs.delete(p);
      }
    }
  }

  /**
   * Change an open note's text as if typed (it then autosaves), so an edit
   * made by an app action never has to be merged with the note's own editor.
   * Returns false if the note isn't open here (the caller writes to disk).
   */
  edit(path: string, transform: (text: string) => string | null, { flash = false, reveal = false, user = true }: { flash?: boolean; reveal?: boolean; user?: boolean } = {}): boolean {
    const doc = this.#docs.get(path);
    if (!doc || doc.status !== "ready") return false;
    const next = transform(doc.text());
    if (next === null) return true;
    doc.show(next, { flash, reveal });
    this.changed(path, user);
    return true;
  }

  /**
   * Insert `text` at the cursor of the note's most recently focused editor,
   * or append it if no editor shows the note. False if the note isn't open.
   */
  insert(path: string, text: string): boolean {
    const doc = this.#docs.get(path);
    if (!doc || doc.status !== "ready") return false;
    let target: Attached | null = null;
    for (const v of doc.views) if (v.insert && (!target || (v.focusedAt ?? 0) > (target.focusedAt ?? 0))) target = v;
    if (target) {
      target.insert!(text);
      return true;
    }
    return this.edit(path, (current) => (current && !current.endsWith("\n") ? `${current}\n${text}` : current + text));
  }

  /** The text of an open, loaded note (unsaved edits included), or null. */
  openText(path: string): string | null {
    const doc = this.#docs.get(path);
    return doc && doc.status === "ready" ? doc.text() : null;
  }

  /** Look up an already-tracked document without allocating or starting a load. */
  peek(path: string): Doc | undefined {
    return this.#docs.get(path);
  }

  get(path: string): Doc {
    let doc = this.#docs.get(path);
    if (!doc) {
      doc = new Doc(path, this.#backend, (d) => this.#loaded(d));
      this.#docs.set(path, doc);
    }
    return doc;
  }

  /** Register an editor; returns the function that unregisters it. */
  attach(path: string, view: Attached): () => void {
    const doc = this.get(path);
    doc.views.add(view);
    doc.detachedText = null;
    return () => {
      doc.views.delete(view);
      // Keep the last editor's text so unsaved edits still save, without
      // flattening a long note just because its tab was left.
      if (doc.views.size === 0) doc.detachedText = view.getSnapshot?.() ?? view.getText();
    };
  }

  loaded(): string[] {
    return [...this.#docs.keys()];
  }

  /** Forget a document no tab shows any more (unsaved edits are saved first). */
  async release(path: string) {
    const doc = this.#docs.get(path);
    if (!doc || doc.views.size > 0) return;
    if (doc.dirty) await this.save(doc);
    if (doc.views.size > 0 || doc.dirty || this.#docs.get(doc.path) !== doc) return;
    this.#docs.delete(doc.path);
    return doc;
  }

  changed(path: string, user = true) {
    if (user) this.userEdited(path);
    const doc = this.get(path);
    doc.version++;
    doc.revision++;
    doc.dirty = true;
    const since = this.#since.get(doc) ?? Date.now();
    this.#since.set(doc, since);
    this.#schedule(doc, Math.max(0, Math.min(this.#autosaveMs, since + MAX_UNSAVED_MS - Date.now())));
  }

  /** `path` was changed by the user through Orchid: not by the copilot. */
  userEdited(path: string) {
    for (const listener of [...this.#userEditListeners]) listener(path);
  }

  /** Hear of the user's edits to notes (typing, drawing, table cells). */
  onUserEdit(listener: (path: string) => void): () => void {
    this.#userEditListeners.add(listener);
    return () => this.#userEditListeners.delete(listener);
  }

  /** Save every unsaved document now (or just `path` when given), including
   *  waiting for saves already under way (window blur, vault switch, quit). */
  async flush(path?: string) {
    // A save that finds the file changed on disk merges, leaving the merged
    // text to save: go round again for it.
    for (let round = 0; round < 3; round++) {
      const target = path !== undefined ? this.#docs.get(path) : undefined;
      const due = path !== undefined
        ? (target && (target.dirty || this.#inflight.has(target)) ? [target] : [])
        : [...this.#docs.values()].filter((d) => d.dirty || this.#inflight.has(d));
      if (!due.length) return;
      await Promise.all(due.map((d) => this.save(d)));
    }
  }

  unsaved(): Doc[] {
    return [...this.#docs.values()].filter((d) => d.dirty || d.error !== null);
  }

  /** Stop all timers and refuse further saves (the vault is closing). */
  dispose() {
    this.#closed = true;
    clearTimeout(this.#imageCleanup);
    for (const t of this.#timers.values()) clearTimeout(t);
    this.#timers.clear();
  }

  async save(doc: Doc): Promise<void> {
    if (this.#closed || this.#paused) return;
    const running = this.#inflight.get(doc);
    if (running) {
      await running;
      return doc.dirty && doc.status === "ready" ? this.save(doc) : undefined;
    }
    clearTimeout(this.#timers.get(doc));
    if (!doc.dirty || doc.status === "loading") return;
    const write = this.#write(doc);
    this.#inflight.set(doc, write);
    try {
      await write;
    } finally {
      this.#inflight.delete(doc);
    }
  }

  async #write(doc: Doc) {
    this.#since.delete(doc);
    doc.saving = true;
    const version = doc.version;
    const path = doc.path;
    const text = doc.text();
    try {
      if (doc.status === "deleted") {
        doc.baseHash = await this.#backend.createNote(path, text);
        doc.loadedText = text;
        doc.status = "ready";
        this.#saved(doc, version);
        return;
      }
      const result = await this.#backend.writeNote(path, text, doc.baseHash);
      if (result.status === "written") {
        doc.baseHash = result.hash;
        doc.loadedText = text;
        this.#saved(doc, version);
      } else {
        // Attempt an atomic 3-way merge in Rust in one round-trip before
        // falling back to the editor-side conflict merge.
        const merged = await this.#backend.writeNoteMerged(path, text, doc.baseHash, doc.loadedText);
        if (merged.status === "written") {
          doc.baseHash = merged.hash;
          doc.loadedText = text;
          this.#saved(doc, version);
        } else if (merged.status === "merged" && doc.version !== version) {
          // Typed meanwhile: that goes into the merged text, never under it.
          doc.loadedText = text;
          await this.#merge(doc, merged);
        } else if (merged.status === "merged") {
          doc.baseHash = merged.hash;
          doc.loadedText = merged.text;
          if (merged.text !== text) doc.show(merged.text, { flash: true });
          doc.revision++;
          this.#saved(doc, version);
        } else {
          await this.#merge(doc); // true overlapping lines
        }
      }
    } catch (e) {
      if (isBackendError(e, "alreadyExists")) {
        await this.#merge(doc); // recreated elsewhere meanwhile: never overwrite it
      } else if (isBackendError(e, "notFound")) {
        if (doc.path !== path) {
          this.#schedule(doc, 0); // renamed while saving: save at the new path
          return;
        }
        doc.status = "deleted";
        this.#onTrouble();
        this.#schedule(doc, RETRY_MS);
      } else {
        if (doc.error === null) this.#onSaveError(doc.path, errorMessage(e));
        doc.error = errorMessage(e);
        if (isBackendError(e, "io")) this.#onTrouble();
        this.#schedule(doc, RETRY_MS); // never drop the user's text
      }
    } finally {
      doc.saving = false;
    }
  }

  /** Re-read an open document from disk (reload if clean, merge if dirty). */
  async reload(path: string) {
    const doc = this.#docs.get(path);
    if (doc && doc.status !== "loading") await this.#external(doc);
  }

  /** Take in a change to open document `path` on disk that the vault
   *  watcher hasn't brought yet (an agent's own write, a moment ago). */
  async catchUp(path: string) {
    const doc = this.#docs.get(path);
    if (!doc || doc.status === "loading") return;
    const note = await this.#backend.readNote(path);
    if (note.hash !== doc.baseHash) await this.#external(doc, note);
  }

  apply(event: VaultEvent) {
    switch (event.type) {
      case "modified": {
        const doc = this.#docs.get(event.path);
        if (!doc || event.origin === "local" || doc.status === "loading") return;
        if (event.hash === doc.baseHash) return;
        void this.#external(doc);
        break;
      }
      case "renamed":
        for (const [path, doc] of [...this.#docs]) {
          const moved = movedPath(path, event.from, event.to);
          if (moved === null) continue;
          this.#docs.delete(path);
          doc.path = moved;
          this.#docs.set(moved, doc);
        }
        break;
      case "removed":
        for (const [path, doc] of this.#docs) {
          if (under(path, event.path)) doc.status = "deleted";
        }
        break;
      case "added": {
        // Deleted, then back (git stash pop, sync tools): reload or merge.
        // (Not while we're saving it: that "added" is our own re-creation.)
        const doc = this.#docs.get(event.path);
        if (doc?.status === "deleted" && !doc.saving) void this.#external(doc);
        break;
      }
    }
  }

  async #external(doc: Doc, note?: NoteContent) {
    const seq = (this.#externalSeq.get(doc) ?? 0) + 1;
    this.#externalSeq.set(doc, seq);
    try {
      const writing = this.#inflight.get(doc);
      if (writing) await writing;
      if (this.#closed || this.#externalSeq.get(doc) !== seq) return;
      note ??= await this.#backend.readNote(doc.path);
      if (this.#closed || this.#externalSeq.get(doc) !== seq) return;
      if (note.hash === doc.baseHash && doc.status === "ready") return;
      if (doc.dirty) {
        await this.#merge(doc, note);
        return;
      }
      doc.replaceAll(note.text, note.hash);
      doc.status = "ready";
    } catch {
      // Transient I/O error or file removed before readNote completed.
    }
  }

  /** The file changed on disk while `doc` has unsaved edits: keep both
   *  sides' changes (the editor's where they touch the same lines), show
   *  the result, and save it. */
  async #merge(doc: Doc, disk?: NoteContent) {
    const [resolvedDisk, { merge3Wasm }] = await Promise.all([
      disk ? Promise.resolve(disk) : this.#backend.readNote(doc.path),
      import("./diffWasm"),
    ]);
    disk = resolvedDisk;
    const mine = doc.text();
    const merged = merge3Wasm(doc.loadedText, mine, disk.text);
    if (merged !== mine) doc.show(merged, { flash: true });
    doc.loadedText = disk.text;
    doc.baseHash = disk.hash;
    doc.status = "ready";
    doc.revision++;
    doc.version++; // a save under way doesn't mark the merged text saved
    doc.dirty = merged !== disk.text;
    if (doc.dirty) this.#schedule(doc, 0);
  }

  /** A note just read: a heading at its top repeating its name (shown above
   *  it) goes before any editor shows it, saved straight away so an edit
   *  made elsewhere soon after reloads rather than merging. */
  async #loaded(doc: Doc) {
    const title = titleAbove(doc.path);
    if (title === undefined) return;
    const disk = doc.loadedText;
    // Fast skip when the top of the note cannot contain a title heading.
    if (!/(?:^|\n)[ \t]*(?:#|={2,})/.test(disk.slice(0, 4096))) return;
    const { titleHeadingChange } = await import("../editor/format");
    if (doc.loadedText !== disk || doc.dirty) return;
    const heading = titleHeadingChange(disk, title);
    if (!heading) return;
    const next = disk.slice(0, heading.from) + disk.slice(heading.to);
    doc.show(next);
    this.changed(doc.path);
    this.#schedule(doc, 0);
  }

  async cleanRemovedImages() {
    if (!this.#imageCleanup || this.#paused || this.#closed || this.unsaved().length || this.#inflight.size) return;
    clearTimeout(this.#imageCleanup);
    this.#imageCleanup = undefined;
    await this.#backend.trashRemovedImages?.().catch((error) => console.warn("Could not check removed images", error));
  }

  #saved(doc: Doc, version: number) {
    // Give undo and a cut into another note time to settle before checking the vault.
    if (this.#backend.trashRemovedImages && !this.#closed) {
      clearTimeout(this.#imageCleanup);
      this.#imageCleanup = setTimeout(() => void this.cleanRemovedImages(), 2000);
    }
    doc.error = null;
    if (doc.version === version) doc.dirty = false;
    else this.#schedule(doc, this.#autosaveMs); // edited during the save
  }

  #schedule(doc: Doc, ms: number) {
    if (this.#closed || this.#paused) return;
    clearTimeout(this.#timers.get(doc));
    this.#timers.set(doc, setTimeout(() => void this.save(doc), ms));
  }
}
