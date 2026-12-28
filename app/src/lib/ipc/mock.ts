// An in-memory vault with the same behaviour as the Rust backend where the
// UI can observe it: hashes and write conflicts, events, link resolution by
// note name, rename with link rewriting, substring search.
import {
  type AgentExit, type LeanReading, type CopilotToolCall, type Backend, BackendError, type CellExit, type CellOutput, type CmdError, type CsvEdit, type DeadLink, detailOf, type ExportedOutputs, type FolderEnv, type Formatted, type HeadingMatch, type Imported, isBackendError, type JupyterNotebook, type KernelArgument, type KernelCompletions, type LinkHealth, type LspExit, type LspServer, type MatchCount, type MergeWriteOutcome, type NoteContent, type NoteVersion, type OpenRequest, type RenameReport, type ReplaceReport, type ResolvedLink, type RunExit, type Trashed,
  type RunOutput, type ScreenPoint, type WindowPlace, type SearchHit, type ExactSearch, type SwitchMatch, type Symbols, type TableMeta, type TableRow, type TableWindow, type TagCount, type TreeEntry, type Typeset,
  type BrowserTarget, type PagePlace, type PdfAnnotationEntry, type PdfOutlineEntry, type PdfPagesResult, type PdfContext, type SourcePlace,
  type VaultEvent, type VaultInfo, type TerminalTheme, type TextbookPreview, type WriteOutcome, type StateScope, type VaultStateFiles,
} from "./backend";
import { foldTag, isTagName, splitTagQuery, TAG_CHAR } from "../tags";

const TAG_IN_TEXT = new RegExp(String.raw`(^|\s)#(${TAG_CHAR}+)`, "gu");
import { displayName as name, extensionOf, fileName, fold, isDrawing, isIgnored, isNote, isUrl, joinPath, numbered, parentOf as parent, under, withoutExtension } from "../paths";
import { importsManim } from "../editor/codeBlocks";
import { fenceReader } from "../noteText";
import { OPEN_TASK } from "../openTasks";
import { runKind } from "../notebook/run";
import { canonicalLanguage, cellLanguages } from "../notebook/notebook";
import { relativeFirst, splitLink } from "../state/resolver";
import { deleteColumn, deleteRow, delimiterFor, insertColumn, insertRow, isNumeric, parse as parseCsv, setCell, sortedOrder } from "./mockCsv";
import type { AcpRpcError, AgentEvent, SessionUpdate } from "../agent/acp";
import { METHOD_NOT_FOUND, RpcConnection, RpcFailure } from "../agent/rpc";
import { MockAgent } from "./mockAgent";
import PAGE_PLACE from "../pagePlace.js?raw";

const fail = (error: CmdError): never => {
  throw new BackendError(error);
};

/** Modules the mock kernel has without installing. */
const MOCK_STDLIB = new Set(["os", "sys", "math", "json", "re", "time"]);

/** FNV-1a, hex: stands in for blake3; only equality matters to the UI. */
function hashText(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/** Images, and the text files that can name one (as the core's `IMAGES` and `TEXT`). */
const IMAGE = /^\.(png|jpe?g|gif|webp|svg|bmp|avif|heic|heif|tiff?|ico)$/i;
const TEXT = /^\.(md|excalidraw|html?|s?css|[mc]?js|tsx?|jsx|json|svg|xml|txt|ya?ml|toml|tex|py|ipynb|r|jl|rs|c|cpp|h|csv)$/i;
const WIKI = /(!?)\[\[([^\]|#\n]*)(#[^\]|\n]*)?(\|[^\]\n]*)?\]\]/g;

/** The lines (or pages) `q`, in lower case, is in. */
function matchingLines(lines: readonly string[], q: string) {
  return lines.flatMap((text, line) => {
    const at = text.toLowerCase().indexOf(q);
    return at < 0 ? [] : [{ snippet: `${text.slice(0, at)}\u0002${text.slice(at, at + q.length)}\u0003${text.slice(at + q.length)}`.trim(), line }];
  });
}

/** The headings of `text` (`#` ones outside code) and its callouts' titles
 *  (level 0), as the core's index has them. */
function sections(text: string): { text: string; level: number; line: number }[] {
  const fenced = fenceReader();
  return text.split("\n").flatMap((l, line) => {
    if (fenced(l)) return [];
    const heading = /^ {0,3}(#{1,6})[ \t]+(.*\S)/.exec(l);
    if (heading) return [{ text: heading[2], level: heading[1].length, line }];
    const callout = /^\s*>\s*\[![^\]]+\][+-]?[ \t]+(.*\S)/.exec(l);
    return callout ? [{ text: callout[1], level: 0, line }] : [];
  });
}

/** `hit` with the headings its lines are under, as the core adds them. */
function withSections(hit: SearchHit, text: string): SearchHit {
  const headings = sections(text).filter((h) => h.level > 0);
  const over = (line: number) => {
    const last = headings.filter((h) => h.line <= line).at(-1);
    return last && last.line !== line ? { section: last.text } : {};
  };
  return { ...hit, ...over(hit.line), more: hit.more.map((m) => ({ ...m, ...over(m.line) })) };
}

/** The pattern of an exact search, as the core builds it. */
function exactPattern(query: string, exact: ExactSearch): RegExp {
  let source = exact.regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (exact.wholeWord) source = `\\b(?:${source})\\b`;
  try {
    return new RegExp(source, exact.matchCase ? "gmu" : "gimu");
  } catch {
    throw new Error("Invalid regex");
  }
}

// ---- tags, as the core finds and matches them --------------------------------
/** A note's tags: frontmatter `tags` (or `tag`), then inline `#tags` outside
 *  code. `line` is 0-based; `body` is the first line after the frontmatter. */
function noteTags(text: string): { tag: string; line: number; inline: boolean }[] {
  const lines = text.split("\n");
  const out: { tag: string; line: number; inline: boolean }[] = [];
  let body = 0;
  if (lines[0]?.replace(/\r$/, "") === "---") {
    const end = lines.findIndex((l, i) => i > 0 && /^(---|\.\.\.)\r?$/.test(l));
    if (end > 0) {
      body = end + 1;
      const yaml = lines.slice(1, end);
      const key = (k: string) => yaml.findIndex((l) => l.startsWith(`${k}:`));
      const at = key("tags") >= 0 ? key("tags") : key("tag");
      if (at >= 0) {
        const value = yaml[at].slice(yaml[at].indexOf(":") + 1).trim();
        let items: string[];
        if (value.startsWith("[")) items = value.replace(/^\[|\]$/g, "").split(",");
        else if (value) items = value.split(/[, ]/);
        else {
          items = [];
          for (const l of yaml.slice(at + 1)) {
            const m = /^\s*-\s*(.*)$/.exec(l);
            if (!m) break;
            items.push(m[1]);
          }
        }
        for (const item of items) {
          const tag = item.trim().replace(/^["']|["']$/g, "").replace(/^#+/, "");
          // Obsidian takes `2024` or `my tag` for no tag.
          if (isTagName(tag)) out.push({ tag, line: 0, inline: false });
        }
      }
    }
  }
  let fenced = false;
  for (let i = body; i < lines.length; i++) {
    if (/^\s*(```|~~~)/.test(lines[i])) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    const line = lines[i].replace(/`[^`]*`/g, (m) => " ".repeat(m.length));
    for (const m of line.matchAll(TAG_IN_TEXT)) {
      const tag = m[2].replace(/\/+$/, "");
      if (isTagName(tag)) out.push({ tag, line: i, inline: true });
    }
  }
  return out;
}

/** A note's versions, oldest first, as the shell's `History` keeps them. */
type Versions = { id: string; started: number; at: number; local: boolean; text: string }[];

export class MockBackend implements Backend {
  private files = new Map<string, string>();
  /** PDFs' text, a page each, as the shell reads it for search (tests set it). */
  pdfText = new Map<string, string[]>();
  private folders = new Set<string>();
  #folderLocks = new Map<string, Set<string>>();
  private listeners = new Set<(events: VaultEvent[]) => void>();
  private info: VaultInfo | null = null;
  /** Like the shell's recent list: most recent first, at most 10. */
  private recent: VaultInfo[] = [];
  private initial: Record<string, string>;
  /** Milliseconds of artificial latency per call (UI tests use it for loading states). */
  latency = 0;
  /** Make writes fail like a full disk or a permissions problem. */
  failWrites = false;
  /** Make opening a vault fail. */
  failOpen = false;
  /** Write attempts (writeNote / createNote calls). */
  writes = 0;
  /** Deliver events after this many ms instead of synchronously (the real
   *  shell batches them on another thread, so they arrive late). */
  eventDelayMs = 0;
  /** How many times a vault was opened (reopening re-indexes in the real app). */
  opens = 0;
  /** Simulate a first index: `tree()` starts empty and files arrive as events. */
  firstIndex: { batch: number; everyMs: number } | null = null;
  #indexed = true;
  #history = new Map<string, Versions>();
  #versionIds = 0;
  /** The vault's trash, oldest first: each deleted file or folder with its
   *  files, folders and versions. */
  #trash: (Trashed & { files: Map<string, string>; folders: string[]; history: [string, Versions][] })[] = [];

  constructor(files: Record<string, string>) {
    this.initial = files;
  }

  // ---- test helpers --------------------------------------------------------
  /** A file the vault has when next opened, as `text` (one char per byte
   *  for a binary file): a relaunch's vault as it was left. */
  seed(path: string, text: string) {
    this.initial[path] = text;
  }
  /** Change a file as another app would; emits an external event. */
  externalWrite(path: string, text: string) {
    const existed = this.files.has(path);
    if (existed) this.#keep(path, this.files.get(path)!, false);
    const newFolders = this.ancestors(path).filter((f) => !this.folders.has(f));
    this.put(path, text);
    this.#keep(path, text, false);
    for (const f of newFolders) this.emit({ type: "added", path: f, kind: "folder" });
    this.emit(existed
      ? { type: "modified", path, hash: hashText(text), origin: "external" }
      : { type: "added", path, kind: isNote(path) ? "note" : "attachment" });
  }
  /** Change a file without any event reaching the UI. */
  quietWrite(path: string, text: string) {
    this.put(path, text);
  }
  /** Rename as another app would. Like the real watcher, a rename is only
   *  recognised for files with content; empty files look like delete + add. */
  externalRename(from: string, to: string) {
    const text = this.files.get(from) ?? "";
    this.files.delete(from);
    this.put(to, text);
    if (text) this.emit({ type: "renamed", from, to });
    else {
      this.emit({ type: "removed", path: from });
      this.emit({ type: "added", path: to, kind: "note" });
    }
  }
  externalDelete(path: string) {
    this.files.delete(path);
    this.emit({ type: "removed", path });
  }
  emit(event: VaultEvent) {
    this.emitBatch([event]);
  }
  emitBatch(events: VaultEvent[]) {
    if (events.length === 0) return;
    const deliver = () => {
      for (const l of this.listeners) l(events);
    };
    if (this.eventDelayMs > 0) setTimeout(deliver, this.eventDelayMs);
    else deliver();
  }

  // ---- Backend -------------------------------------------------------------
  async pickVaultFolder() { return "/mock/Demo Vault"; }
  /** What the next file picker returns, as if chosen in it. */
  filesToPick: string[] = [];
  async pickFiles() { return this.filesToPick; }

  async openVault(path: string) {
    await this.wait();
    if (this.failOpen) fail({ kind: "io", message: `${path}: can't open` });
    this.opens++;
    this.files.clear();
    this.folders.clear();
    for (const [p, t] of Object.entries(this.initial)) this.put(p, t);
    this.info = { root: path, name: path.split("/").pop() || path };
    this.recent = [this.info, ...this.recent.filter((v) => v.root !== path)].slice(0, 10);
    if (this.firstIndex) this.#startFirstIndex(this.firstIndex);
    return this.info;
  }

  async openSampleVault() {
    return this.openVault("/mock/Sample Vault");
  }

  private snippets = new Map<string, { name: string; css: string }[]>();

  async importSnippet(root: string, name: string, css: string) {
    const list = this.snippets.get(root) ?? [];
    if (list.some((s) => s.name === name)) throw new Error(`${name}.css already exists`);
    this.snippets.set(root, [...list, { name, css }]);
  }

  async vaultSnippets() {
    return this.snippets.get(this.info?.root ?? "") ?? [];
  }

  async diagnosticsReport() {
    return {
      version: "0.1.1",
      os: "macos",
      arch: "aarch64",
      kernels: [
        { name: "Python", language: "python", found: true, kernelName: "Python 3.14", path: "/Users/me/Library/Jupyter/kernels/python3", installHint: "python3 -m pip install ipykernel && python3 -m ipykernel install --user" },
        { name: "Julia", language: "julia", found: true, kernelName: "Julia 1.13", path: "/Users/me/Library/Jupyter/kernels/julia-1.13", installHint: "julia -e 'using Pkg; Pkg.add(\"IJulia\")'" },
        { name: "R", language: "r", found: true, kernelName: "R", path: "/Users/me/Library/Jupyter/kernels/ir", installHint: "Rscript -e 'install.packages(\"IRkernel\"); IRkernel::installspec()'" },
        { name: "Rust", language: "rust", found: true, kernelName: "Rust", path: "/Users/me/Library/Jupyter/kernels/rust", installHint: "cargo install --locked evcxr_jupyter && evcxr_jupyter --install" },
        { name: "C", language: "c", found: true, kernelName: "C23", path: "/Users/me/Library/Jupyter/kernels/xc23", installHint: "micromamba create -n xeus-cpp -c conda-forge xeus-cpp" },
        { name: "C++", language: "cpp", found: true, kernelName: "C++23", path: "/Users/me/Library/Jupyter/kernels/xcpp23", installHint: "micromamba create -n xeus-cpp -c conda-forge xeus-cpp" },
        { name: "JavaScript / TypeScript", language: "typescript", found: true, kernelName: "Deno", path: "/Users/me/Library/Jupyter/kernels/deno", installHint: "deno jupyter --install" },
      ],
      tools: [
        { name: "C", command: "clang", category: "compiler" as const, found: true, path: "/opt/homebrew/opt/llvm/bin/clang", installHint: "xcode-select --install" },
        { name: "Rust", command: "rustc", category: "compiler" as const, found: true, path: "/Users/me/.cargo/bin/rustc", installHint: "https://rustup.rs" },
        { name: "Go", command: "go", category: "compiler" as const, found: true, path: "/opt/homebrew/bin/go", installHint: "brew install go" },
        { name: "Python", command: "python3", category: "scripting" as const, found: true, path: "/opt/homebrew/bin/python3", installHint: "brew install python" },
        { name: "Jupyter", command: "jupyter", category: "scripting" as const, found: true, path: "/opt/homebrew/bin/jupyter", installHint: "pip install jupyter ipykernel" },
        { name: "LaTeX (pdflatex)", command: "pdflatex", category: "scripting" as const, found: false, path: null, installHint: "brew install --cask mactex-no-gui" },
        { name: "Typst CLI", command: "typst", category: "scripting" as const, found: true, path: "/opt/homebrew/bin/typst", installHint: "brew install typst" },
      ],
    };
  }

  #startFirstIndex({ batch, everyMs }: { batch: number; everyMs: number }) {
    this.#indexed = false;
    const all: VaultEvent[] = [
      ...[...this.folders].map((path) => ({ type: "added" as const, path, kind: "folder" as const })),
      ...[...this.files.keys()].map((path) => ({ type: "added" as const, path, kind: "note" as const })),
    ];
    let sent = 0;
    const tick = () => {
      this.emitBatch(all.slice(sent, sent + batch));
      sent = Math.min(all.length, sent + batch);
      if (sent < all.length) setTimeout(tick, everyMs);
      else {
        this.#indexed = true;
        this.emit({ type: "indexReady" });
      }
    };
    setTimeout(tick, everyMs);
  }
  async closeVault() { this.info = null; }
  async currentVault() { return this.info; }
  async recentVaults() { return [...this.recent]; }
  async forgetVault(path: string) {
    this.recent = this.recent.filter((v) => v.root !== path);
  }

  private openRequest: OpenRequest | CmdError | null = null;
  private openListeners = new Set<() => void>();
  /** Simulate an `orchid://open?path=…` link: the note it asks for (as the
   *  shell resolves it), or why it can't be opened. */
  requestOpen(request: OpenRequest | CmdError) {
    this.openRequest = request;
    for (const l of this.openListeners) l();
  }
  async takeOpenRequest() {
    const request = this.openRequest;
    this.openRequest = null;
    if (request && "kind" in request) fail(request);
    return request as OpenRequest | null;
  }
  async onOpenRequested(listener: () => void) {
    this.openListeners.add(listener);
    return () => { this.openListeners.delete(listener); };
  }
  /** Restart like the app: the shell opens the last vault that was open. */
  async relaunch() {
    this.info = null;
    const root = this.recent[0]?.root;
    if (root) await this.openVault(root);
  }
  async isReady() { this.vault(); return this.#indexed; }

  async tree(): Promise<TreeEntry[]> {
    await this.wait();
    this.vault();
    if (!this.#indexed) return [];
    const entries: TreeEntry[] = [
      ...[...this.folders].map((path) => ({ path, kind: "folder" as const })),
      ...[...this.files.keys()].map((path) => ({ path, kind: isNote(path) ? ("note" as const) : ("attachment" as const) })),
    ];
    return entries.sort((a, b) => (a.path < b.path ? -1 : 1));
  }

  /** Optional hidden entries by directory (for tests). */
  hiddenEntries = new Map<string, TreeEntry[]>();

  async listHidden(dir: string): Promise<TreeEntry[]> {
    await this.wait();
    this.vault();
    const custom = this.hiddenEntries.get(dir);
    if (custom) return custom.slice();
    const dirIsHidden = dir !== "" && dir.split("/").some((c) => c.startsWith("."));
    const matches = (path: string) => {
      if (parent(path) !== dir) return false;
      const name = path.slice(dir ? dir.length + 1 : 0);
      return dirIsHidden || name.startsWith(".");
    };
    const entries: TreeEntry[] = [
      ...[...this.folders].filter(matches).map((path) => ({ path, kind: "folder" as const })),
      ...[...this.files.keys()].filter(matches).map((path) => ({ path, kind: isNote(path) ? ("note" as const) : ("attachment" as const) })),
    ];
    return entries.sort((a, b) => (a.path < b.path ? -1 : 1));
  }

  async readNote(path: string): Promise<NoteContent> {
    await this.wait();
    const text = this.get(path);
    return { text, hash: hashText(text) };
  }

  async writeNote(path: string, text: string, baseHash: string): Promise<WriteOutcome> {
    this.writes++;
    await this.wait();
    this.rootThere();
    if (this.failWrites) fail({ kind: "io", message: `${path}: disk full` });
    const current = this.get(path);
    if (hashText(current) !== baseHash) return { status: "conflict", disk_hash: hashText(current) };
    this.#keep(path, current, false);
    if (current !== text) {
      this.files.set(path, text);
      this.#keep(path, text, true);
      this.emit({ type: "modified", path, hash: hashText(text), origin: "local" });
    }
    return { status: "written", hash: hashText(text) };
  }

  async writeNoteMerged(path: string, text: string, baseHash: string, baseText: string): Promise<MergeWriteOutcome> {
    const disk = this.get(path);
    if (hashText(disk) === baseHash) return this.writeNote(path, text, baseHash);
    const { merge3Wasm } = await import("../state/diffWasm");
    const merged = merge3Wasm(baseText, text, disk);
    // The first side wins where both changed the same lines.
    if (merged !== merge3Wasm(baseText, disk, text)) return { status: "conflict", disk_hash: hashText(disk) };
    const written = await this.writeNote(path, merged, hashText(disk));
    return written.status === "written" ? { status: "merged", hash: written.hash, text: merged } : written;
  }

  async createNote(path: string, text: string) {
    this.writes++;
    this.vault();
    this.rootThere();
    if (this.failWrites) fail({ kind: "io", message: `${path}: disk full` });
    this.check(path);
    path = this.diskPath(path);
    if (this.existing(path) !== undefined) fail({ kind: "alreadyExists", message: path });
    const newFolders = this.ancestors(path).filter((f) => !this.folders.has(f));
    this.put(path, text);
    this.#keep(path, text, true);
    for (const f of newFolders) this.emit({ type: "added", path: f, kind: "folder" });
    this.emit({ type: "added", path, kind: "note" });
    return hashText(text);
  }

  /** Files outside the vault that `importFile` can copy (Finder, say);
   *  `null` marks a folder. Keys are absolute paths. */
  outside = new Map<string, Uint8Array | null>();

  async createAttachment(path: string, bytes: Uint8Array) {
    this.vault();
    this.rootThere();
    if (this.failWrites) fail({ kind: "io", message: `${path}: disk full` });
    this.check(path);
    return this.#placeNew(this.diskPath(path), bytes);
  }

  /** Bytes saved over existing files (`replaceFile` calls), oldest first. */
  replaced: string[] = [];

  async replaceFile(path: string, bytes: Uint8Array) {
    this.vault();
    this.rootThere();
    if (this.failWrites) fail({ kind: "io", message: `${path}: disk full` });
    this.check(path);
    const file = this.existing(path);
    if (file === undefined || !this.files.has(file)) return fail({ kind: "notFound", message: path });
    let text = "";
    for (const b of bytes) text += String.fromCharCode(b);
    this.put(file, text);
    this.replaced.push(file);
    this.emit({ type: "modified", path: file, hash: hashText(text), origin: "local" });
  }

  async importFile(src: string, destDir: string): Promise<Imported> {
    this.vault();
    this.rootThere();
    const own = this.info && src.startsWith(`${this.info.root}/`) ? src.slice(this.info.root.length + 1) : null;
    const bytes = own !== null && this.files.has(own) ? this.bytesOf(own) : this.outside.get(src);
    if (bytes === undefined) fail({ kind: "notFound", message: src });
    const dir = destDir.replace(/\/+$/, "");
    const path = dir ? `${dir}/${src.split("/").pop()}` : src.split("/").pop()!;
    this.check(path);
    if (bytes) return { path: this.#placeNew(this.diskPath(path), bytes), folder: false };
    // A folder, with what's below it (less hidden names), under a free name.
    const target = this.#freePath(this.diskPath(path));
    await this.createFolder(target);
    for (const [p, b] of this.outside) {
      const rel = p.startsWith(`${src}/`) ? p.slice(src.length + 1) : null;
      if (rel === null || rel.split("/").some((s) => s.startsWith("."))) continue;
      if (b) this.#placeNew(`${target}/${rel}`, b);
      else if (!this.folders.has(`${target}/${rel}`)) await this.createFolder(`${target}/${rel}`);
    }
    return { path: target, folder: true };
  }

  /** `path`, or `name 1.ext`, … if that's taken (any case), like the core. */
  #freePath(path: string) {
    const taken = new Set([...this.files.keys(), ...this.folders].map((p) => p.toLowerCase()));
    let n = 0;
    while (taken.has(numbered(path, n).toLowerCase())) n++;
    return numbered(path, n);
  }

  /** Like the core: a taken name (any case) becomes `name 1.ext`, …; bytes
   *  are kept one char per byte. */
  #placeNew(path: string, bytes: Uint8Array) {
    const target = this.#freePath(path);
    const newFolders = this.ancestors(target).filter((f) => !this.folders.has(f));
    let text = "";
    for (const b of bytes) text += String.fromCharCode(b);
    this.put(target, text);
    for (const f of newFolders) this.emit({ type: "added", path: f, kind: "folder" });
    this.emit({ type: "added", path: target, kind: isNote(target) ? "note" : "attachment" });
    return target;
  }

  /** A file's bytes (test helper; attachments are stored one char per byte). */
  bytesOf(path: string): Uint8Array {
    return Uint8Array.from(this.get(path), (c) => c.charCodeAt(0));
  }

  #folderEnv = new Map<string, [string, string]>();

  async folderEnvSettings(path: string, language: string): Promise<FolderEnv> {
    const defaults: Record<string, string> = {
      python: "3.13",
      rust: "2024",
      c: "c17",
      cpp: "c++20",
    };
    const key = `${language}\0${path}`;
    const existing = this.#folderEnv.get(key);
    const [version, packages] = existing ?? [defaults[language] ?? "", ""];
    return { version, packages, detected: [], configured: existing !== undefined };
  }

  async setupFolderEnv(path: string, language: string, version: string, packages: string) {
    this.#folderEnv.set(`${language}\0${path}`, [version, packages]);
  }

  async createFolder(path: string) {
    this.vault();
    this.rootThere();
    this.check(path);
    path = this.diskPath(path);
    if (this.existing(path) !== undefined) fail({ kind: "alreadyExists", message: path });
    for (const f of [...this.ancestors(path), path]) {
      if (!this.folders.has(f)) {
        this.folders.add(f);
        this.emit({ type: "added", path: f, kind: "folder" });
      }
    }
  }

  #lockedFolders() {
    const root = this.info?.root ?? fail({ kind: "noVault" });
    if (!this.#folderLocks.has(root)) this.#folderLocks.set(root, new Set());
    return this.#folderLocks.get(root)!;
  }

  async folderLock(path: string, locked?: boolean) {
    const locks = this.#lockedFolders();
    this.check(path);
    path = this.diskPath(path, false);
    if (!this.folders.has(path)) fail({ kind: "invalidPath", message: path });
    if (locked === true) locks.add(path);
    if (locked === false) locks.delete(path);
    return locks.has(path);
  }

  #checkDelete(path: string) {
    this.vault();
    if (!this.files.has(path) && !this.folders.has(path)) fail({ kind: "notFound", message: path });
    const locked = [...this.#lockedFolders()].find((folder) => under(folder, path));
    if (locked) throw new Error(`Unlock “${locked}” before deleting it.`);
  }

  async checkDeletePaths(paths: string[]) {
    for (const path of paths) this.#checkDelete(this.diskPath(path, false));
  }

  async deletePath(path: string) {
    path = this.diskPath(path, false);
    this.#checkDelete(path);
    const inside = (p: string) => under(p, path);
    const files = new Map([...this.files].filter(([p]) => inside(p)));
    const folders = [...this.folders].filter(inside);
    const history = [...this.#history].filter(([p]) => inside(p));
    const kind = this.folders.has(path) ? "folder" : isNote(path) ? "note" : "attachment";
    const at = Math.max(Date.now(), (this.#trash.at(-1)?.at ?? 0) + 1);
    this.#trash.push({ id: String(at), path, kind, at, files, folders, history });
    for (const p of files.keys()) this.files.delete(p);
    for (const p of folders) this.folders.delete(p);
    // A new note of the same name starts with no versions.
    for (const [p] of history) this.#history.delete(p);
    this.emit({ type: "removed", path });
  }

  async trash(): Promise<Trashed[]> {
    await this.wait();
    return this.#trash.map(({ id, path, kind, at }) => ({ id, path, kind, at })).reverse();
  }

  #trashed(id: string) {
    return this.#trash.find((t) => t.id === id) ?? fail({ kind: "notFound", message: id });
  }

  async trashedText(id: string) {
    await this.wait();
    const t = this.#trashed(id);
    return t.files.get(t.path) ?? fail({ kind: "notText", message: id });
  }

  async trashedFolder(id: string): Promise<TreeEntry[]> {
    await this.wait();
    const t = this.#trashed(id);
    if (t.kind !== "folder") fail({ kind: "notFound", message: id });
    const hidden = (p: string) => p.slice(t.path.length + 1).split("/").some((c) => c.startsWith("."));
    const childrenOf = (dir: string, of: Iterable<string>) =>
      [...of].filter((p) => parent(p) === dir && !hidden(p)).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
    const walk = (dir: string): TreeEntry[] => [
      ...childrenOf(dir, t.folders).flatMap((f) => [{ path: f, kind: "folder" as const }, ...walk(f)]),
      ...childrenOf(dir, t.files.keys()).map((p) => ({ path: p, kind: isNote(p) ? ("note" as const) : ("attachment" as const) })),
    ];
    return walk(t.path);
  }

  async restoreTrashed(id: string) {
    await this.wait();
    const t = this.#trashed(id);
    const target = this.#freePath(t.path);
    const moved = (p: string) => target + p.slice(t.path.length);
    const newFolders = this.ancestors(target).filter((f) => !this.folders.has(f));
    for (const f of t.folders) this.folders.add(moved(f));
    for (const [p, text] of t.files) this.put(moved(p), text);
    for (const [p, versions] of t.history) this.#history.set(moved(p), versions);
    this.#trash.splice(this.#trash.indexOf(t), 1);
    for (const f of newFolders) this.emit({ type: "added", path: f, kind: "folder" });
    this.emit({ type: "added", path: target, kind: t.kind });
    return target;
  }

  async deleteTrashed(id: string) {
    await this.wait();
    this.#trash.splice(this.#trash.indexOf(this.#trashed(id)), 1);
  }

  async emptyTrash() {
    await this.wait();
    this.#trash.length = 0;
  }

  async renamePath(from: string, to: string, updateLinks: boolean): Promise<RenameReport> {
    this.vault();
    this.rootThere();
    this.check(to);
    from = this.diskPath(from, false);
    to = this.diskPath(to);
    if (!this.files.has(from) && !this.folders.has(from)) fail({ kind: "notFound", message: from });
    // Like the core on APFS: a case-only rename names the same file, so it
    // may "replace" itself; any other existing target (any case) is refused.
    const caseOnly = from !== to && fold(from) === fold(to);
    if (!caseOnly && this.existing(to) !== undefined) fail({ kind: "alreadyExists", message: to });
    if (this.folders.has(from)) return this.renameFolder(from, to);
    const rewritten: string[] = [];
    if (updateLinks) {
      for (const [p, text] of this.files) {
        const next = text.replace(WIKI, (m, bang, target, sub = "", alias = "") =>
          this.resolve(p, target) === from ? `${bang}[[${name(to)}${sub}${alias}]]` : m);
        if (next !== text) {
          this.files.set(p, next);
          rewritten.push(p === from ? to : p);
        }
      }
    }
    const text = this.files.get(from)!;
    this.files.delete(from);
    this.put(to, text);
    this.#moveHistory(from, to);
    for (const p of rewritten) this.#keep(p, this.files.get(p)!, true);
    this.emit({ type: "renamed", from, to });
    for (const p of rewritten) this.emit({ type: "modified", path: p, hash: hashText(this.files.get(p)!), origin: "local" });
    return { rewritten, skipped: [] };
  }

  private renameFolder(from: string, to: string): RenameReport {
    if (under(to, from)) fail({ kind: "alreadyExists", message: to });
    const move = (p: string) => to + p.slice(from.length);
    const inside = (p: string) => under(p, from);
    for (const [p, t] of [...this.files]) {
      if (inside(p)) {
        this.files.delete(p);
        this.files.set(move(p), t);
      }
    }
    for (const p of [...this.folders]) {
      if (inside(p)) {
        this.folders.delete(p);
        this.folders.add(move(p));
      }
    }
    const locks = this.#lockedFolders();
    for (const path of [...locks]) {
      if (!inside(path)) continue;
      locks.delete(path);
      locks.add(move(path));
    }
    for (const f of this.ancestors(to)) this.folders.add(f);
    this.#moveHistory(from, to);
    this.emit({ type: "renamed", from, to });
    return { rewritten: [], skipped: [] };
  }

  /** Like the core's nucleo index: each file's name without `.md`, else its
   *  whole path, below every name match (only the whole path when the query
   *  has a `/`), plus one entry per frontmatter alias; best score first,
   *  ties to the shorter path. */
  async quickSwitch(query: string, limit: number): Promise<SwitchMatch[]> {
    this.vault();
    if (!query.trim()) return [];
    const scored: SwitchMatch[] = [];
    for (const [path, text] of this.files) {
      // A name's extension (not shown) matches only a query with a `.`.
      const shown = query.includes(".") ? path.replace(/\.md$/, "") : withoutExtension(path);
      const entries: [string, string | null][] = [[shown, null]];
      if (isNote(path)) for (const a of mockAliases(text)) entries.push([a, a]);
      for (const [haystack, alias] of entries) {
        const nameFrom = alias === null && !query.includes("/") ? haystack.lastIndexOf("/") + 1 : 0;
        const inName = patternScore(query, haystack.slice(nameFrom));
        const from = inName ? nameFrom : 0;
        const match = inName ?? (nameFrom > 0 ? patternScore(query, haystack) : null);
        if (match === null) continue;
        const bonus = inName ? NAME_BONUS : 0;
        const exact = [haystack, alias === null ? fileName(haystack) : haystack].some((h) => plain(h) === plain(query.trim()));
        const ranges = [...new Set(match.at)].sort((a, b) => a - b).map((i): [number, number] => [i + from, i + from + 1]);
        scored.push({ path, alias, score: match.score + bonus + (exact ? EXACT_BONUS : 0), ranges });
      }
    }
    return scored
      .sort((a, b) => b.score - a.score || a.path.length - b.path.length || (a.path < b.path ? -1 : 1))
      .slice(0, limit);
  }

  async search(query: string, limit: number, onHit: (hit: SearchHit) => void, exact?: ExactSearch) {
    this.vault();
    if (exact) return this.#searchExact(query, limit, onHit, exact);
    if (splitTagQuery(query).tags.length) return this.#searchTagged(query, limit, onHit);
    const q = query.toLowerCase();
    let sent = 0;
    if (q.replace(/\W/g, "").length < 2) return 0;
    for (const [path, text] of this.files) {
      const at = text.toLowerCase().indexOf(q);
      if (at < 0 || sent >= limit) continue;
      const snippet = `${text.slice(Math.max(0, at - 30), at)}\u0002${text.slice(at, at + q.length)}\u0003${text.slice(at + q.length, at + q.length + 30)}`;
      const line = text.slice(0, at).split("\n").length - 1;
      onHit(withSections({ path, snippet, line, more: matchingLines(text.split("\n"), q).filter((m) => m.line > line) }, text));
      sent++;
    }
    // A PDF's hit: its page as the line.
    for (const [path, pages] of this.pdfText) {
      const page = pages.findIndex((p) => p.toLowerCase().includes(q));
      if (page < 0 || sent >= limit) continue;
      const text = pages[page];
      const at = text.toLowerCase().indexOf(q);
      onHit({ path, snippet: `${text.slice(0, at)}\u0002${text.slice(at, at + q.length)}\u0003${text.slice(at + q.length)}`, line: page, more: matchingLines(pages, q).filter((m) => m.line > page) });
      sent++;
    }
    return sent;
  }

  /** As the core's exact scan: notes only, most matches first, then path. */
  async #searchExact(query: string, limit: number, onHit: (hit: SearchHit) => void, exact: ExactSearch) {
    if (!query) return 0;
    const re = exactPattern(query, exact);
    const found: { hit: SearchHit; count: number }[] = [];
    for (const [path, text] of this.files) {
      if (!isNote(path)) continue;
      const all = [...text.matchAll(re)].filter((m) => m[0]);
      if (!all.length) continue;
      const at = all[0].index!;
      const start = text.lastIndexOf("\n", at - 1) + 1;
      const end = text.indexOf("\n", at) < 0 ? text.length : text.indexOf("\n", at);
      const marked = (line: string) => line.replace(re, (m) => (m ? `\u0002${m}\u0003` : m)).trim();
      const line = text.slice(0, start).split("\n").length - 1;
      const more = text.split("\n").flatMap((l, i) => (i > line && marked(l) !== l.trim() ? [{ snippet: marked(l), line: i }] : []));
      found.push({ hit: withSections({ path, snippet: marked(text.slice(start, end)), line, more }, text), count: all.length });
    }
    found.sort((a, b) => b.count - a.count || (a.hit.path < b.hit.path ? -1 : 1));
    const sent = found.slice(0, limit);
    for (const { hit } of sent) onHit(hit);
    return sent.length;
  }

  /** Notes with every tag (or a tag nested under it); with words, those
   *  must appear too. Snippets show the matched words or the tag's line. */
  async #searchTagged(query: string, limit: number, onHit: (hit: SearchHit) => void) {
    const { tags, words } = splitTagQuery(query);
    const q = words.toLowerCase();
    let sent = 0;
    for (const [path, text] of this.files) {
      if (sent >= limit || !isNote(path)) continue;
      const own = noteTags(text);
      const matches = (t: string) => ({ tag }: { tag: string }) => {
        const f = foldTag(tag).replace(/^\/+|\/+$/g, "");
        return f === t || f.startsWith(`${t}/`);
      };
      if (!tags.every((t) => own.some(matches(t)))) continue;
      const lines = text.split("\n");
      let line = 0;
      let at = 0;
      let len = 0;
      if (q) {
        const found = text.toLowerCase().indexOf(q);
        if (found < 0) continue;
        line = text.slice(0, found).split("\n").length - 1;
        at = found - (text.lastIndexOf("\n", found - 1) + 1);
        len = q.length;
      } else {
        const inline = own.find((t) => t.inline && matches(tags[0])(t));
        if (inline) {
          line = inline.line;
          at = lines[line].toLowerCase().indexOf(`#${foldTag(inline.tag)}`) + 1;
          len = inline.tag.length;
        } else {
          // Only in frontmatter: like the core, show the first line of the body.
          const start = text.startsWith("---") ? lines.findIndex((l, i) => i > 0 && /^(---|\.\.\.)\r?$/.test(l)) + 1 : 0;
          line = lines.findIndex((l, i) => i >= start && l.trim() !== "");
          if (line < 0) line = start;
        }
      }
      const l = lines[line] ?? "";
      const snippet = len ? `${l.slice(0, at)}\u0002${l.slice(at, at + len)}\u0003${l.slice(at + len)}` : l;
      onHit({ path, snippet: snippet.trim(), line, more: [] });
      sent++;
    }
    return sent;
  }

  /** Wiki links only, like the rest of the mock's link handling. */
  async linksFrom(path: string) {
    const text = this.get(this.diskPath(path, false));
    const targets = [...text.matchAll(WIKI)].map((m) => this.resolve(path, m[2]));
    return [...new Set(targets.filter((t): t is string => t !== null))];
  }
  async noteHistory(path: string): Promise<NoteVersion[]> {
    await this.wait();
    const now = this.get(path);
    const versions = [...(this.#history.get(path) ?? [])].reverse();
    if (versions[0]?.text === now) versions.shift();
    return versions.map(({ id, at }) => ({ id, at }));
  }

  async noteVersion(path: string, id: string) {
    await this.wait();
    return this.#history.get(path)?.find((v) => v.id === id)?.text ?? fail({ kind: "notFound", message: path });
  }

  #checkpoints = new Map<string, { before: Map<string, string>; changes?: { path: string; after: string | null }[] }>();

  async checkpointTake(key: string) {
    this.#checkpoints.set(key, { before: new Map(this.files) });
  }

  async checkpointClose(key: string) {
    const point = this.#checkpoints.get(key);
    if (!point) return fail({ kind: "notFound", message: key });
    const paths = new Set([...point.before.keys(), ...this.files.keys()]);
    point.changes = [...paths]
      .filter((p) => point.before.get(p) !== this.files.get(p))
      .sort()
      .map((path) => ({ path, after: this.files.get(path) ?? null }));
    return point.changes.map((c) => c.path);
  }

  async checkpointRevert(key: string, paths?: string[]) {
    const point = this.#checkpoints.get(key);
    if (!point?.changes) return fail({ kind: "notFound", message: key });
    const selected = paths && new Set(paths);
    const out = { undone: [] as string[], kept: [] as string[], created: [] as string[] };
    for (const { path, after } of point.changes) {
      if (selected && !selected.has(path)) continue;
      const was = point.before.get(path);
      if ((this.files.get(path) ?? null) !== after) out.kept.push(path);
      else if (was === undefined) out.created.push(path);
      else {
        this.externalWrite(path, was);
        out.undone.push(path);
      }
    }
    return out;
  }

  async checkpointDiff(key: string, paths?: string[]) {
    const point = this.#checkpoints.get(key);
    if (!point?.changes) return fail({ kind: "notFound", message: key });
    const selected = paths && new Set(paths);
    return point.changes.filter(({ path }) => !selected || selected.has(path)).map(({ path, after }) => ({ path, before: point.before.get(path) ?? null, after }));
  }

  /** The skill files outside the vault, by absolute path. */
  skills = new Map<string, string>();

  async skillList() { return [...this.skills.keys()].filter((p) => p.endsWith("/SKILL.md")); }

  async skillRead(path: string) {
    return this.skills.get(path) ?? fail({ kind: "notFound", message: path });
  }

  async keepNoteVersion(path: string) {
    await this.wait();
    const text = this.get(path);
    const latest = this.#history.get(path)?.at(-1);
    if (latest?.text === text) latest.local = false;
    else this.#put(path, text, false);
  }

  async keepNoteText(path: string, text: string) {
    await this.wait();
    this.#put(path, text, false);
  }

  #keep(path: string, text: string, local: boolean) {
    if (isNote(path) || isDrawing(path)) this.#put(path, text, local);
  }

  /** Keep `text` as the file's latest version, folding Orchid's saves within
   *  five minutes of one into it. */
  #put(path: string, text: string, local: boolean) {
    const versions = this.#history.get(path) ?? [];
    this.#history.set(path, versions);
    const latest = versions.at(-1);
    if (latest?.text === text) return;
    const now = Date.now();
    if (local && latest?.local && now - latest.started < 5 * 60_000) Object.assign(latest, { text, at: now });
    else versions.push({ id: `v${++this.#versionIds}`, started: now, at: now, local, text });
  }

  #moveHistory(from: string, to: string) {
    for (const [p, versions] of [...this.#history]) {
      if (!under(p, from)) continue;
      this.#history.delete(p);
      const dest = to + p.slice(from.length);
      this.#history.set(dest, [...(this.#history.get(dest) ?? []), ...versions].sort((a, b) => a.started - b.started));
    }
  }

  async linkedFrom(path: string) {
    path = this.diskPath(path, false);
    const notes = [...this.files.keys()].filter((p) => isNote(p) && p !== path);
    // Markdown links too, as the core's index has them: `[text](<a b.md>)`, `[text](a%20b.md)`.
    return notes.filter((p) => {
      const text = this.files.get(p)!;
      if ([...text.matchAll(WIKI)].some((m) => this.resolve(p, m[2]) === path)) return true;
      return [...text.matchAll(/\]\((<[^>\n]*>|[^)\s]+)/g)].some((m) => {
        const { file } = splitLink(m[1], true);
        return !isUrl(file) && this.resolve(p, file, true) === path;
      });
    });
  }
  async linkContexts(path: string): Promise<SearchHit[]> {
    const target = this.diskPath(path, false);
    return (await this.linkedFrom(path)).map((p) => {
      const text = this.files.get(p)!;
      const lines = text.split("\n").flatMap((l, line) => {
        const snippet = l.replace(WIKI, (link, ...parts: string[]) => (this.resolve(p, parts[1]) === target ? `\u0002${link}\u0003` : link)).trim();
        return snippet === l.trim() ? [] : [{ snippet, line }];
      });
      const [first, ...more] = lines;
      return withSections({ path: p, snippet: first?.snippet ?? "", line: first?.line ?? 0, more }, text);
    });
  }
  async headingsMatching(query: string, limit: number): Promise<HeadingMatch[]> {
    this.vault();
    const words = fold(query.trim()).split(/\s+/).filter(Boolean);
    if (!words.length) return [];
    const whole = words.join(" ");
    return [...this.files]
      .filter(([p]) => isNote(p))
      .flatMap(([p, text]) => sections(text).map((h) => ({ path: p, ...h })))
      .filter((h) => words.every((w) => fold(h.text).includes(w)))
      .sort((a, b) => Number(fold(b.text).startsWith(whole)) - Number(fold(a.text).startsWith(whole)) || a.text.length - b.text.length)
      .slice(0, limit);
  }
  async openTasks() {
    const open = new RegExp(OPEN_TASK, "gm");
    return [...this.files].reduce((n, [p, text]) => (isNote(p) ? n + [...text.matchAll(open)].length : n), 0);
  }
  async countMatches(query: string, exact: ExactSearch, skip: string[]): Promise<MatchCount> {
    const re = exactPattern(query, exact);
    const out = { notes: 0, matches: 0 };
    for (const [path, text] of this.files) {
      if (!isNote(path) || skip.includes(path)) continue;
      const found = [...text.matchAll(re)].filter((m) => m[0]).length;
      out.matches += found;
      if (found) out.notes++;
    }
    return out;
  }
  async replaceMatches(query: string, exact: ExactSearch, replacement: string, only: string | null, skip: string[]): Promise<ReplaceReport> {
    const re = exactPattern(query, exact);
    const report: ReplaceReport = { changed: [], skipped: [] };
    for (const [path, text] of [...this.files]) {
      if (!isNote(path) || skip.includes(path) || (only !== null && path !== only)) continue;
      const count = [...text.matchAll(re)].filter((m) => m[0]).length;
      if (!count) continue;
      const next = exact.regex ? text.replace(re, replacement) : text.replace(re, () => replacement);
      this.#keep(path, text, false);
      this.files.set(path, next);
      this.emit({ type: "modified", path, hash: hashText(next), origin: "local" });
      report.changed.push({ path, count, before: text, hash: hashText(next) });
    }
    return report;
  }
  async unlinkedMentions(path: string, limit = 50): Promise<SearchHit[]> {
    path = this.diskPath(path, false);
    const stem = (path.split("/").pop() ?? path).replace(/\.md$/i, "");
    if (stem.length < 2) return [];
    const linked = new Set(await this.linkedFrom(path));
    const re = new RegExp(`\\b${stem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
    const out: SearchHit[] = [];
    for (const [p, text] of this.files) {
      if (out.length >= limit) break;
      if (!isNote(p) || p === path || linked.has(p)) continue;
      const lines = text.split("\n");
      for (let i = 0; i < lines.length; i++) {
        const m = re.exec(lines[i]);
        if (m) {
          const line = lines[i];
          const snippet = `${line.slice(0, m.index)}\u0002${m[0]}\u0003${line.slice(m.index + m[0].length)}`.trim();
          out.push({ path: p, snippet, line: i, more: [] });
          break;
        }
      }
    }
    return out;
  }
  /** As the core: spellings that differ in case are one tag, shown as most
   *  notes write it; most used first. */
  async tags(): Promise<TagCount[]> {
    this.vault();
    const byFold = new Map<string, Map<string, number>>();
    for (const [path, text] of this.files) {
      if (!isNote(path)) continue;
      const own = new Map<string, string>();
      for (const { tag } of noteTags(text)) if (!own.has(foldTag(tag))) own.set(foldTag(tag), tag);
      for (const [f, tag] of own) {
        const spellings = byFold.get(f) ?? new Map<string, number>();
        spellings.set(tag, (spellings.get(tag) ?? 0) + 1);
        byFold.set(f, spellings);
      }
    }
    const tags = [...byFold].map(([f, spellings]) => {
      const [tag] = [...spellings].sort(([a, x], [b, y]) => y - x || (a < b ? -1 : a > b ? 1 : 0))[0];
      return { tag, count: [...spellings.values()].reduce((a, b) => a + b, 0), fold: f };
    });
    tags.sort((a, b) => b.count - a.count || (a.fold < b.fold ? -1 : a.fold > b.fold ? 1 : 0));
    return tags.map(({ tag, count }) => ({ tag, count }));
  }
  /** Paths shown in Finder and opened in other apps, oldest first. */
  revealed: string[] = [];
  async revealPath(path: string) {
    this.revealed.push(this.diskPath(path, false));
  }
  /** Tells Spanish by a few of its commonest words. */
  async identifyLanguage(text: string, among: string[]) {
    return among.includes("es") && (text.match(/\b(el|la|los|las|que|se|en|un|una)\b/gi)?.length ?? 0) > 2 ? "es" : null;
  }
  /** What was asked of `translate` (UI tests read this). */
  translated: string[] = [];
  async translate(from: string, to: string, text: string, within: string | null) {
    if (text) this.translated.push(text);
    const words: Record<string, string> = { madrugada: "Early morning.", queso: "Cheese", vacías: "Empty", mercado: "Market" };
    // In its sentence "vacías" is said otherwise than by itself.
    const at = text.indexOf("vacías");
    return { parts: within === null && at >= 0 ? [{ from: at, to: at + 6, text: "deserted" }] : [], text: words[text] ?? `${text} (${from} to ${to})`, lemma: within && text === "vacías" ? "vacío" : null };
  }
  async spokenLanguages(): Promise<string[]> {
    return [];
  }
  async sayText(): Promise<ArrayBuffer> {
    return new ArrayBuffer(0);
  }
  /** Previews opened with `openInBrowser` (UI tests read this). */
  openedInBrowser: BrowserTarget[] = [];
  async openInBrowser(target: BrowserTarget) {
    this.openedInBrowser.push(target);
  }
  /** Wiki links only, like the rest of the mock's link handling; an image a
   *  file names anywhere counts as used, as in the core. */
  async linkHealth(): Promise<LinkHealth> {
    this.vault();
    const deadLinks: LinkHealth["deadLinks"] = [];
    const used = new Set<string>();
    for (const [path, text] of this.files) {
      if (!isNote(path)) continue;
      text.split("\n").forEach((line, i) => {
        for (const m of line.matchAll(WIKI)) {
          if (!m[2]) continue; // [[#heading]]: this note
          const to = this.resolve(path, m[2]);
          if (to) used.add(to);
          else deadLinks.push({ path, line: i, target: m[2], kind: m[1] ? "embed" : "wiki", wiki: true });
        }
      });
    }
    const texts = [...this.files].filter(([p]) => TEXT.test(extensionOf(p))).map(([p, t]) => [p, fold(t)] as const);
    const unusedImages = [...this.files.keys()]
      .filter((p) => IMAGE.test(extensionOf(p)) && !used.has(p))
      .filter((p) => {
        const name = fold(fileName(p));
        return !texts.some(([q, t]) => q !== p && (t.includes(name) || t.includes(name.replaceAll(" ", "%20"))));
      })
      .sort();
    return { deadLinks, unusedImages };
  }
  async deadLinks(): Promise<DeadLink[]> {
    return (await this.linkHealth()).deadLinks;
  }
  async resolveLink(from: string, target: string, markdown = false): Promise<ResolvedLink | null> {
    this.vault();
    const { file, subpath } = splitLink(target, markdown);
    const path = this.resolve(from, file, markdown);
    return path === null ? null : { path, subpath };
  }

  async onVaultEvent(listener: (events: VaultEvent[]) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  assetUrl(path: string) {
    // A PDF's real bytes, so pdf.js can draw it; other files a placeholder.
    const file = this.existing(path);
    if (file && /\.pdf$/i.test(file) && this.files.has(file)) return `data:application/pdf;base64,${btoa(this.files.get(file)!)}`;
    return `data:image/svg+xml;utf8,${encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="60"><rect width="120" height="60" fill="#ede7ff"/><text x="8" y="34" font-size="12">${path}</text></svg>`,
    )}`;
  }

  private dropListeners = new Set<(paths: string[], at: { x: number; y: number }) => void>();
  /** Simulate dropping files from Finder at `at` (CSS pixels); put their
   *  bytes in `outside` first. */
  dropFiles(paths: string[], at: { x: number; y: number }) {
    this.dragFilesOver(null);
    for (const l of this.dropListeners) l(paths, at);
  }
  private dragListeners = new Set<(at: { x: number; y: number } | null) => void>();
  /** Simulate files from Finder dragged over `at` (null: gone). */
  dragFilesOver(at: { x: number; y: number } | null) {
    for (const l of this.dragListeners) l(at);
  }
  async onFileDragOver(listener: (at: { x: number; y: number } | null) => void) {
    this.dragListeners.add(listener);
    return () => { this.dragListeners.delete(listener); };
  }
  async onFileDrop(listener: (paths: string[], at: { x: number; y: number }) => void) {
    this.dropListeners.add(listener);
    return () => { this.dropListeners.delete(listener); };
  }

  private menuListeners = new Set<(id: string) => void>();
  /** Simulate choosing a native menu item. */
  menu(id: string) {
    for (const l of this.menuListeners) l(id);
  }
  async onMenu(listener: (id: string) => void) {
    this.menuListeners.add(listener);
    return () => { this.menuListeners.delete(listener); };
  }

  /** Simulate the vault folder disappearing (false) and coming back. */
  available = true;
  rescans = 0;
  async vaultAvailable() {
    return this.available;
  }
  async rescan() {
    this.rescans++;
  }

  /** The zoom factor last set with `setZoom`. */
  zoom = 1;
  async setZoom(factor: number) {
    this.zoom = factor;
  }
  /** The terminal: its size, what was typed, how many times it was started,
   *  and in which folder. Its shell says it's ready, then echoes what's typed. */
  terminal: { dir: string; cols: number; rows: number; typed: string; starts: number; output: (data: Uint8Array) => void; exit: (code: number | null) => void } | null = null;
  async terminalOpen(dir: string, cols: number, rows: number, onOutput: (data: Uint8Array) => void, onExit: (code: number | null) => void) {
    const starts = (this.terminal?.starts ?? 0) + 1;
    this.terminal = { dir, cols, rows, typed: "", starts, output: onOutput, exit: onExit };
    onOutput(new TextEncoder().encode("shell ready\r\n"));
  }
  async terminalWrite(data: string) {
    if (!this.terminal) return;
    this.terminal.typed += data;
    this.terminal.output(new TextEncoder().encode(data));
  }
  async terminalResize(cols: number, rows: number) {
    if (this.terminal) Object.assign(this.terminal, { cols, rows });
  }
  /** What the user's terminal looks like: nothing set, as without Ghostty. */
  terminalLook: TerminalTheme = { background: null, foreground: null, cursor: null, cursorText: null, selectionBackground: null, selectionForeground: null, palette: [], fontFamily: null, fontSize: null };
  async terminalTheme() {
    return this.terminalLook;
  }
  /** End the shell as if it quit by itself. */
  endTerminal(code: number) {
    const ended = this.terminal;
    this.terminal = null;
    ended?.exit(code);
  }
  /** Where the traffic lights were last put. */
  trafficLights = { x: 16, y: 25 };
  async setTrafficLights(x: number, y: number) {
    this.trafficLights = { x, y };
  }
  async onFullscreen() {
    return () => {};
  }
  /** Tells the app it has been in the background a while, or is back (UI tests). */
  background: (on: boolean) => void = () => {};
  async onBackground(listener: (on: boolean) => void) {
    this.background = listener;
    return () => {};
  }
  async requestAttention() {}
  async setWindowTitle() {}
  /** The menu's shortcuts as last set, by item id. */
  shortcuts: Record<string, string> = {};
  async setShortcuts(accelerators: Record<string, string>) {
    this.shortcuts = { ...accelerators };
  }
  /** The newer release there is to install, as its version. */
  update: string | null = null;
  installedUpdate: string | null = null;
  restarted = false;
  async installUpdate() {
    this.installedUpdate = this.update;
    return this.update;
  }
  async restart() { this.restarted = true; }
  /** Each vault's remembered state files, by root, then `scope/name`. */
  stateFiles = new Map<string, Map<string, string>>();
  async vaultState(): Promise<VaultStateFiles | null> {
    const root = this.info?.root;
    if (!root) return null;
    const files = this.stateFiles.get(root) ?? new Map<string, string>();
    const pick = (scope: StateScope) => Object.fromEntries([...files].flatMap(([k, v]) => (k.startsWith(`${scope}/`) ? [[k.slice(scope.length + 1), v]] : [])));
    return { root, vault: pick("vault"), machine: pick("machine") };
  }
  async writeVaultState(root: string, scope: StateScope, name: string, text: string, seen?: string): Promise<string | null> {
    if (root !== this.info?.root) return null;
    if (!this.stateFiles.has(root)) this.stateFiles.set(root, new Map());
    const files = this.stateFiles.get(root)!;
    const now = files.get(`${scope}/${name}`);
    if (seen !== undefined && now !== undefined && now !== seen && now !== text) return now;
    files.set(`${scope}/${name}`, text);
    return null;
  }
  /** The menu's greyed-out and ticked items as last set, by item id. */
  menuState: Record<string, { enabled: boolean; checked?: boolean }> = {};
  async setMenuState(states: Record<string, { enabled: boolean; checked?: boolean }>) {
    this.menuState = { ...this.menuState, ...states };
  }

  mediaUrl(path: string) {
    const pasted = this.pasted.get(path);
    if (pasted) return `data:image/${extensionOf(path).slice(1)};base64,${pasted}`;
    return `data:image/svg+xml;utf8,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="160" height="90"><text x="8" y="48" font-size="12">${path}</text></svg>`)}`;
  }

  /** The page as a data URL; HTML gets `pagePlace.js` first, as `pages.rs`
   *  serves it. */
  pageUrl(path: string) {
    const svg = extensionOf(path).toLowerCase() === ".svg";
    let text = this.files.get(this.existing(path) ?? path) ?? "";
    if (!svg) text = text.replace(/^(\s*<!doctype[^>]*>)?/i, (doctype) => `${doctype}<script>${PAGE_PLACE}</script>`);
    return `data:${svg ? "image/svg+xml" : "text/html"};charset=utf-8,${encodeURIComponent(text)}`;
  }

  // ---- Run file --------------------------------------------------------------
  // Stands in for programs: "runs" a file by printing its text. A line
  // `exit N` ends with code N (its text on stderr); a line `wait` keeps it
  // running until stopped. Like the shell, only known extensions run.
  /** Runs not yet finished, by id: call to end one as stopped. */
  private running = new Map<number, () => void>();
  /** Every run started (UI tests read this). */
  runs: string[] = [];
  async runFile(path: string, runId: number, onOutput: (output: RunOutput) => void, compile = false): Promise<RunExit> {
    this.vault();
    this.check(path);
    const file = this.existing(path);
    if (file === undefined || !this.files.has(file)) return fail({ kind: "notFound", message: path });
    if (runKind(file!) !== "program") {
      fail({ kind: "cantRun", message: `Orchid doesn't know how to run ${extensionOf(file!) || "these"} files.` });
    }
    if (compile) {
      onOutput({ type: "command", line: `compile ${fileName(file!)}` });
      return { code: 0, millis: 1, stopped: false };
    }
    this.runs.push(file!);
    const text = this.files.get(file!)!;
    onOutput({ type: "command", line: `run ${fileName(file!)}` });
    let code = 0;
    for (const line of text.split("\n")) {
      const exit = /^exit (\d+)$/.exec(line.trim());
      if (exit) {
        code = Number(exit[1]);
        onOutput({ type: "stderr", text: `${line}\n` });
        break;
      }
      if (line.trim() === "wait") {
        await new Promise<void>((resolve) => this.running.set(runId, resolve));
        return { code: null, millis: 1, stopped: true };
      }
      onOutput({ type: "stdout", text: `${line}\n` });
    }
    // A manim scene file "renders" one picture.
    if (code === 0 && importsManim(text)) onOutput({ type: "media", path: `/cache/run/media/${fileName(file!)}.png`, mime: "image/png" });
    return { code, millis: 1, stopped: false };
  }
  async sceneFile(path: string) {
    this.vault();
    const file = this.existing(path);
    return file !== undefined && /\.py$/i.test(file) && importsManim(this.files.get(file) ?? "");
  }
  async renderScene(note: string, code: string) {
    this.vault();
    this.existing(note);
    // A block with a scene "renders" one picture of it; any other fails.
    const name = /^\s*class\s+(\w+)\s*\(\s*\w*Scene\s*\)/m.exec(code)?.[1];
    if (!name) fail({ kind: "cantRun", message: "The block rendered no scene." });
    return [{ path: `/cache/scenes/${hashText(code)}/000-${name}.png`, mime: "image/png" }];
  }
  async stopRun(runId: number) {
    this.running.get(runId)?.();
    this.running.delete(runId);
  }

  /** Typst, faked: a page per `#pagebreak()`, its lines as PDF text; a
   *  `#panic(…)` line fails. Keys are the pages' text. */
  async typeset(path: string, text: string, have: string[]): Promise<Typeset> {
    this.vault();
    this.existing(path);
    const lines = text.split("\n");
    const failed = lines.findIndex((l) => l.includes("#panic("));
    if (failed >= 0) return { pages: null, pdf: null, errors: [{ message: "panicked", line: failed + 1 }] };
    const pages = text.split("#pagebreak()").map((page) => page.trim());
    const same = pages.length === have.length && pages.every((page, i) => page === have[i]);
    this.typesetRows.set(path, typesetRows(text));
    return { pages, pdf: same ? null : new TextEncoder().encode(textPdf(pages)), errors: [] };
  }
  /** The rows of each previewed file's pages, as last typeset. */
  private typesetRows = new Map<string, TypesetRow[]>();
  /** A line's place is its row of text on its page (as `textPdf` sets them). */
  async typesetPlace(path: string, line: number, _offset: number): Promise<PagePlace | null> {
    const row = this.typesetRows.get(path)?.find((r) => r.line === line);
    if (!row) return null;

    const box = {
      x: 60,
      y: ROW_TOP + row.at * ROW_STEP - 11,
      width: Math.max(10, row.length * 7.5),
      height: 14,
    };
    return { page: row.page, boxes: [box] };
  }
  async typesetSpot(path: string, page: number, _x: number, y: number): Promise<SourcePlace | null> {
    const at = Math.round((y + 4 - ROW_TOP) / ROW_STEP);
    const row = this.typesetRows.get(path)?.find((r) => r.page === page && r.at === at);
    return row ? { line: row.line, column: 0 } : null;
  }
  async prepareTypeset() {}
  async prepareRun(_path: string) {}
  async savedLeanEnglish(_path: string): Promise<LeanReading | null> {
    return null;
  }

  /** Lean, faked: each `theorem name : …` line is one; `error` fails. */
  async leanInEnglish(path: string, _runId: number): Promise<LeanReading> {
    this.vault();
    const lines = (this.files.get(this.existing(path)!) ?? "").split("\n");
    const errors = lines.flatMap((l, i) => (l === "error" ? [{ line: i + 1, text: "unexpected token" }] : []));
    const theorems = lines.flatMap((l) => {
      const [, name, says] = /^theorem (\w+) : (.*)$/.exec(l) ?? [];
      return name ? [`> [!theorem] Theorem — **${name}**\n> Then $${says}$.\n>\n> > [!proof]\n> > - **Case** one.\n> > \t- This holds by definition.`] : [];
    });
    return { errors, text: errors.length ? "" : theorems.join("\n\n") };
  }
  /** A PDF of the saved page's source text. */
  async printPage(path: string): Promise<Uint8Array> {
    this.vault();
    const file = this.existing(path);
    if (file === undefined || !this.files.has(file)) return fail({ kind: "notFound", message: path });
    return new TextEncoder().encode(textPdf([this.files.get(file)!]));
  }
  async forgetTypeset() {}

  // ---- Notebook cells --------------------------------------------------------
  // A fake Python kernel (see the plan's "mock kernel's language"); every
  // other language "runs fresh" by echoing its lines.
  private sessions = new Map<string, { vars: Map<string, number>; count: number }>();
  private dead = new Set<string>();
  private hinted = new Set<string>();
  private cellStops = new Map<number, () => void>();
  private cellAnswers = new Map<number, (value: string | null) => void>();
  private cellParks = new Map<number, () => void>();
  /** Each note's runs in a language take turns, as the backend's `order`;
   *  renamed, a note's turns move with it (`note` is its name now). */
  private cellTurns = new Map<string, { last: Promise<unknown>; note: { name: string } }>();
  /** Cells stopped while they waited their turn. */
  private cellsStopped = new Set<number>();
  /** Code of every cell run (UI tests read this). */
  cellsRun: string[] = [];
  forgotten: { note: string; language: string; names: string[] }[] = [];
  sessionsClosed: string[] = [];

  async cellLanguages() {
    return [...cellLanguages];
  }

  runCell(note: string, language: string, code: string, cellId: number, onOutput: (o: CellOutput) => void, ahead: string[] = [], answers: string[] = []): Promise<CellExit> {
    const key = `${note}\n${language.toLowerCase()}`;
    const turns = this.cellTurns.get(key) ?? { last: Promise.resolve(), note: { name: note } };
    const run = turns.last.then((): Promise<CellExit> | CellExit => {
      if (this.cellsStopped.delete(cellId)) return { count: null, millis: 0, status: "stopped" };
      return this.#runCellNow(turns.note.name, language, code, cellId, onOutput, ahead, answers);
    });
    turns.last = run.catch(() => {});
    this.cellTurns.set(key, turns);
    return run;
  }

  async #runCellNow(note: string, language: string, code: string, cellId: number, onOutput: (o: CellOutput) => void, ahead: string[], answers: string[]): Promise<CellExit> {
    const given = [...answers];
    this.vault();
    this.cellsRun.push(code);
    const lang = language.toLowerCase() === "py" ? "python" : language.toLowerCase();
    if (lang !== "python") {
      if (!this.hinted.has(lang)) {
        this.hinted.add(lang);
        onOutput({ type: "note", text: `No ${lang} kernel, so this ran on its own.` });
      }
      onOutput({ type: "started", kernel: "Run fresh" });
      for (const line of code.split("\n")) onOutput({ type: "stream", stderr: false, text: `${line.replace(/^echo /, "")}\n` });
      return { count: null, millis: 1, status: "ok" };
    }
    const key = `${note}\n${lang}`;
    let session = this.sessions.get(key);
    if (!session || this.dead.has(key)) {
      const restarted = this.dead.delete(key);
      session = { vars: new Map(), count: 0 };
      this.sessions.set(key, session);
      if (restarted) onOutput({ type: "note", text: "The session restarted, so earlier variables are gone." });
    }
    onOutput({ type: "started", kernel: "Python (mock)" });
    const lacking = [...new Set([code, ...ahead].flatMap((c) => this.#imports(c)))].filter((m) => !MOCK_STDLIB.has(m) && !this.installed.has(`${note}\n${m}`));
    if (lacking.length) {
      onOutput({ type: "installing", packages: lacking });
      // Only the cell's own are told about: a queued cell's that won't
      // install is looked for again at its own run (packages.rs ensure).
      const own = new Set(this.#imports(code));
      const bad = (m: string) => m.startsWith("nosuch");
      const failed = lacking.filter((m) => bad(m) && own.has(m));
      for (const m of lacking) if (!bad(m)) this.installed.add(`${note}\n${m}`);
      onOutput({ type: "installed", failed, log: failed.length ? `No package named ${failed[0]}` : "" });
      if (failed.length) onOutput({ type: "note", text: `Couldn't install ${failed.join(", ")}.` });
    }
    session.count++;
    const value = (expr: string): number => {
      const sum = expr.split("+").map((p) => p.trim());
      return sum.reduce((total, p) => {
        if (/^\d+$/.test(p)) return total + Number(p);
        if (!session.vars.has(p)) throw new Error(p);
        return total + session.vars.get(p)!;
      }, 0);
    };
    const lines = code
      .split("\n")
      .map((raw, n) => ({ raw, number: n + 1 }))
      .filter(({ raw }) => raw.trim() && !/^\s*(import|from)\s/.test(raw));
    let at = 1;
    try {
      for (const [i, { raw, number }] of lines.entries()) {
        const line = raw.trim();
        at = number;
        const asked = /^(\w+)\s*=\s*input\("(.*)"\)$/.exec(line);
        if (asked) {
          let answer = given.shift() ?? null;
          if (answer === null) {
            // Asked once it can be answered or set aside, as the kernel asks.
            const got = await new Promise<string | null | "parked">((resolve) => {
              this.cellAnswers.set(cellId, resolve);
              this.cellStops.set(cellId, () => resolve(null));
              this.cellParks.set(cellId, () => resolve("parked"));
              onOutput({ type: "input", prompt: asked[2], password: false });
            });
            this.cellAnswers.delete(cellId);
            this.cellParks.delete(cellId);
            if (got === "parked") return { count: session.count, millis: 1, status: "asking" };
            answer = got;
          }
          if (answer === null) return { count: session.count, millis: 1, status: "stopped" };
          onOutput({ type: "stream", stderr: false, text: `${asked[2]}${answer}\n` });
          session.vars.set(asked[1], Number(answer) || 0);
          continue;
        }
        const assign = /^(\w+)\s*=\s*(.+)$/.exec(line);
        const print = /^print\((.*)\)$/.exec(line);
        if (assign) session.vars.set(assign[1], value(assign[2]));
        else if (print) onOutput({ type: "stream", stderr: false, text: `${value(print[1])}\n` });
        else if (line === "plot") onOutput({ type: "image", mime: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=" });
        else if (line === "fail") throw new Error("fail");
        else if (line === "wait") {
          await new Promise<void>((resolve) => this.cellStops.set(cellId, resolve));
          return { count: session.count, millis: 1, status: "stopped" };
        } else if (line === "crash") {
          this.dead.add(key);
          return { count: null, millis: 1, status: "died" };
        } else if (i === lines.length - 1) onOutput({ type: "value", text: String(value(line)) });
      }
    } catch (e) {
      onOutput({ type: "error", name: "NameError", message: (e as Error).message, traceback: [`Cell In[${session.count}], line ${at}`, `NameError: ${(e as Error).message}`] });
      return { count: session.count, millis: 1, status: "error" };
    }
    return { count: session.count, millis: 1, status: "ok" };
  }

  async answerInput(cellId: number, value: string) {
    this.cellAnswers.get(cellId)?.(value);
  }

  async parkCell(cellId: number) {
    const park = this.cellParks.get(cellId);
    park?.();
    return park !== undefined;
  }

  async stopCell(cellId: number) {
    const stop = this.cellStops.get(cellId);
    if (!stop) this.cellsStopped.add(cellId);
    stop?.();
    this.cellStops.delete(cellId);
  }

  async forgetVariables(note: string, language: string, names: string[]) {
    const lang = canonicalLanguage(language);
    if (!names.length || (lang !== "python" && lang !== "r")) return;
    const key = `${note}\n${lang}`;
    const session = this.sessions.get(key);
    if (!session || this.dead.has(key)) return;
    this.forgotten.push({ note, language: lang, names: [...names] });
    for (const name of names) session.vars.delete(name);
  }

  async closeSessions(note: string) {
    this.sessionsClosed.push(note);
    for (const key of [...this.sessions.keys()]) if (key.startsWith(`${note}\n`)) this.sessions.delete(key);
  }

  async dropWrittenFiles() {}

  warmed: string[] = [];
  cooled: string[] = [];
  /** Packages the mock installed, as `note\nname`. */
  installed = new Set<string>();

  #imports(code: string): string[] {
    const names: string[] = [];
    for (const line of code.split("\n")) {
      const m = /^\s*(?:import|from)\s+([A-Za-z_]\w*)/.exec(line);
      if (m && !names.includes(m[1])) names.push(m[1]);
    }
    return names;
  }

  /** Every format asked for, in order. */
  formatted: { path: string; language: string; code: string; cell: boolean }[] = [];
  /** How long a format takes, in ms. */
  formatDelay = 0;
  /** Whether the formatter is installed; if not, a format not waiting
   *  rejects, and installs it. */
  formatterInstalled = true;

  /** Like a formatter for the languages Orchid formats: spaces around
   *  `*`, `+` and `=` (not `==`), and fails on unbalanced brackets. */
  async formatCode(path: string, language: string, code: string, cell: boolean, wait = true): Promise<string | null> {
    if (!wait && !this.formatterInstalled) {
      this.formatterInstalled = true;
      fail({ kind: "cantFormat", message: "Installing ruff" });
    }
    this.formatterInstalled = true;
    this.formatted.push({ path, language, code, cell });
    if (this.formatDelay) await new Promise((r) => setTimeout(r, this.formatDelay));
    if (!/^(python|py|julia|jl|r|rust|rs|c|cpp|h|js|ts|javascript|typescript)$/i.test(language)) return null;
    const count = (re: RegExp) => code.match(re)?.length ?? 0;
    if (count(/\(/g) !== count(/\)/g)) fail({ kind: "cantFormat", message: "Expected ')'" });
    return code.replace(/(\w)[ \t]*([*+])[ \t]*(?=\w)/g, "$1 $2 ").replace(/(\w)[ \t]*=[ \t]*(?=[\w"'(\[])/g, "$1 = ");
  }
  /** Every `formatCells`, by its codes. */
  formattedCells: string[][] = [];
  async formatCells(path: string, language: string, codes: string[], wait = true): Promise<Formatted[]> {
    this.formattedCells.push(codes);
    return Promise.all(
      codes.map((code) =>
        this.formatCode(path, language, code, true, wait).then(
          (Ok): Formatted => ({ Ok }),
          (e: unknown): Formatted => ({ Err: detailOf(e) }),
        ),
      ),
    );
  }

  /** What `formatConfig` says of each folder's config files ("" if not here). */
  formatConfigs: Record<string, string> = {};
  async formatConfig(path: string): Promise<string> {
    return this.formatConfigs[parent(path)] ?? "";
  }

  async warmSession(note: string, language: string) {
    this.warmed.push(`${note}\n${language}`);
    return canonicalLanguage(language) === "python" ? "Python (mock)" : null;
  }

  /** Programs built ahead of a run. */
  builtAhead: string[] = [];
  async buildAhead(_note: string, _language: string, code: string) {
    this.builtAhead.push(code);
  }

  async completeCode(): Promise<KernelCompletions | null> {
    return null;
  }

  async codeArguments(): Promise<KernelArgument[] | null> {
    return null;
  }

  async coolSessions(note: string) {
    this.cooled.push(note);
  }

  async renameSessions(from: string, to: string) {
    for (const [key, turns] of [...this.cellTurns]) {
      const [note, lang] = key.split("\n");
      if (note === from || note.startsWith(`${from}/`)) {
        turns.note.name = `${to}${note.slice(from.length)}`;
        this.cellTurns.delete(key);
        this.cellTurns.set(`${turns.note.name}\n${lang}`, turns);
      }
    }
    for (const [key, s] of [...this.sessions]) {
      const [note, lang] = key.split("\n");
      if (note === from || note.startsWith(`${from}/`)) {
        this.sessions.delete(key);
        this.sessions.set(`${to}${note.slice(from.length)}\n${lang}`, s);
      }
    }
  }

  /** Like the real analysis for the mock kernel's language: `x = …` defines
   *  `x`; every other name read is a use. Other languages aren't analysed. */
  async analyzeCells(language: string, codes: string[]): Promise<(Symbols | null)[]> {
    if (canonicalLanguage(language) !== "python") return codes.map(() => null);
    const mockBuiltins = new Set(["print", "plot", "fail", "wait", "crash", "import", "input"]);
    return codes.map((code) => {
      const defines = new Set<string>();
      const uses = new Set<string>();
      const importedModules = new Set<string>();
      let imports = false;
      let openImport = false;
      for (const raw of code.split("\n")) {
        const line = raw.replace(/#.*/, "").trim();
        const fromImp = /^from\s+([\w.]+)\s+import\s+(.*)$/.exec(line);
        if (fromImp) {
          imports = true;
          for (const seg of fromImp[1].split(".")) importedModules.add(seg);
          if (fromImp[2].includes("*")) openImport = true;
          continue;
        }
        const imp = /^import\s+(.+)$/.exec(line);
        if (imp) {
          imports = true;
          for (const part of imp[1].split(",")) {
            const mod = part.trim().split(/\s+as\s+/)[0];
            for (const seg of mod.split(".")) importedModules.add(seg);
          }
          continue;
        }
        const assign = /^(\w+)\s*=\s*(.*)$/.exec(line);
        if (assign) defines.add(assign[1]);
        for (const name of (assign ? assign[2] : line).match(/[A-Za-z_]\w*/g) ?? []) {
          if (!mockBuiltins.has(name)) uses.add(name);
        }
      }
      for (const d of defines) uses.delete(d);
      const out: Symbols = { defines: [...defines].sort(), uses: [...uses].sort(), imports };
      if (openImport) out.openImport = true;
      if (importedModules.size) out.importedModules = [...importedModules].sort();
      return out;
    });
  }

  /** Notebooks' saved outputs, by path (UI tests read and seed this). */
  outputs = new Map<string, string>();

  async loadOutputs(note: string, snapshot = false) {
    if (snapshot) {
      const last = this.#outputVersions.get(note);
      return last ? JSON.stringify({ revision: last.revision, cells: [...last.cells] }) : null;
    }
    return this.outputs.get(note) ?? null;
  }

  #outputVersions = new Map<string, { revision: string; cells: Map<number, unknown> }>();

  async saveOutputs(note: string, json: string): Promise<string | null> {
    const patch: { base: string | null; remove: number[]; cells: [number, unknown][] } = JSON.parse(json);
    const last = this.#outputVersions.get(note);
    if (patch.base !== null && last?.revision !== patch.base) return null;
    const cells = new Map(patch.base === null ? [] : last?.cells);
    for (const id of patch.remove) cells.delete(id);
    for (const [id, value] of patch.cells) cells.set(id, value);
    const revision = crypto.randomUUID();
    this.#outputVersions.set(note, { revision, cells });
    const ordered = [...cells].sort(([a], [b]) => a - b).map(([, value]) => value);
    if (ordered.length) this.outputs.set(note, JSON.stringify({ version: 1, cells: ordered }));
    else this.outputs.delete(note);
    return revision;
  }

  /** Source files have no language server in the mock. */
  async lspServer(_path: string, _cells?: string): Promise<LspServer | null> {
    return null;
  }
  async rustWordDocs(_word: string): Promise<string | null> {
    return null;
  }
  async lspStart(): Promise<LspExit> {
    return { code: 0, stderr: "" };
  }
  async lspSend() {}
  async lspSendBatch() {}
  async lspStop() {}

  /** Agents started (UI tests read these), by id. */
  agents = new Map<number, MockAgent>();
  /** Commands the copilot started, as program + args. */
  agentCommands: string[][] = [];
  /** Programs that aren't installed. */
  missingPrograms = new Set<string>();
  /** Programs that aren't signed in. */
  signedOutPrograms = new Set<string>();
  #agentExits = new Map<number, (exit: AgentExit) => void>();
  #agentRpcs = new Map<number, RpcConnection>();
  #agentPending = new Map<number, Map<number | string, { resolve: (r: unknown) => void; reject: (e: unknown) => void }>>();
  #mockReqId = 0;
  async startAgent(agentId: number, program: string, args: string[], _env: [string, string][], files: [string, string][], onEvents: (events: AgentEvent[]) => void): Promise<AgentExit> {
    this.vault();
    this.agentCommands.push([program, ...args]);
    const config = files.find(([name]) => name === "devin.json")?.[1];
    const startModel = config ? (JSON.parse(config) as { agent?: { model?: string } }).agent?.model : undefined;
    if (this.missingPrograms.has(program)) fail({ kind: "cantRun", message: `${program} isn't installed (looked in your shell's PATH).` });
    const pending = new Map<number | string, { resolve: (r: unknown) => void; reject: (e: unknown) => void }>();
    this.#agentPending.set(agentId, pending);
    let agent!: MockAgent;
    const rpc = new RpcConnection((line) => agent.receive(line));
    rpc.onNotification = (method, params) => {
      if (method === "session/update") {
        const p = params as { sessionId: string; update: SessionUpdate };
        onEvents([{ kind: "update", sessionId: p.sessionId, update: p.update }]);
      }
    };
    rpc.onRequest = (method, params) => {
      if (
        method !== "session/request_permission" &&
        method !== "fs/read_text_file" &&
        method !== "fs/write_text_file"
      ) {
        return Promise.reject(new RpcFailure(METHOD_NOT_FOUND, `Orchid doesn't support ${method}`));
      }
      const reqId = `mock-${++this.#mockReqId}`;
      return new Promise((resolve, reject) => {
        pending.set(reqId, { resolve, reject });
        onEvents([{ kind: "request", id: reqId, method, params }]);
      });
    };
    agent = new MockAgent({
      root: this.info!.root,
      writeFile: (path, text) => this.externalWrite(path, text),
      readFile: (path) => this.files.get(path) ?? null,
      // Devin's are the mock's own; opencode's is a free one; any other agent offers one.
      startModel,
      signedOut: this.signedOutPrograms.has(program),
      models: program === "devin" ? undefined : program === "opencode" ? [{ value: "opencode/big-pickle", name: "Big Pickle" }] : [{ value: "big", name: "Big 2" }],
      // Like the shell: lines arrive on a later task.
      send: (line) => void Promise.resolve().then(() => this.agents.has(agentId) && rpc.receive(line)),
    });
    this.agents.set(agentId, agent);
    this.#agentRpcs.set(agentId, rpc);
    return new Promise((resolve) => this.#agentExits.set(agentId, resolve));
  }
  async agentRequest<T = unknown>(agentId: number, method: string, params: unknown): Promise<T> {
    const rpc = this.#agentRpcs.get(agentId);
    if (!rpc) return fail({ kind: "notFound", message: `agent ${agentId}` });
    return rpc.request<T>(method, params);
  }
  async agentNotify(agentId: number, method: string, params: unknown) {
    const rpc = this.#agentRpcs.get(agentId);
    if (!rpc) return fail({ kind: "notFound", message: `agent ${agentId}` });
    rpc.notify(method, params);
  }
  async agentReply(agentId: number, id: number | string, result: unknown, error?: AcpRpcError) {
    const map = this.#agentPending.get(agentId);
    const call = map?.get(id);
    if (!call) return;
    map!.delete(id);
    if (error) call.reject(new RpcFailure(error.code, error.message, error.data));
    else call.resolve(result);
  }
  #dropAgent(agentId: number, reason: string) {
    this.agents.delete(agentId);
    this.#agentRpcs.get(agentId)?.close(new Error(reason));
    this.#agentRpcs.delete(agentId);
    const pending = this.#agentPending.get(agentId);
    if (pending) {
      this.#agentPending.delete(agentId);
      for (const call of pending.values()) call.reject(new Error(reason));
    }
  }
  /** The agent left a command running. */
  agentLeftRunning = false;
  async agentIdle(_agentId: number) {
    return !this.agentLeftRunning;
  }
  async stopAgent(agentId: number) {
    this.#dropAgent(agentId, "The agent was stopped");
    this.#agentExits.get(agentId)?.({ code: null, stderr: "", stopped: true });
    this.#agentExits.delete(agentId);
  }
  /** Saved copilot chats, by vault root, then id (as the app keeps them). */
  chats = new Map<string, Map<string, string>>();
  #chatsHere() {
    this.vault();
    const root = this.info!.root;
    if (!this.chats.has(root)) this.chats.set(root, new Map());
    return this.chats.get(root)!;
  }
  async chatsList() {
    return [...this.#chatsHere().values()].flatMap((text) => {
      try {
        const meta = (JSON.parse(text) as { meta?: unknown }).meta;
        return meta === undefined ? [] : [meta];
      } catch {
        return [];
      }
    });
  }
  async chatLoad(id: string) {
    return this.#chatsHere().get(id) ?? fail({ kind: "notFound", message: id });
  }
  async chatSave(id: string, chat: string) {
    if (!/^[\w-]{1,64}$/.test(id)) fail({ kind: "invalidPath", message: id });
    this.#chatsHere().set(id, chat);
  }
  async chatDelete(id: string) {
    this.#chatsHere().delete(id);
  }
  /** Long PDFs' text saved for the agent, by file. */
  pdfTexts = new Map<string, string>();
  async pdfReadPages(path: string, from: number, to: number): Promise<PdfPagesResult> {
    if (!this.files.has(path)) fail({ kind: "notFound", message: path });
    const pages = this.pdfText.get(path) ?? [];
    const totalPages = pages.length;
    const chunks: string[] = [];
    for (let p = Math.max(1, from); p <= Math.min(to, totalPages); p++) {
      const trimmed = (pages[p - 1] ?? "").trim();
      if (trimmed) chunks.push(`[Page ${p}]\n${trimmed}`);
    }
    return { totalPages, from, to: Math.min(to, totalPages), text: chunks.join("\n\n") };
  }
  async pdfOutline(path: string): Promise<PdfOutlineEntry[] | null> {
    if (!this.files.has(path)) fail({ kind: "notFound", message: path });
    return null;
  }
  async pdfAnnotations(path: string): Promise<PdfAnnotationEntry[] | null> {
    if (!this.files.has(path)) fail({ kind: "notFound", message: path });
    return null;
  }
  async pdfExtractText(path: string): Promise<string> {
    if (!this.files.has(path)) fail({ kind: "notFound", message: path });
    const pages = this.pdfText.get(path) ?? [];
    return pages
      .map((t, i) => (t.trim() ? `[Page ${i + 1}]\n${t.trim()}` : ""))
      .filter(Boolean)
      .join("\n\n");
  }
  async pdfContext(path: string, inline: boolean, limit: number): Promise<PdfContext> {
    const text = await this.pdfExtractText(path);
    const long = text.length > limit;
    if (!text || (inline && !long)) return { text };
    const file = await this.pdfTextSave(path, text);
    return { file, long, pages: text.match(/^\[Page \d+\]$/gm)?.length ?? 0 };
  }
  async pdfContextRead(path: string, { page, line = 1, limit }: { page?: number; line?: number; limit?: number }) {
    const text = this.pdfTexts.get(`/mock/cache/pdf-text/${path.replace(/\.pdf$/i, "")}.txt`);
    if (text === undefined) return fail({ kind: "notFound", message: path });
    if (page !== undefined) {
      const { pdfPageWindow } = await import("../agent/pdfPages");
      return pdfPageWindow(text, page);
    }
    return text.split("\n").slice(line - 1, limit === undefined ? undefined : line - 1 + limit).join("\n");
  }
  async pdfTextSave(path: string, text: string) {
    const file = `/mock/cache/pdf-text/${path.replace(/\.pdf$/i, "")}.txt`;
    this.pdfTexts.set(file, text);
    return file;
  }
  /** Images pasted into the copilot, by file: their bytes as base64. */
  pasted = new Map<string, string>();
  async pastedImageSave(ext: string, bytes: Uint8Array) {
    const file = `/mock/cache/pasted/Pasted image ${this.pasted.size + 1}.${ext}`;
    this.pasted.set(file, btoa(String.fromCharCode(...bytes)));
    return file;
  }
  #toolListener: ((call: CopilotToolCall) => void) | null = null;
  #toolReplies = new Map<number, (reply: { text: string; isError: boolean; images?: { data: string; mimeType: string }[] }) => void>();
  #toolIds = 0;
  async copilotTools() {
    return { command: "orchid", args: ["--copilot-tools"] };
  }
  async onCopilotTool(listener: (call: CopilotToolCall) => void) {
    this.#toolListener = listener;
    return () => {
      this.#toolListener = null;
    };
  }
  async copilotToolReply(id: number, text: string, isError: boolean, images?: { data: string; mimeType: string }[]) {
    this.#toolReplies.get(id)?.({ text, isError, ...(images?.length ? { images } : {}) });
    this.#toolReplies.delete(id);
  }
  /** The agent calls one of Orchid's tools. */
  callTool(tool: string, args: Record<string, unknown>) {
    const id = ++this.#toolIds;
    return new Promise<{ text: string; isError: boolean; images?: { data: string; mimeType: string }[] }>((resolve) => {
      this.#toolReplies.set(id, resolve);
      this.#toolListener?.({ id, tool, args });
    });
  }

  /** The agent crashes, printing `stderr`. */
  crashAgent(agentId: number, stderr: string) {
    this.#dropAgent(agentId, "The agent stopped");
    this.#agentExits.get(agentId)?.({ code: 1, stderr, stopped: false });
    this.#agentExits.delete(agentId);
  }

  /** Links opened with `openExternal` (UI tests read this). */
  opened: string[] = [];
  async openExternal(url: string) {
    this.opened.push(url);
  }

  /** Live text returned by `websiteText` for open Web Viewer tabs (UI tests can seed). */
  webTexts = new Map<string, { url: string; title: string; text: string }>();
  async websiteText(path: string) {
    return this.webTexts.get(path) ?? { url: "", title: "", text: "" };
  }
  async richPaste(html: string) {
    const { richPasteWasm } = await import("../editor/pasteWasm");
    return richPasteWasm(html);
  }
  async pasteAsterFigures(): Promise<Record<string, string>> {
    return {};
  }
  async textbookPreview(): Promise<TextbookPreview> {
    return fail({ kind: "internal", message: "Textbook cleanup runs in the app" });
  }
  async websiteClipUrl(folder: string, url: string): Promise<string> {
    const host = url.trim().replace(/^[a-z]+:\/\//i, "").split(/[/?#]/)[0] || "Untitled";
    return this.websiteClipSave(folder, host, `# ${host}\n\n[${url}](${url})\n`);
  }
  async websiteClipSave(folder: string, title: string, markdown: string): Promise<string> {
    const targetFolder = folder || "Clippings";
    const base = (title || "Untitled").replace(/[/\\?%*:|"<>]/g, "-").replace(/\s+/g, " ").trim().slice(0, 120) || "Untitled";
    let target = `${targetFolder}/${base}.md`;
    for (let n = 1; n <= 100; n++) {
      try {
        return await this.createNote(target, markdown);
      } catch (e) {
        if (!isBackendError(e, "alreadyExists")) throw e;
        target = `${targetFolder}/${base} ${n}.md`;
      }
    }
    return this.createNote(`${targetFolder}/${base} ${Date.now()}.md`, markdown);
  }

  async parseJupyter(json: string): Promise<JupyterNotebook> {
    const { parseJupyter } = await import("../notebook/jupyter");
    return parseJupyter(json);
  }
  async importJupyter(path: string, json: string) {
    const { parseJupyter, toOrchidNotebook } = await import("../notebook/jupyter");
    const book = toOrchidNotebook(parseJupyter(json));
    await this.createNote(path, book.text);
    this.#outputVersions.delete(path);
    if (book.outputs.length) this.outputs.set(path, JSON.stringify({ version: 1, cells: book.outputs }));
    else this.outputs.delete(path);
    return null;
  }
  async exportJupyter(path: string, text: string, language: string, outputs: readonly ExportedOutputs[]) {
    const { fromOrchidNotebook } = await import("../notebook/jupyter");
    await this.createNote(path, fromOrchidNotebook(text, language, outputs));
  }
  async plutoToOrchid(text: string): Promise<string> {
    const { fromPluto, isPluto } = await import("../notebook/pluto");
    if (!isPluto(text)) fail({ kind: "invalidPath", message: "Not a Pluto.jl notebook" });
    return fromPluto(text);
  }
  async orchidToPluto(text: string): Promise<string> {
    const { toPluto } = await import("../notebook/pluto");
    return toPluto(text);
  }

  /** Parsed CSVs by path, with their sort orders, reused while the text is
   *  the same one: a long table is fetched a window at a time. */
  #csvCache = new Map<
    string,
    { text: string; hash: string; table: ReturnType<typeof parseCsv>; headers: string[]; body: string[][]; columns: number; orders: Map<string, number[]> }
  >();

  async #mockCsv(path: string) {
    await this.wait();
    const text = this.get(path);
    const hit = this.#csvCache.get(path);
    if (hit && hit.text === text) return hit;
    const table = parseCsv(text, delimiterFor(path, text));
    const all = table.rows.map((r) => r.cells.map((c) => c.value));
    const headers = all[0] ?? [];
    const body = all.slice(1);
    const columns = Math.max(1, all.reduce((n, r) => Math.max(n, r.length), 0));
    const entry = { text, hash: hashText(text), table, headers, body, columns, orders: new Map<string, number[]>() };
    this.#csvCache.set(path, entry);
    return entry;
  }

  /** Row indexes in `sortCol`'s order (file order when null), sorted once
   *  per version of the file. */
  #sorted(csv: { body: string[][]; orders: Map<string, number[]> }, sortCol: number | null, descending: boolean) {
    const key = `${sortCol}:${descending}`;
    let order = csv.orders.get(key);
    if (!order) {
      order = sortCol === null ? csv.body.map((_, i) => i) : sortedOrder(csv.body, sortCol, descending);
      csv.orders.set(key, order);
    }
    return order;
  }

  async tableOpen(path: string): Promise<TableMeta> {
    const { headers, body, columns } = await this.#mockCsv(path);
    const sample = body.slice(0, 400);
    const numeric = Array.from({ length: columns }, (_, c) => isNumeric(sample.map((r) => r[c] ?? "")));
    const widths = Array.from({ length: columns }, (_, c) => {
      let longest = (headers[c] ?? "").length + 3;
      for (const r of sample) {
        const val = r[c] ?? "";
        const nl = val.indexOf("\n");
        longest = Math.max(longest, nl < 0 ? val.length : nl);
      }
      return Math.min(Math.max(longest, 5), 36);
    });
    const initial: TableRow[] = body.slice(0, 200).map((cells, i) => ({ index: i + 1, cells }));
    return { headers, columns, totalRows: body.length, numeric, widths, editable: true, initial };
  }

  async tableWindow(path: string, offset: number, limit: number, sortCol: number | null, descending: boolean): Promise<TableWindow> {
    const csv = await this.#mockCsv(path);
    const { body } = csv;
    const order = this.#sorted(csv, sortCol, descending);
    const rows: TableRow[] = order.slice(offset, offset + limit).map((i) => ({ index: i + 1, cells: body[i] ?? [] }));
    return { offset, rows };
  }

  async tableCopyRange(path: string, rowStart: number, rowEnd: number, colStart: number, colEnd: number, sortCol: number | null, descending: boolean): Promise<string> {
    const csv = await this.#mockCsv(path);
    const { headers, body } = csv;
    const order = this.#sorted(csv, sortCol, descending);
    const lines: string[] = [];
    const fmt = (cells: string[]) => {
      const out: string[] = [];
      for (let c = colStart; c <= colEnd; c++) out.push(cells[c] ?? "");
      return out.join("\t");
    };
    if (rowStart <= -1 && rowEnd >= -1) lines.push(fmt(headers));
    for (let r = Math.max(0, rowStart); r <= rowEnd && r < order.length; r++) {
      lines.push(fmt(body[order[r]] ?? []));
    }
    return lines.join("\n");
  }

  async tableEditCsv(path: string, edit: CsvEdit): Promise<TableMeta> {
    const { text, hash, table } = await this.#mockCsv(path);
    let next = text;
    if (edit.kind === "setCell") next = setCell(text, table, edit.row, edit.col, edit.value);
    else if (edit.kind === "clearRange") {
      const delim = delimiterFor(path, next);
      for (const r of edit.rows) {
        for (let c = edit.colStart; c <= edit.colEnd; c++) {
          next = setCell(next, parseCsv(next, delim), r, c, "");
        }
      }
    }
    else if (edit.kind === "insertRow") next = insertRow(text, table, edit.row);
    else if (edit.kind === "deleteRow") next = deleteRow(text, table, edit.row);
    else if (edit.kind === "insertColumn") next = insertColumn(text, table, edit.col);
    else if (edit.kind === "deleteColumn") next = deleteColumn(text, table, edit.col);
    await this.writeNote(path, next, hash);
    return this.tableOpen(path);
  }

  private quitListeners = new Set<() => void>();
  exited = false;
  quitCancels = 0;
  /** Simulate ⌘Q / closing the window. */
  quitRequested() {
    for (const l of this.quitListeners) l();
  }
  async onQuitRequested(listener: () => void) {
    this.quitListeners.add(listener);
    return () => { this.quitListeners.delete(listener); };
  }
  async exitApp() {
    this.exited = true;
  }
  async cancelQuit() {
    this.quitCancels++;
  }
  plainPastes = 0;
  async pastePlain() {
    this.plainPastes++;
  }
  /** Files opened in another window. */
  windows: string[] = [];
  /** Where each window is, if it was put somewhere; null once discarded. */
  windowsAt: (ScreenPoint | undefined | null)[] = [];
  /** The window last brought forward. */
  focusedWindow: string | null = null;
  async openWindow(path: string, place?: WindowPlace) {
    this.windows.push(path);
    this.windowsAt.push(place?.at);
    return `window-${this.windows.length}`;
  }
  async moveWindow(label: string, at: ScreenPoint) {
    this.windowsAt[Number(label.slice("window-".length)) - 1] = at;
  }
  async focusWindow(label: string) {
    this.focusedWindow = label;
  }
  async discardWindow(label: string) {
    this.windowsAt[Number(label.slice("window-".length)) - 1] = null;
  }
  async onCloseRequested() {
    return () => {};
  }
  closed = false;
  async closeWindow() {
    this.closed = true;
  }
  async closeOtherWindows() {
    return true;
  }

  // ---- internals -----------------------------------------------------------
  /** Like the core: nothing can be written while the vault folder is gone. */
  private rootThere() {
    if (!this.available) fail({ kind: "notFound", message: "vault folder" });
  }
  private vault() {
    if (!this.info) fail({ kind: "noVault" });
  }
  private check(path: string) {
    if (!path || path.startsWith("/") || path.split("/").some((c) => c === ".." || c === "") || isIgnored(path)) {
      fail({ kind: "invalidPath", message: path });
    }
  }
  private get(path: string) {
    this.vault();
    const text = this.files.get(path);
    return text ?? fail({ kind: "notFound", message: path });
  }
  private put(path: string, text: string) {
    this.files.set(path, text);
    for (const f of this.ancestors(path)) this.folders.add(f);
  }
  /** The file or folder at `path` whatever its case, as spelled in the vault. */
  private existing(path: string): string | undefined {
    if (this.files.has(path) || this.folders.has(path)) return path;
    const f = fold(path);
    for (const p of this.folders) if (fold(p) === f) return p;
    for (const p of this.files.keys()) if (fold(p) === f) return p;
    return undefined;
  }
  /** `path` with the parts that exist spelled as on disk (the core's
   *  `disk_path`); with `keepLast` the last part stays as written. */
  private diskPath(path: string, keepLast = true): string {
    const parts = path.split("/");
    let out = "";
    parts.forEach((part, i) => {
      const want = out ? `${out}/${part}` : part;
      const keep = keepLast && i === parts.length - 1;
      out = (keep ? undefined : this.existing(want)) ?? want;
    });
    return out;
  }
  private ancestors(path: string) {
    const parts = path.split("/").slice(0, -1);
    return parts.map((_, i) => parts.slice(0, i + 1).join("/"));
  }
  /** The file at vault path `path`, any case, `.md` optional (the core's
   *  `LinkResolver::exact`). */
  private exactFile(path: string): string | null {
    const f = fold(path);
    const files = [...this.files.keys()];
    return files.find((p) => fold(p) === f) ?? files.find((p) => fold(p) === `${f}.md`) ?? null;
  }
  /** As the core's `LinkResolver::resolve`: beside the note first for a
   *  relative link, then the exact vault path, then by name. */
  private resolve(from: string, target: string, markdown = false): string | null {
    if (!target) return from;
    if (relativeFirst(markdown, target)) {
      const joined = joinPath(parent(from), target);
      const hit = joined === null ? null : this.exactFile(joined);
      if (hit) return hit;
    }
    const exact = this.exactFile(target.replace(/^\/+/, ""));
    if (exact) return exact;
    const t = target.toLowerCase().replace(/\.md$/i, "");
    const candidates = [...this.files.keys()].filter((p) => {
      const stem = p.toLowerCase().replace(/\.md$/i, "");
      return stem === t || stem.endsWith("/" + t);
    });
    candidates.sort((a, b) => Number(parent(b) === parent(from)) - Number(parent(a) === parent(from)) || a.length - b.length);
    return candidates[0] ?? null;
  }
  private wait() {
    return this.latency ? new Promise((r) => setTimeout(r, this.latency)) : Promise.resolve();
  }
}

// ---- quick switcher matching (the core uses nucleo; see fuzzy.rs) ----------
// Scores follow nucleo's scheme closely enough to order results the same way
// in practice: points per matched character, bonuses at word starts and for
// runs, penalties for gaps.
const SCORE_MATCH = 16;
const GAP_START = 3;
const GAP_EXTENSION = 1;
const BONUS_CONSECUTIVE = GAP_START + GAP_EXTENSION;

/** Bonus for matching at `i`, from the character before it. */
function boundaryBonus(text: string, i: number): number {
  if (i === 0) return 10; // like after whitespace
  const prev = text[i - 1];
  const ch = text[i];
  if (/\s/.test(prev)) return 10;
  if (prev === "/") return 9;
  if (/[^\p{L}\p{N}]/u.test(prev)) return /[\p{L}\p{N}]/u.test(ch) ? 8 : 0;
  if (/\p{Ll}/u.test(prev) && /\p{Lu}/u.test(ch)) return 7;
  if (/\p{L}/u.test(prev) && /\p{N}/u.test(ch)) return 7;
  return 0;
}

/** Best score of `atom` as a substring of `text` (case already applied)
 *  and where it matched, or null. */
function atomScore(atom: string, text: string, original: string): { score: number; at: number[] } | null {
  let best: { score: number; at: number[] } | null = null;
  // Like the core, the atom's letters must be together (a substring).
  for (let start = text.indexOf(atom); start >= 0; start = text.indexOf(atom, start + 1)) {
    let score = 0;
    let runBonus = 0;
    const positions: number[] = [];
    for (let k = 0; k < atom.length; k++) {
      const at = start + k;
      positions.push(at);
      let bonus = boundaryBonus(original, at);
      if (k > 0) {
        runBonus = Math.max(runBonus, bonus, BONUS_CONSECUTIVE);
        bonus = runBonus;
      } else {
        runBonus = bonus;
      }
      score += SCORE_MATCH + (k === 0 ? bonus * 2 : bonus);
    }
    if (best === null || score > best.score) best = { score, at: positions };
  }
  return best;
}

/** Like the core's `EXACT_BONUS`: an entry whose name (or whole path) is
 *  exactly the query, ignoring case and accents, comes first. */
const EXACT_BONUS = 1 << 20;

/** Like the core's `NAME_BONUS`: a match in the name ranks above every file
 *  found only by its folders. */
const NAME_BONUS = 1 << 19;

/** Accents dropped (nucleo's normalisation): `Café` -> `Cafe`. */
const unaccent = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "");
const plain = (s: string) => unaccent(s).toLowerCase();

/** Every space-separated word of `query` must match; smart case (a word with
 *  a capital letter matches case-sensitively) and smart normalisation (a word
 *  without accents matches accented letters too). nucleo's pattern syntax
 *  (`^`, `$`, `'`, `!`) isn't supported: nothing in the UI types it. */
function patternScore(query: string, haystack: string): { score: number; at: number[] } | null {
  let total = 0;
  const at: number[] = [];
  for (const atom of query.trim().split(/\s+/)) {
    const exact = atom !== atom.toLowerCase();
    const hay = unaccent(atom) === atom ? unaccent(haystack) : haystack;
    const score = atomScore(exact ? atom : atom.toLowerCase(), exact ? hay : hay.toLowerCase(), hay);
    if (score === null) return null;
    total += score.score;
    // (Positions in the unaccented text only fit when it is as long.)
    if (hay.length === haystack.length) at.push(...score.at);
  }
  return { score: total, at };
}

/** Frontmatter `aliases` / `alias`: a `[a, b]` list, `- a` lines or one value. */
function mockAliases(text: string): string[] {
  const fm = /^---\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)\s*(?:\n|$)/.exec(text);
  if (!fm) return [];
  const lines = fm[1].split(/\r?\n/);
  const at = lines.findIndex((l) => /^alias(es)?:/.test(l));
  if (at < 0) return [];
  const unquote = (v: string) => v.trim().replace(/^(["'])(.*)\1$/, "$2").trim();
  const value = lines[at].slice(lines[at].indexOf(":") + 1).trim();
  if (value.startsWith("[")) return value.replace(/^\[|\]$/g, "").split(",").map(unquote).filter(Boolean);
  if (value) return [unquote(value)];
  const out: string[] = [];
  for (const l of lines.slice(at + 1)) {
    const item = /^\s*-\s+(.*)$/.exec(l);
    if (!item) break;
    out.push(unquote(item[1]));
  }
  return out.filter(Boolean);
}

/** A PDF of A4 pages, each `pages` entry's lines in Helvetica (ASCII). */
/** A line of a file the mock typesets: on which page, and its row there. */
type TypesetRow = { line: number; page: number; at: number; length: number };
/** Where `textPdf` sets its first row's baseline (from the top), and how far apart rows are. */
const ROW_TOP = 842 - 780;
const ROW_STEP = 22;

/** The rows `textPdf` makes of `text`'s pages: a page's own lines less those blank at its top. */
function typesetRows(text: string): TypesetRow[] {
  const rows: TypesetRow[] = [];
  let page = 1;
  let at = 0;
  text.split("\n").forEach((l, i) => {
    if (l.includes("#pagebreak()")) {
      page++;
      at = 0;
    } else if (at > 0 || l.trim()) rows.push({ line: i + 1, page, at: at++, length: l.trim().length });
  });
  return rows;
}

function textPdf(pages: string[]): string {
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "", "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
  const kids: string[] = [];
  for (const page of pages) {
    const shown = page.split("\n").map((l, i) => `BT /F1 14 Tf 60 ${780 - i * 22} Td (${l.replace(/[\\()]/g, "\\$&").replace(/[^\x20-\x7e]/g, "?")}) Tj ET`);
    const stream = shown.join("\n");
    objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${objects.length} 0 R >>`);
    kids.push(`${objects.length} 0 R`);
  }
  objects[1] = `<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${kids.length} >>`;
  let out = "%PDF-1.4\n";
  const offsets = objects.map((body, i) => {
    const at = out.length;
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  return out + `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
}
