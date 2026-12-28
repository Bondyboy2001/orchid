import { Channel, convertFileSrc, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { errorMessage } from "../primitives/errorMessage";
import { decodeTypeset } from "@orchid/shared/typeset";
import {
  type AgentExit, type LeanReading, type BatchCellResult, type CopilotToolCall, type CopilotToolsCommand, type Backend, BackendError, type CellExit, type CellOutput, type CmdError, type CsvEdit, type DeadLink, type ExportedOutputs, type FolderEnv, type Formatted, type Heading, type HeadingMatch, type Imported, type JupyterNotebook, type KernelArgument, type KernelCompletions, type LinkHealth, type LspExit, type LspServer, type MatchCount, type MergeWriteOutcome, type NoteVersion, type OpenRequest, type RenameReport, type ReplaceReport, type ResolvedLink, type Reverted, type RunExit, type Trashed, type TurnFile,
  type RunOutput, type Scene, type ScreenPoint, type WindowPlace, type SearchHit, type ExactSearch, type SwitchMatch, type Symbols, type TableMeta, type TableWindow, type TagCount, type TreeEntry,
  type BrowserTarget, type PagePlace, type PdfAnnotationEntry, type PdfOutlineEntry, type PdfPageSize, type PdfPagesResult, type PdfContext, type TextbookPreview, type PdfTextRun, type SourcePlace,
  type VaultEvent, type VaultInfo, type TerminalTheme, type WriteOutcome, type StateScope, type VaultStateFiles, type CssSnippet, type DiagnosticsReport,
  type LiveWeb, type LiveWebAsk, type LiveWebClip, type LiveWebFound, type LiveWebSaved, type LiveWebState,
} from "./backend";
import type { Translation } from "@orchid/shared/gen/Translation";

import type { AcpResponse, AcpRpcError, AgentEvent } from "../agent/acp";
import { RpcFailure } from "../agent/rpc";
import { MAC } from "../platform";

function isCmdError(e: unknown): e is CmdError {
  return typeof e === "object" && e !== null && "kind" in e;
}

// What drag positions are scaled by: 1 where they're points already
// (macOS), the monitor's scale factor where they're physical pixels.
// Kept current as the window moves between monitors. Read lazily: a plain
// browser (e2e's mock) has no Tauri window to ask.
let dragScale = 1;
let dragScaleReady = false;
function watchDragScale() {
  if (MAC || dragScaleReady) return;
  dragScaleReady = true;
  void import("@tauri-apps/api/window").then(({ getCurrentWindow }) => {
    const win = getCurrentWindow();
    void win.scaleFactor().then((s) => (dragScale = s));
    void win.onScaleChanged(({ payload }) => (dragScale = payload.scaleFactor));
  });
}

/** Listen to an event emitted to this window only (without eagerly bundling
 *  `@tauri-apps/api/window` + `webview` into the startup chunk). */
function listenWindow<T>(event: string, handler: (e: { payload: T }) => void) {
  const label = (globalThis as { __TAURI_INTERNALS__?: { metadata?: { currentWindow?: { label?: string } } } })
    .__TAURI_INTERNALS__?.metadata?.currentWindow?.label ?? "main";
  return listen<T>(event, handler, { target: { kind: "WebviewWindow", label } });
}

const toBackendError = (e: unknown) => new BackendError(isCmdError(e) ? e : { kind: "internal", message: errorMessage(e) });

function call<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
  return invoke<T>(cmd, args).catch((e: unknown) => {
    throw toBackendError(e);
  });
}

/** Like `call`, but sends `body` as the raw request body (no JSON). */
function callRaw<T>(cmd: string, body: Uint8Array, headers: Record<string, string>): Promise<T> {
  return invoke<T>(cmd, body, { headers }).catch((e: unknown) => {
    throw toBackendError(e);
  });
}

function channelTo<T>(onMessage: (message: T) => void): Channel<T> {
  const channel = new Channel<T>();
  channel.onmessage = onMessage;
  return channel;
}

const utf8 = new TextDecoder();
const utf8Out = new TextEncoder();

interface StartupPrefetch {
  root?: string;
  vault: Promise<VaultInfo | null> | null;
  state: Promise<VaultStateFiles | null> | null;
  tree: Promise<ArrayBuffer> | null;
  ready: Promise<boolean> | null;
  notes: Record<string, Promise<ArrayBuffer> | undefined>;
  outputs?: Record<string, Promise<ArrayBuffer> | undefined>;
}

function takePrefetch(): StartupPrefetch | undefined {
  return (globalThis as { __orchidPrefetch?: StartupPrefetch }).__orchidPrefetch;
}

/** What startup already asked for under `key`, once; null if it didn't. */
function take<O extends object, K extends keyof O>(slots: O | null | undefined, key: K): NonNullable<O[K]> | null {
  const asked = slots?.[key] as Promise<unknown> | null | undefined;
  if (!asked) return null;
  delete (slots as Partial<O>)[key];
  return asked.catch((e: unknown) => { throw toBackendError(e); }) as unknown as NonNullable<O[K]>;
}

/** How much of a file `replaceFile` compares before keeping its start. */
const KEPT_CHECK = 64 * 1024;

export class TauriBackend implements Backend {
  private root = "";

  /** The files startup read ahead, if they're of the open vault. */
  private startupFiles(): StartupPrefetch | undefined {
    const pf = takePrefetch();
    return !pf?.root || pf.root === this.root ? pf : undefined;
  }

  async pickVaultFolder() {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const picked = await open({ directory: true, multiple: false, title: "Open a vault folder" });
    return typeof picked === "string" ? picked : null;
  }
  async pickFiles(folder?: string) {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const picked = await open({ multiple: true, directory: false, defaultPath: folder, title: "Attach files" });
    return picked ?? [];
  }
  async openVault(path: string) {
    const info = await call<VaultInfo>("open_vault", { path });
    this.root = info.root;
    return info;
  }
  async openSampleVault() {
    const info = await call<VaultInfo>("open_sample_vault");
    this.root = info.root;
    return info;
  }
  importSnippet(root: string, name: string, css: string) { return call<void>("import_snippet", { root, name, css }); }
  vaultSnippets() { return call<CssSnippet[]>("vault_snippets"); }
  diagnosticsReport() { return call<DiagnosticsReport>("diagnostics_report"); }
  closeVault() {
    this.root = "";
    return call<void>("close_vault");
  }
  async currentVault() {
    const info = await (take(takePrefetch(), "vault") ?? call<VaultInfo | null>("current_vault"));
    this.root = info?.root ?? "";
    return info;
  }
  recentVaults() { return call<VaultInfo[]>("recent_vaults"); }
  forgetVault(path: string) { return call<void>("forget_vault", { path }); }
  takeOpenRequest() { return call<OpenRequest | null>("take_open_request"); }
  async onOpenRequested(listener: () => void) {
    return listenWindow("open-requested", () => listener());
  }
  isReady() {
    return take(takePrefetch(), "ready") ?? call<boolean>("is_ready");
  }
  async tree() {
    const raw = utf8.decode(await (take(takePrefetch(), "tree") ?? call<ArrayBuffer>("tree")));
    const entries: TreeEntry[] = [];
    let pos = 0;
    while (pos < raw.length) {
      const end = raw.indexOf("\0", pos);
      const stop = end < 0 ? raw.length : end;
      if (stop > pos + 1) {
        const tag = raw[pos];
        const kind = tag === "n" ? "note" : tag === "f" ? "folder" : "attachment";
        entries.push({ path: raw.slice(pos + 1, stop), kind });
      }
      pos = stop + 1;
    }
    return entries;
  }
  listHidden(dir: string) { return call<TreeEntry[]>("list_hidden", { dir }); }
  async bibliographyKeys(path: string) {
    const raw = utf8.decode(await call<ArrayBuffer>("bibliography_keys", { path }));
    return raw ? raw.split("\n") : [];
  }
  noteHashes(paths: string[]) { return call<(string | null)[]>("note_hashes", { paths }); }
  async readNoteLines(path: string, line: number, limit?: number) {
    const data = await call<ArrayBuffer>("read_note_lines", { path, line, limit });
    return new TextDecoder("utf-8", { ignoreBOM: true }).decode(data);
  }
  reformatOutputs(note: string, changes: { at: number; language: string; code: string; out: string }[]) {
    return call<void>("reformat_outputs", { note, changes });
  }
  async readNote(path: string) {
    const raw = utf8.decode(await (take(this.startupFiles()?.notes, path) ?? call<ArrayBuffer>("read_note", { path })));
    return { hash: raw.slice(0, 64), text: raw.slice(64) };
  }
  writeNote(path: string, text: string, baseHash: string) {
    if (text.length >= 65536) {
      return callRaw<WriteOutcome>("write_note", utf8Out.encode(text), {
        path: encodeURIComponent(path),
        "base-hash": baseHash,
      });
    }
    return call<WriteOutcome>("write_note", { path, text, baseHash });
  }
  writeNoteMerged(path: string, text: string, baseHash: string, baseText: string) {
    return call<MergeWriteOutcome>("write_note_merged", { path, text, baseHash, baseText });
  }
  headingsOf(path: string) {
    return call<Heading[]>("headings_of", { path });
  }
  unlinkedMentions(path: string, limit = 50) {
    return call<SearchHit[]>("unlinked_mentions", { path, limit });
  }
  createNote(path: string, text: string) { return call<string>("create_note", { path, text }); }
  createFolder(path: string) { return call<void>("create_folder", { path }); }
  createAttachment(path: string, bytes: Uint8Array) {
    return callRaw<string>("create_attachment", bytes, { path: encodeURIComponent(path) });
  }
  async replaceFile(path: string, bytes: Uint8Array, kept = 0) {
    const headers = { path: encodeURIComponent(path) };
    // The bytes after `kept`, and before them enough of the file to tell
    // it's still the one opened; if it isn't, the whole file.
    const check = Math.min(kept, KEPT_CHECK);
    const from = kept - check;
    if (kept > 0 && (await callRaw<boolean>("replace_file", bytes.subarray(from), { ...headers, from: String(from), check: String(check) }))) return;
    await callRaw<boolean>("replace_file", bytes, headers);
  }
  importFile(src: string, destDir: string) { return call<Imported>("import_file", { src, destDir }); }
  trashRemovedImages() { return call<void>("trash_removed_images"); }
  deletePath(path: string) { return call<void>("delete_path", { path }); }
  folderLock(path: string, locked?: boolean) { return call<boolean>("folder_lock", { path, locked }); }
  checkDeletePaths(paths: string[]) { return call<void>("check_delete_paths", { paths }); }
  trash() { return call<Trashed[]>("trash"); }
  trashedText(id: string) { return call<string>("trashed_text", { id }); }
  trashedFolder(id: string) { return call<TreeEntry[]>("trashed_folder", { id }); }
  restoreTrashed(id: string) { return call<string>("restore_trashed", { id }); }
  deleteTrashed(id: string) { return call<void>("delete_trashed", { id }); }
  emptyTrash() { return call<void>("empty_trash"); }
  renamePath(from: string, to: string, updateLinks: boolean) {
    return call<RenameReport>("rename_path", { from, to, updateLinks });
  }
  quickSwitch(query: string, limit: number) { return call<SwitchMatch[]>("quick_switch", { query, limit }); }
  async search(query: string, limit: number, onHit: (hit: SearchHit) => void, exact?: ExactSearch) {
    // Large channel messages can arrive after the command's reply.
    let received = 0;
    let expected: number | undefined;
    let drained: (() => void) | undefined;
    const batches = channelTo<SearchHit[]>((hits) => {
      for (const hit of hits) onHit(hit);
      received += hits.length;
      if (received === expected) drained?.();
    });
    expected = await call<number>("search", { query, limit, exact: exact ?? null, onHit: batches });
    if (received < expected) await new Promise<void>((resolve) => { drained = resolve; });
    return expected;
  }
  linksFrom(path: string) { return call<string[]>("links_from", { path }); }
  linkedFrom(path: string) { return call<string[]>("linked_from", { path }); }
  linkContexts(path: string) { return call<SearchHit[]>("link_contexts", { path }); }
  headingsMatching(query: string, limit: number) { return call<HeadingMatch[]>("headings_matching", { query, limit }); }
  openTasks() { return call<number>("open_tasks"); }
  countMatches(query: string, exact: ExactSearch, skip: string[]) { return call<MatchCount>("count_matches", { query, exact, skip }); }
  replaceMatches(query: string, exact: ExactSearch, replacement: string, only: string | null, skip: string[]) {
    return call<ReplaceReport>("replace_matches", { query, exact, replacement, only, skip });
  }
  noteHistory(path: string) { return call<NoteVersion[]>("note_history", { path }); }
  async noteVersion(path: string, id: string) {
    return utf8.decode(await call<ArrayBuffer>("note_version", { path, id }));
  }
  keepNoteVersion(path: string) { return call<void>("keep_note_version", { path }); }
  checkpointTake(key: string) { return call<void>("checkpoint_take", { key }); }
  checkpointClose(key: string) { return call<string[]>("checkpoint_close", { key }); }
  checkpointRevert(key: string, paths?: string[]) { return call<Reverted>("checkpoint_revert", { key, paths }); }
  checkpointDiff(key: string, paths?: string[]) { return call<TurnFile[]>("checkpoint_diff", { key, paths }); }
  skillList() { return call<string[]>("skill_list"); }
  skillRead(path: string) { return call<string>("skill_read", { path }); }
  keepNoteText(path: string, text: string) { return call<void>("keep_note_text", { path, text }); }
  tags() { return call<TagCount[]>("tags"); }
  revealPath(path: string) { return call<void>("reveal_path", { path }); }
  openInBrowser(target: BrowserTarget) {
    if ("page" in target) return call<void>("open_page_in_browser", { path: target.page });
    if ("media" in target) return call<void>("open_media_in_browser", { file: target.media });
    return callRaw<void>("open_pdf_in_browser", target.pdf, { path: encodeURIComponent(target.path) });
  }
  linkHealth() { return call<LinkHealth>("link_health"); }
  deadLinks() { return call<DeadLink[]>("dead_links"); }
  resolveLink(from: string, target: string, markdown = false) {
    return call<ResolvedLink | null>("resolve_link", { from, target, markdown });
  }
  async onVaultEvent(listener: (events: VaultEvent[]) => void) {
    // Pass the whole batch so stores/effects update once per batch without clobbering earlier events.
    return listen<VaultEvent[]>("vault-events", (e) => {
      if (e.payload.length > 0) listener(e.payload);
    });
  }
  async onQuitRequested(listener: () => void) {
    return listenWindow("quit-requested", () => listener());
  }
  exitApp() { return call<void>("exit_app"); }
  cancelQuit() { return call<void>("cancel_quit"); }
  pastePlain() { return call<void>("paste_plain"); }
  richPaste(html: string) { return call<string | null>("rich_paste", { html }); }
  pasteAsterFigures(path: string, keys: string[]) { return call<Record<string, string>>("paste_aster_figures", { path, keys }); }
  textbookPreview(path: string, text: string, removeOutputs: boolean) {
    return call<TextbookPreview>("textbook_preview", { path, text, removeOutputs });
  }
  openWindow(path: string, place?: WindowPlace) {
    return call<string>("open_window", { path, place });
  }
  moveWindow(label: string, at: ScreenPoint) { return call<void>("move_window", { label, ...at }); }
  focusWindow(label: string) { return call<void>("focus_window", { label }); }
  discardWindow(label: string) { return call<void>("discard_window", { label }); }
  // Window events (menu, quit, close, links) are heard by this window only:
  // `listen` alone hears what is sent to any window.
  async onCloseRequested(listener: () => void) {
    return listenWindow("close-requested", () => listener());
  }
  closeWindow() { return call<void>("close_window"); }
  closeOtherWindows() { return call<boolean>("close_other_windows"); }
  assetUrl(path: string) { return convertFileSrc(`${this.root}/${path}`); }
  pageUrl(path: string) {
    // Served by `pages.rs`, its folder kept for relative links.
    return `page://localhost/${path.split("/").map(encodeURIComponent).join("/")}`;
  }
  mediaUrl(path: string) { return convertFileSrc(path); }
  folderEnvSettings(path: string, language: string) {
    return call<FolderEnv>("folder_env_settings", { path, language });
  }

  setupFolderEnv(path: string, language: string, version: string, packages: string) {
    return call<void>("setup_folder_env", { path, language, version, packages });
  }

  runFile(path: string, runId: number, onOutput: (output: RunOutput) => void, compile = false) {
    return call<RunExit>("run_file", { path, runId, compile, onOutput: channelTo(onOutput) });
  }
  sceneFile(path: string) { return call<boolean>("scene_file", { path }); }
  renderScene(note: string, code: string) { return call<Scene[]>("render_scene", { note, code }); }
  stopRun(runId: number) { return call<void>("stop_run", { runId }); }
  typeset(path: string, text: string, have: string[], needPdf?: boolean) {
    return call<ArrayBuffer>("typeset", { path, text, have, needPdf: needPdf ?? null }).then(decodeTypeset);
  }
  identifyLanguage(text: string, among: string[]) { return call<string | null>("identify_language", { text, among }); }
  translate(from: string, to: string, text: string, within: string | null) {
    return call<Translation>("translate_text", { from, to, text, within });
  }
  spokenLanguages() { return call<string[]>("spoken_languages"); }
  sayText(code: string, text: string) { return call<ArrayBuffer>("say_text", { code, text }); }
  prepareTypeset() { return call<void>("prepare_typeset"); }
  prepareRun(path: string) { return call<void>("prepare_run", { path }); }
  savedLeanEnglish(path: string) {
    return call<string | null>("saved_lean_english", { path }).then((json) => (json === null ? null : (JSON.parse(json) as LeanReading)));
  }
  leanInEnglish(path: string, runId: number) {
    return call<string>("lean_in_english", { path, runId }).then((json) => JSON.parse(json) as LeanReading);
  }
  forgetTypeset(path: string) { return call<void>("forget_typeset", { path }); }
  typesetPlace(path: string, line: number, offset: number) {
    return call<PagePlace | null>("typeset_place", { path, line, offset });
  }
  typesetSpot(path: string, page: number, x: number, y: number) {
    return call<SourcePlace | null>("typeset_spot", { path, page, x, y });
  }
  printPage(path: string) {
    return call<ArrayBuffer>("print_page", { path }).then((buf) => new Uint8Array(buf));
  }
  cellLanguages() { return call<string[]>("cell_languages"); }
  runCell(note: string, language: string, code: string, cellId: number, onOutput: (output: CellOutput) => void, ahead?: string[], answers?: string[], was?: string, rustWarnings?: boolean) {
    return call<CellExit>("run_cell", { note, language, code, cellId, ahead: ahead ?? null, answers: answers ?? null, was: was ?? null, rustWarnings, onOutput: channelTo(onOutput) });
  }
  runRustBatch(note: string, codes: string[], cellIds: number[]) {
    return call<(BatchCellResult | null)[]>("run_rust_batch", { note, codes, cellIds });
  }
  stopCell(cellId: number) { return call<void>("stop_cell", { cellId }); }
  answerInput(cellId: number, value: string) { return call<void>("answer_input", { cellId, value }); }
  parkCell(cellId: number) { return call<boolean>("park_cell", { cellId }); }
  forgetVariables(note: string, language: string, names: string[]) {
    return call<void>("forget_variables", { note, language, names });
  }
  closeSessions(note: string) { return call<void>("close_sessions", { note }); }
  dropWrittenFiles(note: string, language: string, code: string, kept?: string[]) {
    return call<void>("drop_written_files", { note, language, code, kept: kept ?? null });
  }
  warmSession(note: string, language: string) { return call<string | null>("warm_session", { note, language }); }
  buildAhead(note: string, language: string, code: string) { return call<void>("build_ahead", { note, language, code }); }
  completeCode(note: string, language: string, code: string, cursor: number, variables: boolean) { return call<KernelCompletions | null>("complete_code", { note, language, code, cursor, variables }); }
  codeArguments(note: string, language: string, callee: string) { return call<KernelArgument[] | null>("code_arguments", { note, language, callee }); }
  coolSessions(note: string) { return call<void>("cool_sessions", { note }); }
  renameSessions(from: string, to: string) { return call<void>("rename_sessions", { from, to }); }
  analyzeCells(language: string, codes: string[]) { return call<(Symbols | null)[]>("analyze_cells", { language, codes }); }
  formatCode(path: string, language: string, code: string, cell: boolean, wait = true) { return call<string | null>("format_code", { path, language, code, cell, wait }); }
  formatCells(path: string, language: string, codes: string[], wait = true) { return call<Formatted[]>("format_cells", { path, language, codes, wait }); }
  formatFolderBatch(path: string, language: string, codes: string[]) {
    return call<Formatted[] | null>("format_cells", { path, language, codes, folderBatch: true });
  }
  formatConfig(path: string) { return call<string>("format_config", { path }); }
  async loadOutputs(note: string, snapshot = false) {
    if (snapshot) {
      const data = await call<ArrayBuffer>("load_outputs", { note, snapshot });
      return data.byteLength ? utf8.decode(data) : null;
    }
    const buf = await (take(this.startupFiles()?.outputs, note) ?? call<ArrayBuffer>("load_outputs", { note }));
    return buf.byteLength === 0 ? null : utf8.decode(buf);
  }
  saveOutputs(note: string, json: string) {
    return callRaw<string | null>("save_outputs", utf8Out.encode(json), { note: encodeURIComponent(note) });
  }
  parseJupyter(json: string) {
    return callRaw<JupyterNotebook>("parse_jupyter_cmd", utf8Out.encode(json), {});
  }
  importJupyter(path: string, json: string) {
    return callRaw<string | null>("import_jupyter", utf8Out.encode(json), { path: encodeURIComponent(path) });
  }
  exportJupyter(path: string, text: string, language: string, outputs: readonly ExportedOutputs[]) {
    return call<void>("export_jupyter", { path, text, language, outputs });
  }
  async plutoToOrchid(text: string) {
    return utf8.decode(await callRaw<ArrayBuffer>("pluto_to_orchid", utf8Out.encode(text), {}));
  }
  async orchidToPluto(text: string) {
    return utf8.decode(await callRaw<ArrayBuffer>("orchid_to_pluto", utf8Out.encode(text), {}));
  }
  startAgent(agentId: number, program: string, args: string[], env: [string, string][], files: [string, string][], onEvents: (events: AgentEvent[]) => void) {
    return call<AgentExit>("agent_start", { agentId, program, args, env, files, onEvents: channelTo<AgentEvent[]>(onEvents) });
  }
  async agentRequest<T = unknown>(agentId: number, method: string, params: unknown): Promise<T> {
    const res = await call<AcpResponse>("agent_request", { agentId, method, params });
    if (res.kind === "err") throw new RpcFailure(res.error.code, res.error.message, res.error.data);
    return res.result as T;
  }
  agentNotify(agentId: number, method: string, params: unknown) {
    return call<void>("agent_notify", { agentId, method, params });
  }
  agentReply(agentId: number, id: number | string, result: unknown, error?: AcpRpcError) {
    return call<void>("agent_reply", { agentId, id, result: error ? null : (result ?? null), error: error ?? null });
  }
  stopAgent(agentId: number) { return call<void>("agent_stop", { agentId }); }
  agentIdle(agentId: number) { return call<boolean>("agent_idle", { agentId }); }
  copilotTools() { return call<CopilotToolsCommand>("copilot_tools"); }
  async onCopilotTool(listener: (call: CopilotToolCall) => void) {
    return listenWindow<CopilotToolCall>("copilot-tool", (e) => listener(e.payload));
  }
  copilotToolReply(id: number, text: string, isError: boolean, images?: { data: string; mimeType: string }[]) {
    return call<void>("copilot_tool_reply", { id, text, isError, images: images?.length ? images : null });
  }
  lspServer(path: string, cells?: string) { return call<LspServer | null>("lsp_server", { path, cells: cells ?? null }); }
  rustWordDocs(word: string) { return call<string | null>("rust_word_docs", { word }); }
  lspStart(serverId: number, server: string, root: string, onMessage: (message: string) => void) {
    return call<LspExit>("lsp_start", { serverId, server, root, onMessage: channelTo<string>(onMessage) });
  }
  lspSend(serverId: number, message: string) { return call<void>("lsp_send", { serverId, message }); }
  lspSendBatch(serverId: number, messages: string[]) { return call<void>("lsp_send_batch", { serverId, messages }); }
  lspStop(serverId: number) { return call<void>("lsp_stop", { serverId }); }
  chatsList() { return call<unknown[]>("chats_list"); }
  async chatLoad(id: string) {
    return utf8.decode(await call<ArrayBuffer>("chat_load", { id }));
  }
  chatSave(id: string, chat: string) {
    return callRaw<void>("chat_save", utf8Out.encode(chat), { id: encodeURIComponent(id) });
  }
  chatDelete(id: string) { return call<void>("chat_delete", { id }); }
  chatSearch(query: string) { return call<string[]>("chat_search", { query }); }
  chatRenameNotes(from: string, to: string, skipIds: string[]) { return call<number>("chat_rename_notes", { from, to, skipIds }); }
  pdfReadPages(path: string, from: number, to: number) {
    return call<PdfPagesResult>("pdf_read_pages", { path, from, to });
  }
  pdfOutline(path: string) {
    return call<PdfOutlineEntry[] | null>("pdf_outline", { path });
  }
  pdfAnnotations(path: string) {
    return call<PdfAnnotationEntry[] | null>("pdf_annotations", { path });
  }
  pdfPageSizes(path: string) {
    return call<PdfPageSize[] | null>("pdf_page_sizes", { path });
  }
  async pdfPageImage(path: string, page: number, width: number) {
    const png = new Uint8Array(await call<ArrayBuffer>("pdf_page_image", { path, page, width }));
    return png.byteLength ? png : null;
  }
  async pdfOpenRange(path: string, chunkSize: number) {
    const buf = await call<ArrayBuffer>("pdf_open_range", { path, chunkSize });
    if (buf.byteLength < 8) throw new Error("Short PDF header response");
    const view = new DataView(buf, 0, 8);
    const length = Number(view.getBigUint64(0, true));
    return { length, initialData: new Uint8Array(buf.slice(8)) };
  }
  async pdfReadRange(path: string, begin: number, end: number) {
    const buf = await call<ArrayBuffer>("pdf_read_range", { path, begin, end });
    return new Uint8Array(buf);
  }
  typesetPageSizes(keys: string[]) {
    return call<(PdfPageSize | null)[] | null>("typeset_page_sizes", { keys });
  }
  async typesetPageImage(key: string, width: number) {
    const png = new Uint8Array(await call<ArrayBuffer>("typeset_page_image", { key, width }));
    return png.byteLength ? png : null;
  }
  typesetPageText(key: string) {
    return call<PdfTextRun[] | null>("typeset_page_text", { key });
  }
  vaultPathOf(url: string) {
    const prefix = this.assetUrl("");
    return url.startsWith(prefix) ? decodeURIComponent(url.slice(prefix.length)) : null;
  }
  async pdfExtractText(path: string) {
    return utf8.decode(await call<ArrayBuffer>("pdf_extract_text", { path }));
  }
  pdfContext(path: string, inline: boolean, limit: number) {
    return call<PdfContext>("pdf_context", { path, inline, limit });
  }
  async pdfContextRead(path: string, range: { page?: number; line?: number; limit?: number }) {
    return utf8.decode(await call<ArrayBuffer>("pdf_context_read", { path, ...range }));
  }
  pdfTextSave(path: string, text: string) {
    return callRaw<string>("pdf_text_save", utf8Out.encode(text), { path: encodeURIComponent(path) });
  }
  pastedImageSave(ext: string, bytes: Uint8Array) { return callRaw<string>("pasted_image_save", bytes, { path: encodeURIComponent(ext) }); }
  async openExternal(url: string) {
    const { openUrl } = await import("@tauri-apps/plugin-opener");
    return openUrl(url);
  }
  liveWeb: LiveWeb = {
    open: (url, bounds, visible, opts) => call<string>("website_live_open", { url, bounds, visible, ...opts }),
    warm: () => void call("website_live_warm").catch(() => {}),
    connect: (url) => void call("website_live_connect", { url }).catch(() => {}),
    bounds: (id, bounds, holes, underLayer, shows) => void call("website_live_bounds", { id, bounds, holes, underLayer, shows }).catch(() => {}),
    visible: (id, visible) => void call("website_live_visible", { id, visible }).catch(() => {}),
    zoom: (id, zoom) => void call("website_live_zoom", { id, zoom }).catch(() => {}),
    navigate: (id, url) => call<void>("website_live_navigate", { id, url }),
    go: (id, dir) => void call("website_live_go", { id, dir }).catch(() => {}),
    reload: (id) => void call("website_live_reload", { id }).catch(() => {}),
    focus: (id) => void call("website_live_focus", { id }).catch(() => {}),
    blur: () => void call("website_live_blur").catch(() => {}),
    find: (id, find) => call<LiveWebFound>("website_live_find", { id, find }),
    clip: (id) => call<LiveWebClip>("website_live_clip", { id }),
    close: (id) => void call("website_live_close", { id }).catch(() => {}),
    answer: (question, ok) => void call("website_live_answer", { question, ok }).catch(() => {}),
    onState: async (listener) => {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      return getCurrentWindow().listen<LiveWebState>("live-web:state", (e) => listener(e.payload));
    },
    onAsk: async (listener) => {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      return getCurrentWindow().listen<LiveWebAsk>("live-web:ask", (e) => listener(e.payload));
    },
    onSaved: async (listener) => {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      return getCurrentWindow().listen<LiveWebSaved>("live-web:saved", (e) => listener(e.payload));
    },
  };
  websiteText(path: string) { return call<{ url: string; title: string; text: string }>("website_text", { path }); }
  websiteClipUrl(folder: string, url: string) {
    return call<string>("website_clip_url", { folder, url });
  }
  websiteClipSave(folder: string, title: string, markdown: string) {
    return call<string>("website_clip_save", { folder, title, markdown });
  }
  vaultAvailable() { return call<boolean>("vault_available"); }
  rescan() { return call<void>("rescan"); }
  async setZoom(factor: number) {
    const { getCurrentWebview } = await import("@tauri-apps/api/webview");
    return getCurrentWebview().setZoom(factor);
  }
  setTrafficLights(x: number, y: number) { return call<void>("set_traffic_lights", { x, y }); }
  setWindowBg(rgb: [number, number, number]) { return call<void>("set_window_bg", { rgb }); }
  finishStartup() { return call<void>("finish_startup"); }
  setShortcuts(accelerators: Record<string, string>) { return call<void>("set_shortcuts", { accelerators }); }
  setMenuState(states: Record<string, { enabled: boolean; checked?: boolean }>) { return call<void>("set_menu_state", { states }); }
  vaultState() {
    return take(takePrefetch(), "state") ?? call<VaultStateFiles | null>("vault_state");
  }
  installUpdate() { return call<string | null>("install_update"); }
  restart() { return call<void>("restart"); }
  writeVaultState(root: string, scope: StateScope, name: string, text: string, seen?: string) { return call<string | null>("write_vault_state", { root, scope, name, text, seen }); }
  terminalOpen(dir: string, cols: number, rows: number, onOutput: (data: Uint8Array) => void, onExit: (code: number | null) => void) {
    // Output comes raw, as an ArrayBuffer.
    const output = channelTo<ArrayBuffer>((data) => onOutput(new Uint8Array(data)));
    return call<void>("terminal_open", { dir, size: { cols, rows }, onOutput: output, onExit: channelTo(onExit) });
  }
  terminalWrite(data: string) { return call<void>("terminal_write", { data }); }
  terminalResize(cols: number, rows: number) { return call<void>("terminal_resize", { size: { cols, rows } }); }
  terminalTheme() { return call<TerminalTheme>("terminal_theme"); }
  async onFullscreen(listener: (on: boolean) => void) {
    if (!MAC) return () => {};
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    void getCurrentWindow().isFullscreen().then(listener, () => {});
    return listenWindow<boolean>("orchid:fullscreen", (e) => listener(e.payload));
  }
  async onBackground(listener: (on: boolean) => void) {
    return listenWindow<boolean>("orchid:background", (e) => listener(e.payload));
  }
  async requestAttention() {
    const { getCurrentWindow, UserAttentionType } = await import("@tauri-apps/api/window");
    return getCurrentWindow().requestUserAttention(UserAttentionType.Critical);
  }
  setWindowTitle(title: string) { return call<void>("set_window_title", { title }); }
  // Typed as physical pixels, and that is what Linux and Windows report;
  // macOS wry reports the drag's window location in points
  // (`draggingLocation`). Divide the monitor's scale factor out off macOS,
  // so drops land where they're let go on scaled displays.
  private dropListeners = new Set<(paths: string[], at: { x: number; y: number }) => void>();
  private dragOverListeners = new Set<(at: { x: number; y: number } | null) => void>();
  private dragDropUnlisten: (() => void) | null = null;
  private dragDropStarting: Promise<void> | null = null;

  private async ensureDragDrop() {
    watchDragScale();
    if (this.dragDropUnlisten) return;
    if (!this.dragDropStarting) {
      this.dragDropStarting = (async () => {
        // The webview window's events: Tauri (built with `unstable`) sends drops
        // to the webview, which a listener on the window isn't told of.
        const { getCurrentWebviewWindow } = await import("@tauri-apps/api/webviewWindow");
        const unlisten = await getCurrentWebviewWindow().onDragDropEvent((e) => {
          if (e.payload.type === "drop") {
            const at = { x: e.payload.position.x / dragScale, y: e.payload.position.y / dragScale };
            for (const fn of this.dropListeners) fn(e.payload.paths, at);
          } else if (e.payload.type === "enter" || e.payload.type === "over") {
            const at = { x: e.payload.position.x / dragScale, y: e.payload.position.y / dragScale };
            for (const fn of this.dragOverListeners) fn(at);
          } else {
            for (const fn of this.dragOverListeners) fn(null);
          }
        });
        if (this.dropListeners.size === 0 && this.dragOverListeners.size === 0) unlisten();
        else this.dragDropUnlisten = unlisten;
      })().finally(() => {
        this.dragDropStarting = null;
      });
    }
    await this.dragDropStarting;
  }

  private releaseDragDropIfUnused() {
    if (this.dropListeners.size === 0 && this.dragOverListeners.size === 0) {
      this.dragDropUnlisten?.();
      this.dragDropUnlisten = null;
    }
  }

  async onFileDrop(listener: (paths: string[], at: { x: number; y: number }) => void) {
    this.dropListeners.add(listener);
    await this.ensureDragDrop();
    return () => {
      this.dropListeners.delete(listener);
      this.releaseDragDropIfUnused();
    };
  }
  async onFileDragOver(listener: (at: { x: number; y: number } | null) => void) {
    this.dragOverListeners.add(listener);
    await this.ensureDragDrop();
    return () => {
      this.dragOverListeners.delete(listener);
      this.releaseDragDropIfUnused();
    };
  }
  async onMenu(listener: (id: string) => void) {
    return listenWindow<string>("menu", (e) => listener(e.payload));
  }
  tableOpen(path: string) { return call<TableMeta>("table_open", { path }); }
  tableWindow(path: string, offset: number, limit: number, sortCol: number | null, descending: boolean) {
    return call<TableWindow>("table_window", { path, offset, limit, sortCol, descending });
  }
  tableCopyRange(path: string, rowStart: number, rowEnd: number, colStart: number, colEnd: number, sortCol: number | null, descending: boolean) {
    return call<string>("table_copy_range", { path, rowStart, rowEnd, colStart, colEnd, sortCol, descending });
  }
  tableEditCsv(path: string, edit: CsvEdit) { return call<TableMeta>("table_edit_csv", { path, edit }); }
}
