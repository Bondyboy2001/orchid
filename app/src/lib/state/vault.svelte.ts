// The open vault: its tree (kept current by applying vault events as
// diffs, never refetched), folder expansion, and indexing status.
import type { Backend, VaultEvent, VaultInfo } from "../ipc";
import type { FileKind } from "@orchid/shared/gen/FileKind";
import { ATTACHMENTS, byName, compareNames, displayName, fileName, fold, iconName, isHiddenPath, isHiddenPdfPath, joinPath, linkKey, parentOf } from "../paths";
import { tryVaultOrder } from "../wasm/vaultOrderRef";
import { LinkIndex, relativeFirst, splitLink } from "./resolver";

interface Row {
  path: string;
  /** File name; notes drop `.md`. */
  name: string;
  kind: FileKind;
  depth: number;
  expanded: boolean;
  /** 1-based position among visible siblings in the same folder (`aria-posinset`). */
  pos: number;
  /** Total visible siblings in the same folder (`aria-setsize`). */
  size: number;
}

/** Renames the app made and applied itself, whose events from the shell
 *  are still to come: those events are dropped, so a late one can't undo a
 *  quick rename back (A→B, B→A). Entries expire in case none comes. */
class OwnRenames {
  #pending: { from: string; to: string; until: number }[] = [];

  expect(from: string, to: string) {
    this.#pending.push({ from, to, until: Date.now() + 10_000 });
  }

  /** Forget an expectation (the rename failed). */
  cancel(from: string, to: string) {
    const i = this.#pending.findIndex((p) => p.from === from && p.to === to);
    if (i >= 0) this.#pending.splice(i, 1);
  }

  /** Whether `event` is the echo of one of our renames (it is then used up). */
  isEcho(event: VaultEvent): boolean {
    if (this.#pending.length === 0) return false;
    const now = Date.now();
    this.#pending = this.#pending.filter((p) => p.until > now);
    if (event.type !== "renamed" || this.#pending.length === 0) return false;
    const i = this.#pending.findIndex((p) => p.from === event.from && p.to === event.to);
    if (i < 0) return false;
    this.#pending.splice(i, 1);
    return true;
  }
}

export class VaultStore {
  info = $state<VaultInfo | null>(null);
  ready = $state(false);
  // Plain maps + a version counter: one change re-sorts only the folder it
  // touched, and `rows` walks only expanded folders (a first index sends one
  // event per file; this keeps each one cheap at 50k files).
  #kinds = new Map<string, FileKind>();
  #children = new Map<string, Set<string>>();
  #sorted = new Map<string, string[]>();
  #showHidden = new Set<string>();
  #hiddenKinds = new Map<string, FileKind>();
  #hiddenChildren = new Map<string, Set<string>>();
  #expanded = new Set<string>();
  #expandedVersion = $state(0);
  #version = $state(0);
  /** Files added, removed or renamed, ready or not: pickers and completions
   *  follow this. `linksVersion` is only for what link resolution can answer. */
  #filesVersion = $state(0);
  /** Which link targets exist; `#linksVersion` changes when that can have
   *  changed (files added, removed or renamed once ready; indexing done). */
  #links = new LinkIndex();
  #linksBuilt = true;
  #linksVersion = $state(0);
  /** The file whose text last changed on disk (a fresh object each time). */
  #lastModified = $state<{ path: string } | null>(null);
  /** Our own renames, applied already (see `OwnRenames`). */
  readonly ownRenames = new OwnRenames();
  /** The vault folder has gone (unmounted, renamed, evicted); polling for it. */
  unavailable = $state(false);
  #poll: ReturnType<typeof setInterval> | undefined;
  #unlisten: (() => void) | null = null;
  #attachGen = 0;
  #backend: Backend;

  constructor(backend: Backend) {
    this.#backend = backend;
  }

  /** Visible rows: folders first, then names; children of expanded folders only. */
  rows = $derived.by(() => {
    void this.#version;
    const rows: Row[] = [];
    const walk = (dir: string, depth: number) => {
      const showHidden = this.#showHidden.has(dir) || isHiddenPath(dir);
      const indexed = this.#sortedChildren(dir);
      if (!showHidden) {
        const size = dir === "" && this.#kinds.has(ATTACHMENTS) ? indexed.length - 1 : indexed.length;
        let pos = 0;
        for (const path of indexed) {
          if (path === ATTACHMENTS) continue; // hidden: pasted images live there
          const kind = this.#kinds.get(path)!;
          const expanded = kind === "folder" && this.#expanded.has(path);
          rows.push({ path, name: displayName(path), kind, depth, expanded, pos: ++pos, size });
          if (expanded) walk(path, depth + 1);
        }
        return;
      }
      const hidden = this.#hiddenChildren.get(dir);
      const children = hidden && hidden.size > 0 ? this.#mergeChildren(indexed, hidden) : indexed;
      const size = children.length;
      let pos = 0;
      for (const path of children) {
        const kind = this.#kinds.get(path) ?? this.#hiddenKinds.get(path)!;
        const expanded = kind === "folder" && this.#expanded.has(path);
        rows.push({ path, name: displayName(path), kind, depth, expanded, pos: ++pos, size });
        if (expanded) walk(path, depth + 1);
      }
    };
    walk("", 0);
    return rows;
  });

  async open(path: string, onEvent?: (events: VaultEvent[]) => void) {
    await this.close();
    const info = await this.#backend.openVault(path);
    await this.attach(info, onEvent);
  }

  /** Show a vault the shell already has open (app reload or command-line
   *  launch) without reopening it, which would cancel and redo indexing. */
  async attach(info: VaultInfo, onEvent?: (events: VaultEvent[]) => void) {
    const gen = ++this.#attachGen;
    // Start listening immediately, but don't block initial tree render on the
    // event-registration IPC roundtrip when `tree` and `isReady` are already
    // prefetched from `prepaint.js`.
    void this.#backend
      .onVaultEvent((events) => {
        if (this.#attachGen !== gen) return;
        const kept = events.filter((e) => !this.ownRenames.isEcho(e));
        if (kept.length === 0) return;
        this.applyBatch(kept);
        onEvent?.(kept);
      })
      .then((unlisten) => {
        if (this.#attachGen === gen) this.#unlisten = unlisten;
        else unlisten();
      });
    const [tree, ready] = await Promise.all([
      this.#backend.tree(),
      this.#backend.isReady(),
    ]);
    if (this.#attachGen !== gen) return;
    // Defer LinkIndex construction off the initial attach critical path; `#ensureLinks()`
    // builds it synchronously if `label()` or `resolves()` runs before idle.
    const bulkEmpty = this.#kinds.size === 0 && this.#sorted.size === 0;
    if (bulkEmpty) {
      this.#links.clear();
      this.#linksBuilt = false;
      for (const e of tree) {
        const path = e.path;
        this.#kinds.set(path, e.kind);
        const parent = parentOf(path);
        let siblings = this.#children.get(parent);
        if (!siblings) {
          siblings = new Set();
          this.#children.set(parent, siblings);
        }
        siblings.add(path);
      }
    } else {
      for (const e of tree) this.#add(e.path, e.kind, true);
    }
    this.#version++;
    this.#filesVersion++;
    this.#linksVersion++;
    if (ready) this.ready = true;
    // Publish `info` only after the tree is populated so App.svelte mounts the
    // shell, FileTree, and restored workspace in a single reactive pass.
    this.info = info;
  }

  async close() {
    this.#attachGen++;
    clearInterval(this.#poll);
    this.unavailable = false;
    this.#unlisten?.();
    this.#unlisten = null;
    if (this.info) await this.#backend.closeVault();
    this.info = null;
    this.ready = false;
    this.#kinds.clear();
    this.#children.clear();
    this.#sorted.clear();
    this.#showHidden.clear();
    this.#hiddenKinds.clear();
    this.#hiddenChildren.clear();
    this.#loadingHidden.clear();
    this.#expanded.clear();
    this.#links.clear();
    this.#linksBuilt = true;
    this.#version++;
    this.#expandedVersion++;
    this.#filesVersion++;
    this.#linksVersion++;
  }

  /** Called when availability changes (the app pauses and resumes saving). */
  onAvailability: (available: boolean) => void = () => {};
  #checking = false;

  /** If the vault folder is gone, show "unavailable" and poll every 2 s;
   *  once it is back, rescan. Safe to call repeatedly. */
  async checkAvailable() {
    if (this.unavailable || this.#checking) return;
    this.#checking = true;
    try {
      if (await this.#backend.vaultAvailable()) return;
    } finally {
      this.#checking = false;
    }
    if (this.unavailable) return;
    this.unavailable = true;
    this.onAvailability(false);
    clearInterval(this.#poll);
    this.#poll = setInterval(async () => {
      try {
        if (!(await this.#backend.vaultAvailable())) return;
        await this.#backend.rescan();
      } catch {
        return; // keep polling
      }
      clearInterval(this.#poll);
      this.unavailable = false;
      this.onAvailability(true);
    }, 2000);
  }

  has(path: string) {
    void this.#filesVersion;
    return this.#kinds.has(path);
  }

  get entryCount() {
    void this.#filesVersion;
    return this.#kinds.size;
  }

  /** The name shown beside `path`'s icon (`iconName`); a path outside the
   *  vault counts as a file. */
  name(path: string) {
    void this.#filesVersion; // files come, go or are renamed (and so `#kinds`)
    return iconName(path, this.#kinds.get(path) === "folder");
  }

  #ensureLinks() {
    if (this.#linksBuilt) return;
    this.#linksBuilt = true;
    for (const [path, kind] of this.#kinds) {
      if (kind !== "folder") this.#links.insert(path);
    }
  }

  #unbuiltShared: { version: number; map: Map<string, boolean> } | null = null;

  #sharesNameUnbuilt(path: string): boolean {
    const version = this.#filesVersion;
    let cache = this.#unbuiltShared;
    if (!cache || cache.version !== version) {
      cache = { version, map: new Map() };
      this.#unbuiltShared = cache;
    }
    const wantKey = linkKey(path);
    const hit = cache.map.get(wantKey);
    if (hit !== undefined) return hit;
    // Bulk label queries (e.g. several open tabs) amortize better by building the full LinkIndex once.
    if (cache.map.size >= 2) {
      this.#unbuiltShared = null;
      this.#ensureLinks();
      return this.#links.sharesName(path);
    }
    let first: string | undefined;
    let shared = false;
    for (const [p, kind] of this.#kinds) {
      if (kind === "folder" || linkKey(p) !== wantKey) continue;
      const folded = fold(p);
      if (first === undefined) first = folded;
      else if (first !== folded) {
        shared = true;
        break;
      }
    }
    cache.map.set(wantKey, shared);
    return shared;
  }

  /** `path`'s `name`, led by its folder's when another file in the vault has
   *  the same name: every application's "Job advert" is told apart. */
  label(path: string) {
    const name = this.name(path);
    const folder = fileName(parentOf(path));
    if (!folder) return name;
    const shared = this.#linksBuilt ? this.#links.sharesName(path) : this.#sharesNameUnbuilt(path);
    return shared ? `${folder} / ${name}` : name;
  }

  kind(path: string) {
    void this.#filesVersion;
    void this.#version;
    return this.#kinds.get(path) ?? this.#hiddenKinds.get(path);
  }

  /** `path` spelled the way the vault already spells it: each existing folder
   *  or file along it is matched ignoring case, as the disk does. */
  canonical(path: string): string {
    void this.#filesVersion;
    let out = "";
    for (const part of path.split("/")) {
      const want = out ? `${out}/${part}` : part;
      if (this.#kinds.has(want)) {
        out = want;
        continue;
      }
      const folded = fold(want);
      let match: string | undefined;
      for (const child of this.#children.get(out) ?? []) {
        if (fold(child) === folded) {
          match = child;
          break;
        }
      }
      out = match ?? want;
    }
    return out;
  }

  /** The file whose text last changed on disk: its links may have (Linked from asks again). */
  get lastModified() {
    return this.#lastModified;
  }

  /** Changes whenever files appear, go or are renamed (for pickers/completions). */
  get filesVersion() {
    return this.#filesVersion;
  }

  /** Changes whenever link targets may have appeared or gone (for restyling links). */
  get linksVersion() {
    void this.ready; // `resolves` answers differently once ready
    return this.#linksVersion;
  }

  #loadingHidden = new Set<string>();

  /** Whether a link to `target` (as written in note `from`, `#subpath`
   *  allowed) names an existing file, as the core would resolve it.
   *  Everything counts as resolved until the first index is done. */
  resolves(from: string, target: string, markdown: boolean): boolean {
    if (!this.ready) return true;
    this.#ensureLinks();
    if (this.#links.resolves(from, target, markdown)) return true;
    const { file } = splitLink(target, markdown);
    if (!file) return false;
    const candidate =
      relativeFirst(markdown, file) && !file.startsWith("/")
        ? joinPath(parentOf(from), file)
        : file.replace(/^\/+/, "");
    if (!candidate || !isHiddenPdfPath(candidate)) return false;
    const dir = parentOf(candidate);
    const loaded = this.#hiddenChildren.get(dir);
    if (loaded) {
      const want = fold(candidate);
      for (const entry of loaded) {
        if (fold(entry) === want) return true;
      }
      return false;
    }
    if (!this.#loadingHidden.has(dir)) {
      this.#loadingHidden.add(dir);
      void this.#loadHidden(dir).finally(() => this.#loadingHidden.delete(dir));
    }
    return true;
  }

  #byName: { version: number; map: Map<string, string[]> } | null = null;

  /** Files (not folders) whose file name is `name`, ignoring case. */
  named(name: string): string[] {
    const version = this.#filesVersion;
    if (this.#byName?.version !== version) {
      const map = new Map<string, string[]>();
      for (const [p, k] of this.#kinds) {
        if (k === "folder") continue;
        const key = fold(fileName(p));
        let bucket = map.get(key);
        if (!bucket) {
          bucket = [];
          map.set(key, bucket);
        }
        bucket.push(p);
      }
      this.#byName = { version, map };
    }
    return this.#byName.map.get(fold(name))?.slice() ?? [];
  }

  /** Every file path (notes and attachments), for pickers. */
  files(): readonly string[] {
    return this.#lists().files;
  }

  /** Every note path, for pickers. */
  notes(): readonly string[] {
    return this.#lists().notes;
  }

  /** `files()` and `notes()` as of `filesVersion`: pickers ask on every
   *  keystroke, and the lists change only when files appear, go or rename.
   *  Callers must not mutate. */
  #listed: { version: number; files: string[]; notes: string[] } | null = null;
  #lists() {
    const version = this.#filesVersion;
    if (this.#listed?.version !== version) {
      const files: string[] = [];
      const notes: string[] = [];
      for (const [p, k] of this.#kinds) {
        if (k === "folder") continue;
        files.push(p);
        if (k === "note") notes.push(p);
      }
      this.#listed = { version, files, notes };
    }
    return this.#listed;
  }

  /** How many files `folder` holds, those in its subfolders included. */
  fileCount(folder: string): number {
    const version = this.#filesVersion;
    if (this.#counts?.version !== version) {
      const map = new Map<string, number>();
      for (const [p, k] of this.#kinds) {
        if (k === "folder") continue;
        for (let dir = parentOf(p); dir; dir = parentOf(dir)) map.set(dir, (map.get(dir) ?? 0) + 1);
      }
      this.#counts = { version, map };
    }
    return this.#counts.map.get(folder) ?? 0;
  }
  #counts: { version: number; map: Map<string, number> } | null = null;

  toggle(folder: string) {
    if (this.#expanded.has(folder)) {
      this.#expanded.delete(folder);
    } else {
      this.#expanded.add(folder);
      if (this.#showHidden.has(folder) || isHiddenPath(folder)) {
        void this.#loadHidden(folder).catch(() => {});
      }
    }
    this.#version++;
    this.#expandedVersion++;
  }

  showsHidden(folder: string): boolean {
    void this.#version;
    return this.#showHidden.has(folder);
  }

  async toggleHidden(folder: string) {
    if (this.#showHidden.has(folder)) {
      this.#showHidden.delete(folder);
      const prefix = folder ? `${folder}/.` : ".";
      let expandedChanged = false;
      for (const p of [...this.#expanded]) {
        if (p.startsWith(prefix)) {
          this.#expanded.delete(p);
          expandedChanged = true;
        }
      }
      this.#version++;
      if (expandedChanged) this.#expandedVersion++;
      return;
    }
    await this.#loadHidden(folder);
    this.#showHidden.add(folder);
    if (folder !== "" && !this.#expanded.has(folder)) {
      this.#expanded.add(folder);
      this.#expandedVersion++;
    }
    this.#version++;
  }

  async loadCompanionPdf(path: string) {
    if (!isHiddenPdfPath(path) || this.kind(path)) return;
    await this.#loadHidden(parentOf(path));
    if (!this.kind(path)) throw new Error("The companion PDF is no longer available.");
  }

  /** Whether `path` can be opened: a file in the vault, or a PDF in a hidden
   *  `.pdf/` folder, made known here so its tab can show it. */
  async canOpen(path: string): Promise<boolean> {
    if (this.has(path) || !isHiddenPdfPath(path)) return this.has(path);
    return this.loadCompanionPdf(path).then(() => true, () => false);
  }

  async #loadHidden(dir: string) {
    const gen = this.#attachGen;
    const entries = (await this.#backend.listHidden?.(dir)) ?? [];
    if (this.#attachGen !== gen) return;
    const prev = this.#hiddenChildren.get(dir);
    const next = new Set<string>();
    for (const e of entries) {
      next.add(e.path);
      this.#hiddenKinds.set(e.path, e.kind);
    }
    if (prev) {
      for (const old of prev) {
        if (!next.has(old)) this.#hiddenKinds.delete(old);
      }
    }
    this.#hiddenChildren.set(dir, next);
    this.#version++;
    this.#linksVersion++;
  }

  /** A hidden file or folder is back at `path` (no event tells of it): list
   *  it if its folder shows what's hidden. */
  async hiddenRestored(path: string) {
    const dir = parentOf(path);
    if (this.#hiddenChildren.has(dir)) await this.#loadHidden(dir);
  }

  #clearHiddenUnder(path: string) {
    const prefix = `${path}/`;
    for (const dir of [...this.#showHidden]) {
      if (dir === path || dir.startsWith(prefix)) this.#showHidden.delete(dir);
    }
    for (const [dir, children] of [...this.#hiddenChildren]) {
      if (dir === path || dir.startsWith(prefix)) {
        for (const c of children) this.#hiddenKinds.delete(c);
        this.#hiddenChildren.delete(dir);
      }
    }
    this.#hiddenKinds.delete(path);
  }

  /** The expanded folders, for saving between launches. */
  get expandedFolders(): string[] {
    void this.#expandedVersion;
    return [...this.#expanded].sort();
  }

  #expand(folders: Iterable<string>) {
    const before = this.#expanded.size;
    for (const p of folders) this.#expanded.add(p);
    if (this.#expanded.size === before) return;
    this.#version++;
    this.#expandedVersion++;
  }

  restoreExpanded(folders: unknown) {
    if (Array.isArray(folders)) this.#expand(folders.filter((p) => this.#kinds.get(p) === "folder"));
  }

  /** Whether any folder is expanded (the tree's fold-all toggle). */
  get anyExpanded() {
    void this.#expandedVersion;
    return this.#expanded.size > 0;
  }

  expandAll() {
    this.#expand([...this.#kinds].flatMap(([path, kind]) => (kind === "folder" ? [path] : [])));
  }

  collapseAll() {
    if (this.#expanded.size === 0) return;
    this.#expanded.clear();
    this.#version++;
    this.#expandedVersion++;
  }

  /** Expand every folder above `path` so it is visible. */
  reveal(path: string) {
    const above: string[] = [];
    for (let p = parentOf(path); p; p = parentOf(p)) above.push(p);
    this.#expand(above);
  }

  /** Whether `dir` is the vault root or every ancestor folder of `dir` is expanded. */
  #isVisibleParent(dir: string): boolean {
    let cur = dir;
    while (cur !== "") {
      if (!this.#expanded.has(cur)) return false;
      cur = parentOf(cur);
    }
    return true;
  }

  apply(event: VaultEvent) {
    this.applyBatch([event]);
  }

  applyBatch(events: readonly VaultEvent[]) {
    let visibleChanged = false;
    let filesChanged = false;
    let linksChanged = false;
    let expandedChanged = false;
    const bulk = events.length > 1;
    const gone = new Map<string, Set<string>>();
    const flushRemoved = () => {
      for (const [parent, paths] of gone) {
        const sorted = this.#sorted.get(parent);
        if (sorted) this.#sorted.set(parent, sorted.filter((p) => !paths.has(p)));
      }
      gone.clear();
    };

    for (const event of events) {
      switch (event.type) {
        case "added":
          flushRemoved();
          this.#add(event.path, event.kind, bulk);
          if (!visibleChanged) visibleChanged = this.#isVisibleParent(parentOf(event.path));
          filesChanged = true;
          if (this.ready) linksChanged = true;
          break;
        case "removed":
          if (this.#hiddenKinds.delete(event.path)) {
            this.#hiddenChildren.get(parentOf(event.path))?.delete(event.path);
            this.#clearHiddenUnder(event.path);
            for (const p of [...this.#expanded]) {
              if (p !== event.path && !p.startsWith(`${event.path}/`)) continue;
              this.#expanded.delete(p);
              expandedChanged = true;
            }
            visibleChanged = true;
          }
          if (!visibleChanged) visibleChanged = this.#isVisibleParent(parentOf(event.path));
          if (this.#remove(event.path, gone)) expandedChanged = true;
          filesChanged = true;
          if (this.ready) linksChanged = true;
          break;
        case "renamed": {
          flushRemoved();
          const moved = this.#subtree(event.from);
          const wasExpanded = moved.filter(([p]) => this.#expanded.has(p)).map(([p]) => p);
          if (!visibleChanged) {
            visibleChanged = this.#isVisibleParent(parentOf(event.from)) || this.#isVisibleParent(parentOf(event.to));
          }
          this.#remove(event.from, gone);
          flushRemoved();
          const move = (p: string) => event.to + p.slice(event.from.length);
          for (const [p, kind] of moved) this.#add(move(p), kind, bulk || moved.length > 1);
          for (const p of wasExpanded) this.#expanded.add(move(p));
          if (wasExpanded.length > 0) expandedChanged = true;
          filesChanged = true;
          if (this.ready) linksChanged = true;
          break;
        }
        case "indexReady":
          this.ready = true;
          linksChanged = true;
          break;
        case "error":
          void this.checkAvailable();
          break;
        case "modified":
          this.#lastModified = { path: event.path };
          break;
      }
    }
    flushRemoved();
    if (expandedChanged) this.#expandedVersion++;
    if (visibleChanged) this.#version++;
    if (filesChanged) this.#filesVersion++;
    if (linksChanged) this.#linksVersion++;
  }

  #add(path: string, kind: FileKind, bulk = false) {
    const known = this.#kinds.has(path);
    this.#kinds.set(path, kind);
    if (kind !== "folder" && this.#linksBuilt) this.#links.insert(path);
    if (known) return;
    const parent = parentOf(path);
    let siblings = this.#children.get(parent);
    if (!siblings) {
      siblings = new Set();
      this.#children.set(parent, siblings);
    }
    siblings.add(path);
    // For bulk additions, invalidate the cached sorted array so `#sortedChildren`
    // performs one O(K log K) sort instead of O(K^2) splices.
    if (bulk) {
      this.#sorted.delete(parent);
      return;
    }
    // In a folder already sorted, the new name goes in after any it sorts
    // level with, as re-sorting would put it (it is last in `siblings`).
    const sorted = this.#sorted.get(parent);
    if (sorted) {
      let lo = 0;
      let hi = sorted.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (this.#order(sorted[mid], path) <= 0) lo = mid + 1;
        else hi = mid;
      }
      sorted.splice(lo, 0, path);
    }
  }

  /** Take `path` and all under it away, but from its folder's sorted list,
   *  noted in `gone` (by folder) so many removals filter each list once.
   *  Whether an expanded folder went. */
  #remove(path: string, gone: Map<string, Set<string>>): boolean {
    const kind = this.#kinds.get(path);
    if (!kind) return false;
    if (kind !== "folder" && this.#linksBuilt) this.#links.remove(path);
    this.#sorted.delete(path);
    let expandedChanged = false;
    for (const child of this.#children.get(path) ?? []) {
      if (this.#remove(child, gone)) expandedChanged = true;
    }
    this.#children.delete(path);
    this.#kinds.delete(path);
    this.#clearHiddenUnder(path);
    if (this.#expanded.delete(path)) expandedChanged = true;
    const parent = parentOf(path);
    this.#children.get(parent)?.delete(path);
    if (this.#sorted.has(parent)) {
      let set = gone.get(parent);
      if (!set) {
        set = new Set();
        gone.set(parent, set);
      }
      set.add(path);
    }
    return expandedChanged;
  }

  /** `path` and everything under it, parents before children. */
  #subtree(path: string, out: [string, FileKind][] = []): [string, FileKind][] {
    const kind = this.#kinds.get(path);
    if (!kind) return out;
    out.push([path, kind]);
    for (const child of this.#children.get(path) ?? []) this.#subtree(child, out);
    return out;
  }

  #order(a: string, b: string): number {
    const isFolder = (p: string) => this.#kinds.get(p) === "folder";
    return Number(isFolder(b)) - Number(isFolder(a)) || compareNames(displayName(a), displayName(b));
  }

  #mergeChildren(indexed: string[], hidden: Set<string>): string[] {
    const combined = indexed.slice();
    for (const path of hidden) {
      if (!this.#kinds.has(path)) combined.push(path);
    }
    const keyed = combined.map((path) => ({
      path,
      name: displayName(path),
      folder: Number((this.#kinds.get(path) ?? this.#hiddenKinds.get(path)) === "folder"),
    }));
    keyed.sort((a, b) => b.folder - a.folder || compareNames(a.name, b.name));
    return keyed.map(({ path }) => path);
  }

  #sortedChildren(dir: string): string[] {
    let list = this.#sorted.get(dir);
    if (!list) {
      // An initial sort compares each path many times; derive its keys once.
      const keyed = Array.from(this.#children.get(dir) ?? [], (path) => ({
        path,
        name: displayName(path),
        folder: Number(this.#kinds.get(path) === "folder"),
      }));
      const order = keyed.length >= 256 && tryVaultOrder(keyed, byName);
      if (order) {
        list = Array.from(order, i => keyed[i].path);
      } else {
        keyed.sort((a, b) => b.folder - a.folder || compareNames(a.name, b.name));
        list = keyed.map(({ path }) => path);
      }
      this.#sorted.set(dir, list);
    }
    return list;
  }
}
