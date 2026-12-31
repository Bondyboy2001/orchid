// Language servers for source files' completion (sourceCompletion.ts loads
// this once a source file opens). One server per language and project
// folder (a Rust file in no crate, one of its own), shared by every file
// open in it; it starts with the first and stops once none has been open for
// a while. What it asks of the editor (configuration, progress,
// registrations) is answered here; its messages and logs aren't shown, and
// its diagnostics only where they can be asked for (ty's).
//
// Accepting a name inserts it with the caret where the server puts it (a
// function's brackets, inside them if it takes arguments), and what goes
// with it elsewhere: an import, an `#include`.
import type { Completion, CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import { insertBracket, pickedCompletion } from "@codemirror/autocomplete";
import { LSPClient, type LSPClientExtension, LSPPlugin, type Transport, Workspace, type WorkspaceFile } from "@codemirror/lsp-client";
import type { ChangeDesc, EditorState, Extension, Text } from "@codemirror/state";
import { RangeSetBuilder, StateEffect, StateField } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, hoverTooltip, type Tooltip, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import type * as lsp from "vscode-languageserver-protocol";
import type { Backend, LspServer } from "../ipc/backend";
import { canonicalLanguage, isPython } from "../notebook/notebook";
import { minimalChange } from "../textChange";
import { plainInsert, WORD_BEFORE } from "./completionMatch";
import type { KernelNames } from "./codeCompletion";
import { codeDocs, codeKeywordAt, type Docs } from "./codeDocs";
import { bracketsFit, isCall, kindOfLsp } from "./completionKinds";
import { derives, fitting, type RustPlace, rustPlace } from "./rustPlace";
import { type Signature, splitParams, takesArguments as takesSome, withoutReceiver } from "./signatureLine";
import { errorRulerSource } from "./errorRuler";

/** A request (a completion, its import) unanswered this long is given up on. */
const TIMEOUT_MS = 15_000;
/** Shut down an LSP server after all its files have been closed this long. */
const LSP_IDLE_MS = 5 * 60 * 1000;
/** How long a failed server start is remembered before retrying. */
const FAILED_TTL_MS = 60_000;

/** Each server's settings: functions come with brackets, not placeholders;
 *  names from modules not imported yet are offered (with their import); no
 *  checks run (the diagnostics they push aren't shown); docs come without
 *  a type's size, alignment and Drop. */
const SETTINGS: Record<string, unknown> = {
  rust: {
    checkOnSave: false,
    completion: { callable: { snippets: "add_parentheses" }, autoimport: { enable: true } },
    hover: { memoryLayout: { enable: false }, dropGlue: { enable: false } },
  },
  go: { usePlaceholders: false, completeUnimported: true },
  zig: { enable_argument_placeholders: false },
  deno: { enable: true, lint: false },
};

/** Names alone in the list (a signature goes to labelDetails, unshown);
 *  imports fetched when a name is taken; diagnostics only when asked for,
 *  with their tags (`cellUnreachable`). */
const CAPABILITIES: LSPClientExtension = {
  clientCapabilities: {
    textDocument: {
      completion: {
        completionItem: { labelDetailsSupport: true, resolveSupport: { properties: ["additionalTextEdits"] } },
      },
      diagnostic: { dynamicRegistration: false },
      publishDiagnostics: { tagSupport: { valueSet: [1, 2] } },
    },
  },
};

const quiet = () => true;

/** The servers started, by key. */
const servers = new Map<string, Server>();
/** What keeps a server running with none of its files open, by its key (it
 *  outlives a server that ends): an entry for each editor showing a note
 *  that needs it. */
const holds = new Map<string, Set<object>>();
/** Servers that couldn't start, mapped to retry expiry timestamp. */
const failed = new Map<string, number>();
/** Pending async `completionItem/resolve` trackers per EditorView, composing
 *  intervening document edits so `additionalTextEdits` map cleanly. */
const pendingResolves = new WeakMap<EditorView, Set<{ desc: ChangeDesc }>>();
const trackPendingResolves = EditorView.updateListener.of((u) => {
  if (!u.docChanged) return;
  const set = pendingResolves.get(u.view);
  if (!set?.size) return;
  for (const entry of set) entry.desc = entry.desc.composeDesc(u.changes.desc);
});
let nextId = 1;
/** Whether Orchid has been in the background for minutes. */
let background = false;

/** Orchid has been in the background for minutes (`on`), or is back in front:
 *  Lean's files are closed in their server until then, or until one is asked
 *  about, which ends the process checking each (~570 MB with Mathlib). What
 *  it last said of them still shows. */
export function restLean(on: boolean) {
  background = on;
  for (const server of servers.values()) server.rest(on);
}

const isRunning = (client: LSPClient) => {
  for (const server of servers.values()) if (server.client === client) return server.running;
  return false;
};

const fileUri = (path: string) => "file://" + path.split("/").map(encodeURIComponent).join("/");
const isLean = (uri: string) => /\.lean$/i.test(uri);

interface LeanPlainGoal {
  rendered?: string;
  goals?: string[];
}

/** What of a file Lean is still checking: nothing once it's done. */
interface LeanFileProgress {
  textDocument: { uri: string };
  processing: readonly unknown[];
}

/** Lean's comments, and the lines a file imports others with. */
const LEAN_UNNAMED = /\/-[\s\S]*?(?:-\/|(?![\s\S]))|--.*|^\s*(?:public\s+)?import\s.*/gm;
/** Names tried for one that Lean has a list for: a name being given has none. */
const LEAN_TRIES = 4;

/** Where the longest names in a Lean file end: the longer, the shorter its list. */
export function leanNameEnds(text: string): number[] {
  const code = text.replace(LEAN_UNNAMED, (skipped) => " ".repeat(skipped.length));
  return [...code.matchAll(/[\p{L}_][\p{L}\p{N}_'!?₀-₉ₐ-ₜ.]*[\p{L}\p{N}_'!?₀-₉ₐ-ₜ]/gu)]
    .sort((a, b) => b[0].length - a[0].length)
    .slice(0, LEAN_TRIES)
    .map((m) => m.index + m[0].length);
}

/** Format a Lean `$/lean/plainGoal` reply as plain text without raw Markdown
 *  code fences. */
export function formatPlainGoal(reply: LeanPlainGoal | null | undefined): string | undefined {
  if (!reply) return undefined;
  if (Array.isArray(reply.goals)) {
    return reply.goals.length ? reply.goals.join("\n\n") : "No goals";
  }
  const rendered = reply.rendered?.trim();
  if (!rendered) return undefined;
  return rendered.replace(/^```[\w-]*\n/, "").replace(/\n```$/, "").trim() || undefined;
}

interface LspDiag {
  from: number;
  to: number;
  severity: "error" | "warning" | "info";
  message: string;
}

const setDiagnostics = StateEffect.define<readonly LspDiag[]>();
const DIAG_DEBOUNCE_MS = 350;
const DIAG_ERROR_MARK = Decoration.mark({ class: "cm-lsp-diag-error" });
const DIAG_WARN_MARK = Decoration.mark({ class: "cm-lsp-diag-warning" });
const DIAG_INFO_MARK = Decoration.mark({ class: "cm-lsp-diag-info" });

function diagDecorations(items: readonly LspDiag[], docLen: number): DecorationSet {
  const sorted = items
    .map((d) => ({
      from: Math.max(0, Math.min(d.from, docLen)),
      to: Math.max(0, Math.min(Math.max(d.to, d.from + 1), docLen)),
      severity: d.severity,
    }))
    .filter((d) => d.from < d.to)
    .sort((a, b) => a.from - b.from || a.to - b.to);
  const b = new RangeSetBuilder<Decoration>();
  for (const d of sorted) {
    const mark = d.severity === "error" ? DIAG_ERROR_MARK : d.severity === "warning" ? DIAG_WARN_MARK : DIAG_INFO_MARK;
    b.add(d.from, d.to, mark);
  }
  return b.finish();
}

function toLspDiags(doc: Text, diagnostics: readonly lsp.Diagnostic[], includeInfo: boolean): LspDiag[] {
  const items: LspDiag[] = [];
  const len = doc.length;
  for (const d of diagnostics) {
    const severity = d.severity === 1 ? "error" : d.severity === 2 ? "warning" : includeInfo && d.severity === 3 ? "info" : null;
    if (!severity) continue;
    const rawFrom = offsetIn(doc, d.range.start);
    const rawTo = offsetIn(doc, d.range.end);
    if (rawFrom == null) continue;
    // Clamped to the doc: a point diagnostic at EOF widened by +1 would store
    // a range past its end, and mapping that through the next edit throws.
    const from = Math.max(0, Math.min(rawFrom, len));
    const to = Math.max(0, Math.min(rawTo ?? from, len));
    const rawMsg = typeof d.message === "string" ? d.message : d.message.value;
    const code = d.code !== undefined ? ` [${String(d.code)}]` : "";
    items.push({
      from,
      to: Math.min(Math.max(to, from + 1), len),
      severity,
      message: `${rawMsg}${code}`,
    });
  }
  return items;
}

const lspDiagField = StateField.define<{ items: readonly LspDiag[]; decos: DecorationSet }>({
  create: () => ({ items: [], decos: Decoration.none }),
  update(value, tr) {
    for (const e of tr.effects) {
      if (e.is(setDiagnostics)) {
        return { items: e.value, decos: diagDecorations(e.value, tr.state.doc.length) };
      }
    }
    if (!tr.docChanged || !value.items.length) return value;
    // Ranges are clamped to the doc at pull; clamp to this doc's length too, so
    // mapPos never gets a position outside it — one out-of-range position throws
    // on every edit, wedging the caret (a point diagnostic at EOF, widened +1).
    const len = tr.startState.doc.length;
    const mapped = value.items
      .map((d) => ({
        ...d,
        from: tr.changes.mapPos(Math.max(0, Math.min(d.from, len)), 1),
        to: tr.changes.mapPos(Math.max(0, Math.min(d.to, len)), -1),
      }))
      .filter((d) => d.from < d.to);
    return { items: mapped, decos: value.decos.map(tr.changes) };
  },
  provide: (f) => EditorView.decorations.from(f, (v) => v.decos),
});

/** Current live LSP errors and warnings on `view` (empty if none or no LSP). */
export function editorDiagnostics(view: EditorView): { line: number; severity: "error" | "warning"; message: string }[] {
  const field = view.state.field(lspDiagField, false);
  if (!field?.items.length) return [];
  const doc = view.state.doc;
  return field.items
    .filter((d): d is LspDiag & { severity: "error" | "warning" } => d.severity === "error" || d.severity === "warning")
    .map((d) => ({ line: doc.lineAt(Math.min(d.from, doc.length)).number, severity: d.severity, message: d.message }));
}

/** Pull live diagnostics from `ty` (`textDocument/diagnostic`, ~0.04 ms warm)
 *  debounced after edits and on initial attach. */
const lspDiagnostics = ViewPlugin.fromClass(
  class {
    timer: ReturnType<typeof setTimeout> | null = null;
    seq = 0;
    live = true;
    constructor(readonly view: EditorView) {
      this.schedule(0);
    }
    update(u: ViewUpdate) {
      if (u.docChanged) this.schedule(DIAG_DEBOUNCE_MS);
    }
    schedule(delay: number) {
      if (this.timer !== null) clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        this.timer = null;
        void this.pull();
      }, delay);
    }
    async pull() {
      if (!this.live) return;
      const plugin = LSPPlugin.get(this.view);
      if (!plugin) return;
      if (!isRunning(plugin.client)) {
        // Server still booting (e.g. cold ty start): retry shortly once running.
        this.schedule(100);
        return;
      }
      if (!plugin.client.serverCapabilities?.diagnosticProvider) return;
      const token = ++this.seq;
      const docAt = this.view.state.doc;
      plugin.client.sync();
      let report: lsp.DocumentDiagnosticReport;
      try {
        report = await plugin.client.request<lsp.DocumentDiagnosticParams, lsp.DocumentDiagnosticReport>(
          "textDocument/diagnostic",
          { textDocument: { uri: plugin.uri } },
        );
      } catch {
        return;
      }
      if (!this.live || token !== this.seq || this.view.state.doc !== docAt) return;
      if (report.kind !== "full") return;
      const items = toLspDiags(docAt, report.items, false);
      this.view.dispatch({ effects: setDiagnostics.of(items) });
    }
    destroy() {
      this.live = false;
      if (this.timer !== null) clearTimeout(this.timer);
    }
  },
);

/** What a server says of a name, as Markdown: plain text is kept as laid out. */
function hoverMarkdown(contents: lsp.Hover["contents"]): string {
  const fence = (text: string, lang = "") => (text.trim() ? `\`\`\`\`${lang}\n${text}\n\`\`\`\`` : "");
  return (Array.isArray(contents) ? contents : [contents])
    .map((p) => (typeof p === "string" ? p : "language" in p ? fence(p.value, p.language) : p.kind === "markdown" ? p.value : fence(p.value)))
    .filter((text) => text.trim())
    .join("\n\n");
}

/** The servers that have had docs for something: nothing, from one of them,
 *  means there are none; from another, perhaps that it's still indexing. */
const documenting = new WeakSet<LSPClient>();

async function docsFrom(client: LSPClient, at: lsp.HoverParams, signal?: AbortSignal): ReturnType<Docs> {
  if (signal?.aborted) return undefined;
  await client.initializing;
  if (signal?.aborted || !client.serverCapabilities?.hoverProvider) return signal?.aborted ? undefined : null;
  const onAbort = () => client.cancelRequest(at);
  signal?.addEventListener("abort", onAbort, { once: true });
  let hover: lsp.Hover | null;
  try {
    hover = await client.request<lsp.HoverParams, lsp.Hover | null>("textDocument/hover", at);
  } catch {
    return undefined;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
  if (signal?.aborted) return undefined;
  if (hover) documenting.add(client);
  return (hover && hoverMarkdown(hover.contents)) || (documenting.has(client) ? null : undefined);
}

/** Cached Rust toolchain docs for primitives and keywords (static per toolchain). */
const rustWordCache = new Map<string, { value: Promise<string | null>; at: number }>();
const RUST_WORD_NULL_TTL_MS = 60_000;

function rustWordDocsCached(backend: Backend, word: string): Promise<string | null> {
  const existing = rustWordCache.get(word);
  if (existing && (existing.at === Number.POSITIVE_INFINITY || Date.now() - existing.at < RUST_WORD_NULL_TTL_MS)) {
    return existing.value;
  }
  const value = backend.rustWordDocs(word).then(
    (docs) => {
      if (docs !== null) rustWordCache.set(word, { value: Promise.resolve(docs), at: Number.POSITIVE_INFINITY });
      return docs;
    },
    () => {
      rustWordCache.delete(word);
      return null;
    },
  );
  rustWordCache.set(word, { value, at: Date.now() });
  return value;
}

/** All rust-analyzer says of a built-in type: its name. */
const BARE = /^\s*```rust\n([a-z]\w*)\n```\s*$/;

/** `served`, rust-analyzer's docs of a name, or the toolchain's own where it
 *  has none: of a built-in type (`str`), or of `keyword`, if the name is one. */
async function rustDocs(backend: Backend, served: string | null | undefined, keyword: string | null): ReturnType<Docs> {
  const word = served ? BARE.exec(served)?.[1] : keyword;
  const docs = word && (await rustWordDocsCached(backend, word));
  return docs ? `\`\`\`rust\n${word}\n\`\`\`\n\n${docs}` : served;
}

/** Resolves once `server` starts (or closes), or immediately if `signal` aborts. */
function waitForServer(server: Server, signal?: AbortSignal): Promise<void> {
  if (server.running || signal?.aborted) return Promise.resolve();
  if (!signal) return server.ready;
  return new Promise<void>((resolve) => {
    const done = () => {
      signal.removeEventListener("abort", done);
      resolve();
    };
    signal.addEventListener("abort", done, { once: true });
    void server.ready.then(done);
  });
}

/** The docs of the name at `pos` in a source file, from its language server. */
async function docsAt(backend: Backend, view: EditorView, pos: number, signal?: AbortSignal): ReturnType<Docs> {
  const plugin = LSPPlugin.get(view);
  if (!plugin) return null;
  const isRust = /\.rs$/i.test(plugin.uri);
  const keyword = isRust ? codeKeywordAt(view.state, pos) : null;
  if (!isRunning(plugin.client)) {
    if (isRust && keyword) {
      const fast = await rustDocs(backend, undefined, keyword);
      if (fast) return fast;
    }
    return undefined;
  }
  plugin.client.sync();
  const served = await docsFrom(plugin.client, { textDocument: { uri: plugin.uri }, position: plugin.toPosition(pos) }, signal);
  return isRust ? rustDocs(backend, served, keyword) : served;
}

/** The docs of the name at `offset` of `text` (a note's `language` blocks as
 *  one file), from their language server; `keyword` if the name is one. */
export async function cellDocs(
  backend: Backend,
  note: string,
  language: string,
  text: string,
  offset: number,
  keyword: string | null,
  signal?: AbortSignal,
): ReturnType<Docs> {
  if (signal?.aborted) return undefined;
  const found = await cellServer(backend, note, language);
  if (!found?.server) return null;
  const isRust = canonicalLanguage(language) === "rust";
  if (!found.server.running) {
    if (isRust && keyword) {
      const fast = await rustDocs(backend, undefined, keyword);
      if (fast) return fast;
    }
    await waitForServer(found.server, signal);
    if (signal?.aborted || !found.server.running) return undefined;
  }
  const doc = await cellDocument(backend, note, language, text, offset);
  const served = doc ? await docsFrom(doc.client, { textDocument: { uri: doc.uri }, position: doc.position }, signal) : undefined;
  return isRust ? rustDocs(backend, served, keyword) : served;
}

/** What's wrong where the pointer rests, and a Lean proof's goal there.
 *  A name's docs show with ⌥ held instead (`codeDocs`). */
const lspHover = hoverTooltip(
  async (view, pos): Promise<Tooltip | null> => {
    const plugin = LSPPlugin.get(view);
    if (!plugin) return null;
    const problems = view.state.field(lspDiagField, false)?.items.filter((d) => pos >= d.from && pos <= d.to) ?? [];
    let goal: string | undefined;
    if (isLean(plugin.uri) && isRunning(plugin.client)) {
      await plugin.client.initializing.catch(() => {});
      plugin.client.sync();
      const params = { textDocument: { uri: plugin.uri }, position: plugin.toPosition(pos) };
      const reply = await plugin.client.request<lsp.TextDocumentPositionParams, LeanPlainGoal | null>("$/lean/plainGoal", params).catch(() => null);
      goal = formatPlainGoal(reply);
    }
    if (!problems.length && !goal) return null;
    return {
      pos,
      above: true,
      create() {
        const dom = document.createElement("div");
        dom.className = "cm-lsp-hover";
        for (const { message, severity } of problems) {
          const el = dom.appendChild(document.createElement("div"));
          el.className = `cm-lsp-hover-diag cm-lsp-hover-diag-${severity}`;
          el.textContent = message;
        }
        if (goal) {
          const el = dom.appendChild(document.createElement("pre"));
          el.className = "cm-lsp-hover-code";
          el.textContent = goal;
        }
        return { dom };
      },
    };
  },
  { hoverTime: 450 },
);

/** The editor extension connecting `path`'s editor to its language server
 *  (started if need be); null if its language has none. */
export async function attach(path: string, backend: Backend): Promise<Extension | null> {
  const info = await backend.lspServer(path).catch(() => null);
  const server = info && serverFor(info, backend);
  if (!server) return null;
  const uri = fileUri(info.file);
  server.paths.set(uri, path);
  let ext = server.extensions.get(uri);
  if (!ext) {
    const ruler = errorRulerSource.of((state) => {
      const items = state.field(lspDiagField, false)?.items ?? [];
      return items.filter((d) => d.severity === "error").map((d) => ({ pos: d.from, message: d.message }));
    });
    const diag =
      info.server === "python"
        ? [lspDiagField, lspDiagnostics, ruler]
        : info.server === "lean"
          ? [lspDiagField, ruler]
          : [];
    server.extensions.set(uri, (ext = [server.client.plugin(uri, info.languageId), lspHover, codeDocs((view, pos, signal) => docsAt(backend, view, pos, signal), (url) => void backend.openExternal(url)), trackPendingResolves, ...diag]));
  }
  return ext;
}

interface CellFileEntry {
  version: number;
  text: string;
  timer: ReturnType<typeof setTimeout>;
}

/** Each note's server, by note and language (asked of the backend once). */
const cellServers = new Map<string, Promise<LspServer | null>>();

/** A language server: its client, its process, and what's open in it. */
class Server {
  /** Whether its process runs. */
  running = false;
  /** Resolves once its process starts or closes. */
  readonly ready: Promise<void>;
  #resolveReady!: () => void;
  readonly client: LSPClient;
  /** Each note's code blocks of one language, as the server has them, by uri. */
  readonly cellFiles = new Map<string, CellFileEntry>();
  /** The extension of each source file's editors, by uri. */
  readonly extensions = new Map<string, Extension>();
  /** Latest pushed diagnostics (e.g. Lean's `textDocument/publishDiagnostics`), by uri. */
  readonly publishedDiags = new Map<string, readonly lsp.Diagnostic[]>();
  /** The vault path of each source file's editors, by uri. */
  readonly paths = new Map<string, string>();
  /** Lean files opened again after a rest, not checked yet: whether it says
   *  nothing's wrong so far. It says so first of any file. */
  readonly #rechecking = new Map<string, boolean>();
  #workspace: SharedWorkspace | undefined;
  #idle: ReturnType<typeof setTimeout> | undefined;

  constructor(
    readonly key: string,
    readonly id: number,
    readonly backend: Backend,
    config: ConstructorParameters<typeof LSPClient>[0],
  ) {
    this.ready = new Promise<void>((resolve) => (this.#resolveReady = resolve));
    this.client = new LSPClient({ ...config, workspace: (client) => (this.#workspace = new SharedWorkspace(client, this)) });
  }

  markReady() {
    this.#resolveReady();
  }

  /** Push live server diagnostics (errors, warnings, and Lean `#eval`/`#check` info)
   *  into every open view of `params.uri`. */
  publishDiagnostics(params: lsp.PublishDiagnosticsParams) {
    // Closing a file clears them: kept, as they still show.
    if (this.#workspace?.resting) return;
    if (this.#rechecking.has(params.uri)) {
      this.#rechecking.set(params.uri, !params.diagnostics.length);
      if (!params.diagnostics.length) return;
    }
    if (params.diagnostics.length) this.publishedDiags.set(params.uri, params.diagnostics);
    else this.publishedDiags.delete(params.uri);
    const file = this.#workspace?.files.find((f) => f.uri === params.uri);
    if (!file) return;
    for (const view of file.views) {
      if (!view.state.field(lspDiagField, false)) continue;
      view.dispatch({ effects: setDiagnostics.of(toLspDiags(view.state.doc, params.diagnostics, true)) });
    }
  }

  /** Lean has checked all of the file `uri`. */
  checked(uri: string) {
    if (this.#workspace?.resting) return;
    const clean = this.#rechecking.get(uri);
    this.#rechecking.delete(uri);
    if (clean) this.publishDiagnostics({ uri, diagnostics: [] });
    void this.listAhead(uri);
  }

  /** Close Lean's files in it, or open them again (`restLean`). */
  rest(on: boolean) {
    if (on) this.#workspace?.rest();
    else this.#workspace?.wake();
  }

  /** The Lean file `uri` is open again after a rest: as when its editor
   *  opened, what it imports is read ahead. */
  reopened(uri: string) {
    this.#rechecking.set(uri, false);
    const path = this.paths.get(uri);
    if (path) void this.backend.prepareRun(path).catch(() => {});
  }

  /** Have Lean list the names at one in the file `uri`, now it's checked.
   *  Before its first list it goes through every name imported, for seconds
   *  with Mathlib, and keeps them until the file closes: done now, the first
   *  list asked for comes as fast as the rest. */
  async listAhead(uri: string) {
    const file = this.#workspace?.files.find((f) => f.uri === uri);
    if (!file || file.listed) return;
    file.listed = true;
    const { doc } = file;
    for (const end of leanNameEnds(doc.toString())) {
      // Edited since: again once that's checked.
      if (file.doc !== doc) break;
      const line = doc.lineAt(end);
      const position = { line: line.number - 1, character: end - line.from };
      const found = await completions(this.client, { textDocument: { uri }, position, context: { triggerKind: 1 } });
      if (found?.items.length) return;
    }
    file.listed = false;
  }

  get held() {
    return !!holds.get(this.key)?.size;
  }

  get #inUse() {
    return !!this.#workspace?.files.length || this.cellFiles.size > 0 || this.held;
  }

  /** Something in it is used again. */
  keep() {
    clearTimeout(this.#idle);
  }

  /** Something in it closed: once nothing has been open for a while, it goes. */
  letGo() {
    if (this.#inUse) return;
    this.keep();
    this.#idle = setTimeout(() => {
      if (!this.#inUse) this.close(true);
    }, LSP_IDLE_MS);
  }

  closeCells(uri: string, entry: CellFileEntry) {
    clearTimeout(entry.timer);
    // A server kept for a note on screen keeps its copy of the code too:
    // rust-analyzer's isn't on disk, and opened again it answers the first
    // list with nothing.
    if (this.held) {
      entry.timer = setTimeout(() => this.closeCells(uri, entry), LSP_IDLE_MS);
      return;
    }
    if (this.cellFiles.get(uri) === entry) this.cellFiles.delete(uri);
    if (this.running) this.client.notification<lsp.DidCloseTextDocumentParams>("textDocument/didClose", { textDocument: { uri } });
    this.letGo();
  }

  /** Forget it, ending its process if it still runs (`stop`). */
  close(stop: boolean) {
    this.keep();
    for (const entry of this.cellFiles.values()) clearTimeout(entry.timer);
    this.cellFiles.clear();
    this.running = false;
    this.markReady();
    if (servers.get(this.key) === this) servers.delete(this.key);
    if (stop) void this.backend.lspStop(this.id).catch(() => {});
    this.client.disconnect();
  }
}

/** The server for `note`'s `language` blocks, and what the backend says of it. */
async function cellServer(backend: Backend, note: string, language: string): Promise<{ info: LspServer; server: Server | null } | null> {
  const which = `${note}\n${language}`;
  let found = cellServers.get(which);
  if (!found) cellServers.set(which, (found = backend.lspServer(note, language).catch(() => null)));
  const info = await found;
  return info && { info, server: serverFor(info, backend) };
}

/** Disconnect, stop, and forget all cached LSP clients and per-note server lookups
 *  (called when the vault closes or switches). */
export function resetLanguageServers() {
  for (const held of holds.values()) held.clear();
  holds.clear();
  for (const server of [...servers.values()]) server.close(true);
  failed.clear();
  cellServers.clear();
  rustWordCache.clear();
}

/** A name offered with its import (`(use std::…)`, `import x`): taking it
 *  alone in a block would leave the import out. */
const NEEDS_IMPORT = /^\s*\(?\s*(use|import|from)\b/;
/** A Rust type, trait or the like offered with its import, and its path. */
const RUST_IMPORT = /^\s*\(use ((?:\w+::)+\w+)\)$/;
/** Rust's operators as methods, and the copying ones clippy alone suggests:
 *  offered on nearly every value, hardly ever written. */
const RUST_MINOR = /^(?:PartialEq::(?:eq|ne)|PartialOrd::(?:lt|le|gt|ge|partial_cmp)|ToOwned::clone_into|Clone::clone_from)$/;
/** Methods nearly every value has too, so ranked too well: after its own. */
const RUST_LATE = /^(?:Ord::(?:cmp|max|min|clamp)|TryInto::try_into)$/;
/** Rust blocks are statements: the server reads them as a `main`'s body. */
const RUST_MAIN = "fn main() {\n";

/** Pre-start the language server for `note`'s `language` code blocks so cold
 *  indexing finishes before the user's first completion keystroke. Returns
 *  what to call once the note is no longer shown: rust-analyzer is kept until
 *  then, as it takes seconds to index again. */
export async function warmCellServer(backend: Backend, note: string, language: string): Promise<() => void> {
  const found = await cellServer(backend, note, language);
  if (found?.info.server !== "rust") return () => {};
  const { key } = found.info;
  const hold = {};
  let held = holds.get(key);
  if (!held) holds.set(key, (held = new Set()));
  held.add(hold);
  found.server?.keep();
  void primeRust(backend, note, language, () => held.has(hold)).catch(() => {});
  return () => {
    // (A reset has emptied the set already.)
    if (held.delete(hold) && !held.size) servers.get(key)?.letGo();
  };
}

/** Has rust-analyzer read the standard library before anything is asked of
 *  it. Started, it only waits: it reads it, for seconds, once it has a file
 *  and a question about it, answering nothing till then. */
async function primeRust(backend: Backend, note: string, language: string, wanted: () => boolean) {
  const code = "String::new();\n";
  for (let i = 0; i < 60 && wanted(); i++) {
    const server = (await cellServer(backend, note, language))?.server;
    // A real question has come first, and does the same.
    for (const file of server?.cellFiles.values() ?? []) if (file.text !== `${RUST_MAIN}${code}}\n`) return;
    const doc = await cellDocument(backend, note, language, code, 0);
    if (doc && (await docsFrom(doc.client, { textDocument: { uri: doc.uri }, position: doc.position }))) return;
    await new Promise((done) => setTimeout(done, 500));
  }
}

/** A Rust name with the path before it (`Shape::Circle`), and the one a
 *  label starts with (`Shape::Circle(…)`, `Vec<…>`, `doc = …`). */
const RUST_NAME = /^[\p{L}_][\p{L}\p{N}_]*(?:::[\p{L}_][\p{L}\p{N}_]*)*!?$/u;
const RUST_LABEL = /^[\p{L}_][\p{L}\p{N}_]*(?:::[\p{L}_][\p{L}\p{N}_]*)*!?(?=$|[(<]| [{=])/u;

/** The place (rustPlace.ts) of the word at `offset` of Rust `text`, and
 *  where that word starts. */
function placeAt(text: string, offset: number): { place: RustPlace | null; start: number } {
  const start = offset - WORD_BEFORE.exec(text.slice(Math.max(0, offset - 200), offset))![0].length;
  return { place: rustPlace(text.slice(0, start), text.slice(offset, offset + 200)), start };
}

/** The names `text` (a note's `language` blocks down to the one being
 *  typed in, as one file) has at `offset`, from their language server
 *  (started if need be); null if it has none, or isn't running yet. */
export async function cellNames(backend: Backend, note: string, language: string, text: string, offset: number): Promise<KernelNames | null> {
  const doc = await cellDocument(backend, note, language, text, offset);
  if (!doc) return null;
  const { client, uri, position } = doc;
  const reply = await completions(client, { textDocument: { uri }, position, context: { triggerKind: 1 } });
  if (!reply) return null;
  const python = isPython(language);
  const lean = isLean(uri);
  // Where only some names fit (a `derive`'s brackets), those alone.
  const { place, start } = canonicalLanguage(language) === "rust" ? placeAt(text, offset) : { place: null, start: offset };
  const fit = place && fitting(place, reply.items, text.slice(0, start));
  if (fit && start === offset && !fit.fits.size) return null;
  const waits = new Set<string>();
  const kinds = new Map<string, string>();
  const names: string[] = [];
  const calls = new Map<string, boolean>();
  const seen = new Set<string>();
  const minor = new Set<string>();
  const late: string[] = [];
  const imports = new Map<string, string>();
  for (const item of fit?.list ?? reply.items) {
    if (item.deprecated || item.tags?.includes(1)) continue;
    const detail = item.labelDetails?.detail ?? "";
    if (item.additionalTextEdits?.length || NEEDS_IMPORT.test(detail) || NEEDS_IMPORT.test(item.detail ?? "")) {
      // A type or trait's name says enough to offer it with its import.
      const path = RUST_IMPORT.exec(detail)?.[1];
      const name = path?.slice(path.lastIndexOf("::") + 2);
      if (path && name && name === item.label && /^\p{Lu}/u.test(name) && !imports.has(name)) imports.set(name, path);
      continue;
    }
    // Lua and Swift include parameter lists in the display label.
    // rust-analyzer's filter text runs its search aliases on after the name
    // (`foldinjectfoldl`): then the label has it.
    const plain = (place ? RUST_LABEL : /^[\p{L}_$][\p{L}\p{N}_$]*!?(?=$|\()/u).exec(item.label)?.[0];
    const label = (plain && item.filterText?.startsWith(plain) ? plain : (item.filterText ?? item.label)).trim();
    const name = isCall(item.kind) ? label.split("(", 1)[0]!.trimEnd() : label;
    if (!(place ? RUST_NAME : /^[\p{L}_$][\p{L}\p{N}_$]*!?$/u).test(name) || seen.has(name)) continue;
    const { text: inserted, caret } = insertion(item, reply.list);
    // A keyword's shorthand (`letm` for `let mut`) isn't what it inserts.
    if (item.kind === 14 && !inserted.startsWith(name)) continue;
    seen.add(name);
    if (fit && !fit.fits.has(item)) waits.add(name);
    else if (place) kinds.set(name, kindOfLsp(item.kind) ?? "variable");
    const as = /^\s*\(as (\w+)/.exec(detail)?.[1];
    if (as && RUST_MINOR.test(`${as}::${name}`)) minor.add(name);
    else if (as && RUST_LATE.test(`${as}::${name}`)) late.push(name);
    else names.push(name);
    if (lean) continue;
    if (/\);?$/.test(inserted) && inserted.includes("(")) calls.set(name, caret <= inserted.lastIndexOf(")"));
    else if (inferCall(item, python)) calls.set(name, takesArguments(item) ?? true);
  }
  return { names: [...names, ...late, ...minor], calls, variables: null, minor, imports, ...(fit && { waits, kinds, only: fit.only }) };
}

/** The lines of `text` (a note's `language` blocks as one file) its
 *  language server finds can never run, each range's first and last; null
 *  with no server, one not running yet, or one that can't say. Asked of a
 *  copy of the file of its own, so the one completions read is left as it is. */
export async function cellUnreachable(backend: Backend, note: string, language: string, text: string): Promise<[number, number][] | null> {
  const doc = await cellDocument(backend, note, language, text, 0, ".check");
  if (!doc?.client.serverCapabilities?.diagnosticProvider) return null;
  let report: lsp.DocumentDiagnosticReport;
  try {
    report = await doc.client.request<lsp.DocumentDiagnosticParams, lsp.DocumentDiagnosticReport>("textDocument/diagnostic", { textDocument: { uri: doc.uri } });
  } catch {
    return null;
  }
  if (report.kind !== "full") return null;
  // ty's "Code is always unreachable": a hint tagged unnecessary (1).
  return report.items.filter((d) => d.tags?.includes(1) && /unreachable/i.test(typeof d.message === "string" ? d.message : d.message.value)).map((d) => [d.range.start.line, d.range.end.line]);
}

/** What the function whose `(` ends at `offset` of `text` (a note's
 *  `language` blocks as one file) takes, from their language server. */
export async function cellSignature(backend: Backend, note: string, language: string, text: string, offset: number, name: string): Promise<Signature | null> {
  const doc = await cellDocument(backend, note, language, text, offset);
  return doc && signatureFrom(doc.client, { textDocument: { uri: doc.uri }, position: doc.position }, name);
}

/** Zero-allocation UTF-16 offset → LSP `{ line, character }`. */
function offsetToPosition(text: string, offset: number): lsp.Position {
  let line = 0;
  let lineStart = 0;
  for (let nl = text.indexOf("\n"); nl >= 0 && nl < offset; nl = text.indexOf("\n", lineStart)) {
    line++;
    lineStart = nl + 1;
  }
  return { line, character: offset - lineStart };
}

/** The one edit turning `prev` into `next`. */
function incrementalChange(prev: string, next: string): lsp.TextDocumentContentChangeEvent {
  const { from, to, insert } = minimalChange(prev, next)!;
  return { range: { start: offsetToPosition(prev, from), end: offsetToPosition(prev, to) }, text: insert };
}

function supportsIncrementalSync(client: LSPClient): boolean {
  const sync = client.serverCapabilities?.textDocumentSync;
  return sync === 2 || (typeof sync === "object" && sync !== null && sync.change === 2);
}

/** The note's `language` blocks, `text`, as their server has them (opened
 *  or changed; `copy` names another file of them, `.check`), and `offset`
 *  in it as a position; null with no server or one not running yet. */
async function cellDocument(
  backend: Backend,
  note: string,
  language: string,
  text: string,
  offset: number,
  copy = "",
): Promise<{ client: LSPClient; uri: string; position: lsp.Position } | null> {
  const found = await cellServer(backend, note, language);
  if (!found?.server?.running) return null;
  const { info, server } = found;
  const { client, cellFiles } = server;
  if (info.languageId === "rust") [text, offset] = [RUST_MAIN + text + "}\n", offset + RUST_MAIN.length];
  server.keep();
  const uri = fileUri(copy ? info.file.replace(/(\.\w+)$/, `${copy}$1`) : info.file);
  const file = cellFiles.get(uri);
  if (!file) {
    const entry: CellFileEntry = {
      version: 0,
      text,
      timer: setTimeout(() => server.closeCells(uri, entry), LSP_IDLE_MS),
    };
    cellFiles.set(uri, entry);
    client.notification<lsp.DidOpenTextDocumentParams>("textDocument/didOpen", { textDocument: { uri, languageId: info.languageId, version: 0, text } });
  } else {
    clearTimeout(file.timer);
    file.timer = setTimeout(() => server.closeCells(uri, file), LSP_IDLE_MS);
    if (file.text !== text) {
      const change: lsp.TextDocumentContentChangeEvent = supportsIncrementalSync(client)
        ? incrementalChange(file.text, text)
        : { text };
      file.text = text;
      file.version++;
      client.notification<lsp.DidChangeTextDocumentParams>("textDocument/didChange", { textDocument: { uri, version: file.version }, contentChanges: [change] });
    }
  }
  return { client, uri, position: offsetToPosition(text, offset) };
}

/** What the function a source file's `(` at `open` belongs to takes, from
 *  the file's language server. */
export async function signatureAt(view: EditorView, open: number, name: string): Promise<Signature | null> {
  const plugin = LSPPlugin.get(view);
  if (!plugin || !isRunning(plugin.client) || !plugin.client.serverCapabilities?.signatureHelpProvider) return null;
  plugin.client.sync();
  return signatureFrom(plugin.client, { textDocument: { uri: plugin.uri }, position: plugin.toPosition(open + 1) }, name);
}

/** The server's signature help at a position, as `name(params)`: its
 *  active signature's parameters, without a method's receiver. */
async function signatureFrom(client: LSPClient, at: lsp.TextDocumentPositionParams, name: string): Promise<Signature | null> {
  let help: lsp.SignatureHelp | null;
  try {
    help = await client.request<lsp.SignatureHelpParams, lsp.SignatureHelp | null>("textDocument/signatureHelp", { ...at, context: { triggerKind: 1, isRetrigger: false } });
  } catch {
    return null;
  }
  const sig = help?.signatures[help.activeSignature ?? 0] ?? help?.signatures[0];
  if (!sig) return null;
  const params = sig.parameters?.length
    ? sig.parameters.map((p) => (typeof p.label === "string" ? p.label : sig.label.slice(p.label[0], p.label[1])).trim())
    : splitParams(paramList(sig.label) ?? "");
  // `(...)`: the server doesn't know what it takes.
  if (params.length === 1 && params[0] === "...") return null;
  return { name, params: withoutReceiver(params) };
}

/** The text inside a signature's first brackets (`(key, default=None) -> T`). */
function paramList(signature: string): string | null {
  const open = signature.indexOf("(");
  if (open < 0) return null;
  let depth = 0;
  for (let i = open; i < signature.length; i++) {
    if (signature[i] === "(") depth++;
    else if (signature[i] === ")" && --depth === 0) return signature.slice(open + 1, i);
  }
  return null;
}

/** Whether the function `item` names takes arguments, from the signature
 *  the server gives with it (`items() -> …`, `get(key, …)`); null if none. */
function takesArguments(item: lsp.CompletionItem): boolean | null {
  for (const text of [item.labelDetails?.detail, item.detail, item.labelDetails?.description]) {
    const list = text ? paramList(text) : null;
    if (list === null) continue;
    return takesSome(splitParams(list));
  }
  return null;
}

/** The server's completions for `params`, its items best first (its
 *  order); null if it answers none, or fails. */
async function completions(client: LSPClient, params: lsp.CompletionParams): Promise<{ list: lsp.CompletionList; items: lsp.CompletionItem[] } | null> {
  let found: lsp.CompletionItem[] | lsp.CompletionList | null;
  try {
    found = await client.request<lsp.CompletionParams, lsp.CompletionItem[] | lsp.CompletionList | null>("textDocument/completion", params);
  } catch {
    return null;
  }
  if (!found) return null;
  const list: lsp.CompletionList = Array.isArray(found) ? { isIncomplete: false, items: found } : found;
  const items = list.items.slice().sort((a, b) => {
    const x = a.sortText ?? a.label, y = b.sortText ?? b.label;
    return x < y ? -1 : x > y ? 1 : 0;
  });
  return { list, items };
}

/** A server can offer a function as a value. Only infer a call for label-only items. */
function inferCall(item: lsp.CompletionItem, python: boolean): boolean {
  return item.textEdit == null && item.textEditText == null && item.insertText == null && (isCall(item.kind) || (python && item.kind === 7));
}

/** What taking `item` (ending at `to`) inserts: a function or method with
 *  its brackets, if the server sends none (ty's `items`), the caret inside
 *  if it takes arguments, else after them; none if a `(` follows already,
 *  or for languages that apply functions by juxtaposition (Lean). */
function withBrackets(item: lsp.CompletionItem, list: lsp.CompletionList, state: EditorState, to: number, language: string): { text: string; caret: number } {
  const plain = insertion(item, list);
  if (/\(\);?$/.test(plain.text) && !bracketsFit(state, to, language)) {
    const text = plain.text.slice(0, plain.text.lastIndexOf("("));
    return { text, caret: Math.min(plain.caret, text.length) };
  }
  if (plain.text.includes("(") || !inferCall(item, language === "python") || !bracketsFit(state, to, language)) return plain;
  const text = `${plain.text}()`;
  return { text, caret: takesArguments(item) === false ? text.length : text.length - 1 };
}

/** What taking `item` inserts, without a snippet's tab stops, and where the caret goes in it. */
function insertion(item: lsp.CompletionItem, list: lsp.CompletionList): { text: string; caret: number } {
  const raw = item.textEdit?.newText ?? item.textEditText ?? item.insertText ?? item.label;
  return (item.insertTextFormat ?? list.itemDefaults?.insertTextFormat) === 2 ? fromSnippet(raw) : { text: raw, caret: raw.length };
}

/** Whether `view`'s file has a language server running. */
export function attached(view: EditorView): boolean {
  const plugin = LSPPlugin.get(view);
  return !!plugin && isRunning(plugin.client);
}

/** The server `info` names, started if need be; null if it can't start. */
function serverFor(info: LspServer, backend: Backend): Server | null {
  const until = failed.get(info.key);
  if (until !== undefined) {
    if (Date.now() < until) return null;
    failed.delete(info.key);
  }
  return servers.get(info.key) ?? start(info, backend);
}

function start(info: LspServer, backend: Backend): Server {
  const { key } = info;
  const id = nextId++;
  const rootUri = fileUri(info.root);
  const handlers = new Set<(message: string) => void>();
  // Coalesce bursts of outgoing LSP messages (`didOpen` + `completion`,
  // `didChange` + `cancelRequest`) into one IPC call per microtask while
  // preserving strict FIFO order.
  let sending: Promise<unknown> = Promise.resolve();
  const outbox: string[] = [];
  let flushing = false;
  const flush = () => {
    flushing = false;
    if (!outbox.length) return;
    const batch = outbox.splice(0);
    sending = sending
      .then(() => {
        if (batch.length === 1 || !backend.lspSendBatch) {
          return batch.reduce<Promise<unknown>>((p, m) => p.then(() => backend.lspSend(id, m)), Promise.resolve());
        }
        return backend.lspSendBatch(id, batch);
      })
      .catch(() => {});
  };
  const transport: Transport = {
    send: (message) => {
      outbox.push(message);
      if (!flushing) {
        flushing = true;
        queueMicrotask(flush);
      }
    },
    subscribe: (h) => handlers.add(h),
    unsubscribe: (h) => handlers.delete(h),
  };
  const server = new Server(key, id, backend, {
    rootUri,
    initializationOptions: info.settings ? { ...(SETTINGS[info.server] as object | undefined), ...(JSON.parse(info.settings) as object) } : SETTINGS[info.server],
    // LanguageServer.jl may spend over a minute compiling before it answers initialize.
    timeout: info.server === "julia" ? 120_000 : TIMEOUT_MS,
    notificationHandlers: {
      "window/showMessage": quiet,
      "window/logMessage": quiet,
      "textDocument/publishDiagnostics": (_client, params: lsp.PublishDiagnosticsParams) => {
        if (info.server === "lean") server.publishDiagnostics(params);
        return true;
      },
      "$/lean/fileProgress": (_client, params: LeanFileProgress) => {
        if (!params.processing.length) server.checked(params.textDocument.uri);
        return true;
      },
    },
    extensions: [CAPABILITIES],
  });
  servers.set(key, server);
  let started = false;
  void backend
    .lspStart(id, info.server, info.root, (message) => {
      // The server has started (installing it may have taken a while).
      if (!message) {
        started = server.running = true;
        server.client.connect(transport);
        server.markReady();
        return;
      }
      let value: { id?: number | string; method?: string; params?: unknown };
      try {
        value = JSON.parse(message) as { id?: number | string; method?: string; params?: unknown };
      } catch {
        return;
      }
      if (value.method !== undefined && value.id !== undefined) transport.send(JSON.stringify(answer(value as lsp.RequestMessage, rootUri, info.root)));
      else for (const h of handlers) h(message);
    })
    .then(
      () => {
        if (!started) failed.set(key, Date.now() + FAILED_TTL_MS);
        server.close(false);
      },
      (e: unknown) => {
        console.warn(`language server ${info.server}:`, e);
        failed.set(key, Date.now() + FAILED_TTL_MS);
        server.close(false);
      },
    );
  return server;
}

/** The answer to the server's request of the editor. */
function answer(request: lsp.RequestMessage, rootUri: string, root: string): lsp.ResponseMessage {
  const reply = (result: unknown): lsp.ResponseMessage => ({ jsonrpc: "2.0", id: request.id, result: result as lsp.LSPAny });
  switch (request.method) {
    case "workspace/configuration":
      return reply(((request.params as lsp.ConfigurationParams | undefined)?.items ?? []).map(() => null));
    case "workspace/workspaceFolders":
      return reply([{ uri: rootUri, name: root.split("/").pop() ?? root }]);
    case "workspace/applyEdit":
      return reply({ applied: false });
    case "window/showDocument":
      return reply({ success: false });
    case "client/registerCapability":
    case "client/unregisterCapability":
    case "window/workDoneProgress/create":
    case "window/showMessageRequest":
    case "workspace/semanticTokens/refresh":
    case "workspace/inlayHint/refresh":
    case "workspace/codeLens/refresh":
    case "workspace/diagnostic/refresh":
      return reply(null);
    default:
      return { jsonrpc: "2.0", id: request.id, error: { code: -32601, message: `${request.method} isn't supported` } };
  }
}

class SharedFile implements WorkspaceFile {
  views: EditorView[];
  /** Whether Lean has listed names in it, or is about to (`listAhead`). */
  listed = false;
  constructor(
    readonly uri: string,
    readonly languageId: string,
    public version: number,
    public doc: Text,
    view: EditorView,
  ) {
    this.views = [view];
  }
  getView() {
    return this.views[0] ?? null;
  }
}

/** Files open in editors; a file in two (split panes, kept in step by the
 *  editor) is opened once. */
class SharedWorkspace extends Workspace {
  files: SharedFile[] = [];
  /** Whether its files are closed in the server, though editors show them. */
  resting = false;
  #restAgain: ReturnType<typeof setTimeout> | undefined;
  #versions = new Map<string, number>();

  constructor(client: LSPClient, readonly server: Server) {
    super(client);
  }

  #nextVersion(uri: string) {
    const v = (this.#versions.get(uri) ?? -1) + 1;
    this.#versions.set(uri, v);
    return v;
  }

  rest() {
    clearTimeout(this.#restAgain);
    if (this.resting || !this.server.running || !this.files.length || !this.files.every((f) => isLean(f.uri))) return;
    this.resting = true;
    for (const file of this.files) this.client.didClose(file.uri);
  }

  /** Open its files again, as their editors have them now. Woken in the
   *  background by a question, it rests again once none has come for a while. */
  wake() {
    clearTimeout(this.#restAgain);
    if (background) this.#restAgain = setTimeout(() => this.rest(), LSP_IDLE_MS);
    if (!this.resting) return;
    this.resting = false;
    for (const file of this.files) {
      const plugins = file.views.map((v) => LSPPlugin.get(v)).filter((p) => !!p);
      file.doc = file.getView()?.state.doc ?? file.doc;
      file.version = this.#nextVersion(file.uri);
      file.listed = false;
      for (const p of plugins) p.clear();
      this.client.didOpen(file);
      this.server.reopened(file.uri);
    }
  }

  syncFiles() {
    // Something is about to be asked of them.
    if (this.resting || background) this.wake();
    const out = [];
    for (const file of this.files) {
      const plugins = file.views.map((v) => LSPPlugin.get(v)).filter((p) => !!p);
      const first = plugins[0];
      if (!first || first.unsyncedChanges.empty) continue;
      out.push({ changes: first.unsyncedChanges, file, prevDoc: file.doc });
      file.doc = first.view.state.doc;
      file.version = this.#nextVersion(file.uri);
      for (const p of plugins) p.clear();
    }
    return out;
  }

  openFile(uri: string, languageId: string, view: EditorView) {
    this.server.keep();
    if (this.resting || background) this.wake();
    const cached = this.server.publishedDiags.get(uri);
    const open = this.files.find((f) => f.uri === uri);
    if (open) {
      open.views.push(view);
      if (cached) {
        queueMicrotask(() => {
          if (view.dom.isConnected && view.state.field(lspDiagField, false)) {
            view.dispatch({ effects: setDiagnostics.of(toLspDiags(view.state.doc, cached, true)) });
          }
        });
      }
      return;
    }
    const file = new SharedFile(uri, languageId, this.#nextVersion(uri), view.state.doc, view);
    this.files.push(file);
    this.client.didOpen(file);
    if (cached) {
      queueMicrotask(() => {
        if (view.dom.isConnected && view.state.field(lspDiagField, false)) {
          view.dispatch({ effects: setDiagnostics.of(toLspDiags(view.state.doc, cached, true)) });
        }
      });
    }
  }

  closeFile(uri: string, view: EditorView) {
    const file = this.files.find((f) => f.uri === uri);
    if (!file) return;
    file.views = file.views.filter((v) => v !== view);
    if (file.views.length) return;
    this.files = this.files.filter((f) => f !== file);
    if (!this.resting) this.client.didClose(uri);
    else if (!this.files.length) this.resting = false;
    this.server.letGo();
  }
}

const IDENTIFIER = /[\p{L}\p{N}_$]/u;
const LEAN_IDENTIFIER = /[\p{L}\p{N}_$'!?₀-₉ₐ-ₜ]/u;

/** The server's names at the caret, best first (its order), each once. */
export async function complete(cx: CompletionContext, unprompted = false): Promise<CompletionResult | null> {
  const plugin = cx.view && LSPPlugin.get(cx.view);
  const provider = plugin?.client.serverCapabilities?.completionProvider;
  if (!plugin || !provider) return null;
  const { client } = plugin;
  const lean = isLean(plugin.uri);
  const before = cx.state.sliceDoc(cx.pos - 1, cx.pos);
  const trigger = !!before && !!provider.triggerCharacters?.includes(before);
  const rust = /\.rs$/i.test(plugin.uri);
  const { place, start } = rust ? placeAt(cx.state.doc.toString(), cx.pos) : { place: null, start: cx.pos };
  if (!cx.explicit && !trigger && !place && !unprompted && !(lean ? LEAN_IDENTIFIER : IDENTIFIER).test(before)) return null;
  client.sync();
  const params: lsp.CompletionParams = {
    textDocument: { uri: plugin.uri },
    position: plugin.toPosition(cx.pos),
    context: trigger && !cx.explicit ? { triggerKind: 2, triggerCharacter: before } : { triggerKind: 1 },
  };
  cx.addEventListener("abort", () => client.cancelRequest(params));
  const found = await completions(client, params);
  if (cx.aborted) return null;
  if (place?.kind === "derive") return deriveList(place, found?.items ?? [], start);
  if (!found) return null;
  const { list } = found;
  const fit = place && fitting(place, found.items, cx.state.sliceDoc(0, start));
  // Before a letter is typed, what fits alone; after, all there is.
  const items = fit ? (start === cx.pos ? [...fit.fits] : fit.list) : found.items;
  if (!items.length) return null;
  const from = startOf(cx, plugin, list);
  const base = cx.state.doc;
  const resolves = !!provider.resolveProvider;
  const seen = new Set<string>();
  const options: Completion[] = [];
  const language = isLean(plugin.uri) ? "lean" : /\.pyi?$/i.test(plugin.uri) ? "python" : rust ? "rust" : "other";
  for (const found of items) {
    const item = place?.kind === "attribute" ? withoutPlaceholders(found) : found;
    const shown = item.label.replace(/^[\s•]+/, "");
    if (!shown || seen.has(shown)) continue;
    seen.add(shown);
    const label = (item.filterText ?? shown).trim();
    const option: Completion = {
      label,
      displayLabel: label === shown ? undefined : shown,
      type: kindOfLsp(item.kind),
      apply: (view, completion, at, to) => take(view, completion, at, to, item, list, base, resolves ? client : null, language),
    };
    plainInsert.set(option, (state, pos) =>
      !item.additionalTextEdits?.length
      && !(resolves && item.data !== undefined)
      && withBrackets(item, list, state, pos, language).text === label,
    );
    options.push(option);
  }
  return {
    from,
    options,
    validFor: list.isIncomplete || (fit && items.length < fit.list.length) ? undefined : lean ? /^[\p{L}\p{N}_$'!?₀-₉ₐ-ₜ]*$/u : /^[\p{L}\p{N}_$]*$/u,
  };
}

/** `item` without its placeholders' text: `derive(${0:Debug})` leaves the
 *  brackets empty, for the list to open in them. */
function withoutPlaceholders(item: lsp.CompletionItem): lsp.CompletionItem {
  const bare = (text: string) => text.replace(/\$\{(\d+):[^{}]*\}/g, "$$$1");
  return {
    ...item,
    ...(item.textEdit && { textEdit: { ...item.textEdit, newText: bare(item.textEdit.newText) } }),
    ...(item.insertText !== undefined && { insertText: bare(item.insertText) }),
  };
}

/** What a `derive`'s brackets still take, from `from`. */
function deriveList(place: RustPlace, items: readonly lsp.CompletionItem[], from: number): CompletionResult {
  const others = items.filter((item) => item.kind === 3 && RUST_NAME.test(item.label)).map((item) => item.label);
  const options = Array.from(derives(place.given, others), ([label, apply]): Completion => ({ label, type: "class", apply }));
  return { from, options, validFor: /^\w*$/ };
}

/** Where the names start: where the server's edit does, else the word's start. */
function startOf(cx: CompletionContext, plugin: LSPPlugin, list: lsp.CompletionList): number {
  const defaults = list.itemDefaults?.editRange;
  const edit = list.items[0]?.textEdit;
  const range = defaults ? ("insert" in defaults ? defaults.insert : defaults) : edit ? ("range" in edit ? edit.range : edit.insert) : null;
  const at = range ? plugin.fromPosition(range.start) : null;
  if (at != null && at <= cx.pos && cx.pos - at <= 200) return at;
  const line = cx.state.doc.lineAt(cx.pos);
  return cx.pos - (WORD_BEFORE.exec(cx.state.sliceDoc(line.from, cx.pos))?.[0].length ?? 0);
}

/** Insert `item` over from…to immediately, then apply any `additionalTextEdits`
 *  (e.g. auto-imports) asynchronously once `completionItem/resolve` finishes,
 *  mapping edit offsets through any intervening transactions. */
function take(view: EditorView, completion: Completion, from: number, to: number, item: lsp.CompletionItem, list: lsp.CompletionList, base: Text, client: LSPClient | null, language: string) {
  const { text, caret } = withBrackets(item, list, view.state, to, language);
  // Edits before the word are where they were: typing since was after it.
  const extra = (item.additionalTextEdits ?? []).flatMap((e) => {
    const a = offsetIn(base, e.range.start);
    const b = offsetIn(base, e.range.end);
    return a != null && b != null && b < from ? [{ from: a, to: b, insert: e.newText }] : [];
  });
  const splitBrackets = text.endsWith("()") && caret === text.length - 1;
  const insert = splitBrackets ? text.slice(0, -2) : text;
  const changes = view.state.changes([{ from, to, insert }, ...extra]);
  view.dispatch({
    changes,
    selection: { anchor: changes.mapPos(from, -1) + (splitBrackets ? insert.length : caret) },
    annotations: pickedCompletion.of(completion),
    userEvent: "input.complete",
    scrollIntoView: true,
  });
  const needsResolve = !!client && !item.additionalTextEdits && item.data !== undefined;
  const tracker = needsResolve ? { desc: changes.desc } : null;
  if (tracker) {
    let set = pendingResolves.get(view);
    if (!set) pendingResolves.set(view, (set = new Set()));
    set.add(tracker);
  }
  if (splitBrackets) {
    const bracket = insertBracket(view.state, "(");
    if (bracket) view.dispatch(bracket);
    else {
      const pos = view.state.selection.main.head;
      view.dispatch({ changes: { from: pos, insert: "()" }, selection: { anchor: pos + 1 } });
    }
  }
  if (!needsResolve || !tracker) return;
  const set = pendingResolves.get(view)!;
  void client
    .request<lsp.CompletionItem, lsp.CompletionItem>("completionItem/resolve", item)
    .then(
      (resolved) => {
        if (!view.dom.isConnected || view.state.doc.length !== tracker.desc.newLength) return;
        const edits = (resolved?.additionalTextEdits ?? []).flatMap((e) => {
          const a = offsetIn(base, e.range.start);
          const b = offsetIn(base, e.range.end);
          if (a == null || b == null || b >= from) return [];
          const ma = tracker.desc.mapPos(a, -1);
          const mb = tracker.desc.mapPos(b, 1);
          return ma <= mb && mb <= view.state.doc.length ? [{ from: ma, to: mb, insert: e.newText }] : [];
        });
        if (edits.length) view.dispatch({ changes: edits, userEvent: "input.complete" });
      },
      () => {},
    )
    .finally(() => {
      set.delete(tracker);
    });
}

function offsetIn(doc: Text, pos: lsp.Position): number | null {
  if (pos.line >= doc.lines) return null;
  const line = doc.line(pos.line + 1);
  return Math.min(line.from + pos.character, line.to);
}

/** A snippet's text without its tab stops, and where the caret goes: the
 *  first stop (`$1`), else the last (`$0`), else the end. A placeholder
 *  keeps its text; a choice its first. */
export function fromSnippet(snippet: string): { text: string; caret: number } {
  const stop = (n: string, text = "") => `\u0000${n}\u0001${text}`;
  // Escaped `$`, `}` and `\` set aside, so they aren't read as stops.
  const ESCAPED = "$}\\";
  let s = snippet.replace(/\\([$}\\])/g, (_m, c: string) => String.fromCharCode(0xe000 + ESCAPED.indexOf(c)));
  for (let prev = ""; prev !== s; ) {
    prev = s;
    s = s.replace(/\$\{(\d+):([^{}]*)\}/g, (_m, n: string, t: string) => stop(n, t));
  }
  s = s
    .replace(/\$\{(\d+)\|([^,|]*)[^|]*\|\}/g, (_m, n: string, t: string) => stop(n, t))
    .replace(/\$\{(\d+)\}|\$(\d+)/g, (_m, a: string | undefined, b: string | undefined) => stop(a ?? b ?? "0"))
    .replace(/\$\{[A-Z_]+(?::([^}]*))?\}|\$[A-Z_]+/g, (_m, t: string | undefined) => t ?? "");
  const unescape = (t: string) => t.replace(/[\ue000-\ue002]/g, (c) => ESCAPED[c.charCodeAt(0) - 0xe000] ?? c);
  const [head = "", ...rest] = s.split("\u0000");
  let text = unescape(head);
  const stops: [number, number][] = [];
  for (const part of rest) {
    const [n = "0", tail = ""] = part.split("\u0001");
    stops.push([Number(n), text.length]);
    text += unescape(tail);
  }
  const first = stops.filter(([n]) => n > 0).sort((a, b) => a[0] - b[0])[0] ?? stops.find(([n]) => n === 0);
  return { text, caret: first ? first[1] : text.length };
}
