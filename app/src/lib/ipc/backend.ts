// The UI's only way to reach the vault. `TauriBackend` talks to Rust; in a
// plain browser (development, UI tests) `MockBackend` keeps a vault in memory.
import { errorMessage } from "../primitives/errorMessage";
import type { CssSnippet } from "@orchid/shared/gen/CssSnippet";
import type { DiagnosticsReport } from "@orchid/shared/gen/DiagnosticsReport";
import type { LiveWebClip } from "@orchid/shared/gen/LiveWebClip";
import type { LiveWebFind } from "@orchid/shared/gen/LiveWebFind";
import type { LiveWebFound } from "@orchid/shared/gen/LiveWebFound";
import type { LiveWebAsk } from "@orchid/shared/gen/LiveWebAsk";
import type { LiveWebSaved } from "@orchid/shared/gen/LiveWebSaved";
import type { LiveWebState } from "@orchid/shared/gen/LiveWebState";
import type { PdfContext } from "@orchid/shared/gen/PdfContext";
import type { ScreenPoint } from "@orchid/shared/gen/ScreenPoint";
import type { Translation } from "@orchid/shared/gen/Translation";
import type { VaultStateFiles } from "@orchid/shared/gen/VaultStateFiles";
import type { WebBounds } from "@orchid/shared/gen/WebBounds";
import type { WebHole } from "@orchid/shared/gen/WebHole";
import type { WindowPlace } from "@orchid/shared/gen/WindowPlace";
import type { AcpRpcError, AgentEvent } from "../agent/acp";
import type { AgentExit } from "@orchid/shared/gen/AgentExit";
import type { AnsiPart } from "@orchid/shared/gen/AnsiPart";
import type { BatchCellResult } from "@orchid/shared/gen/BatchCellResult";
import type { CopilotToolCall } from "@orchid/shared/gen/CopilotToolCall";
import type { CopilotToolsCommand } from "@orchid/shared/gen/CopilotToolsCommand";
import type { CellExit } from "@orchid/shared/gen/CellExit";
import type { CellOutput } from "@orchid/shared/gen/CellOutput";
import type { CmdError } from "@orchid/shared/gen/CmdError";
import type { CsvEdit } from "@orchid/shared/gen/CsvEdit";
import type { DeadLink } from "@orchid/shared/gen/DeadLink";
import type { FolderEnv } from "@orchid/shared/gen/FolderEnv";
import type { ExportedOutputs } from "@orchid/shared/gen/ExportedOutputs";
import type { Heading } from "@orchid/shared/gen/Heading";
import type { HeadingMatch } from "@orchid/shared/gen/HeadingMatch";
import type { MatchCount } from "@orchid/shared/gen/MatchCount";
import type { Replaced } from "@orchid/shared/gen/Replaced";
import type { ReplaceReport } from "@orchid/shared/gen/ReplaceReport";
import type { Imported } from "@orchid/shared/gen/Imported";
import type { JupyterNotebook } from "@orchid/shared/gen/JupyterNotebook";
import type { KernelArgument } from "@orchid/shared/gen/KernelArgument";
import type { KernelCompletions } from "@orchid/shared/gen/KernelCompletions";
import type { LinkHealth } from "@orchid/shared/gen/LinkHealth";
import type { LspExit } from "@orchid/shared/gen/LspExit";
import type { LspServer } from "@orchid/shared/gen/LspServer";
import type { MergeWriteOutcome } from "@orchid/shared/gen/MergeWriteOutcome";
import type { NoteContent } from "@orchid/shared/gen/NoteContent";
import type { NoteVersion } from "@orchid/shared/gen/NoteVersion";
import type { OpenRequest } from "@orchid/shared/gen/OpenRequest";
import type { RenameReport } from "@orchid/shared/gen/RenameReport";
import type { ResolvedLink } from "@orchid/shared/gen/ResolvedLink";
import type { Reverted } from "@orchid/shared/gen/Reverted";
import type { TurnFile } from "@orchid/shared/gen/TurnFile";
import type { RunExit } from "@orchid/shared/gen/RunExit";
import type { RunOutput } from "@orchid/shared/gen/RunOutput";
import type { Scene } from "@orchid/shared/gen/Scene";
import type { SearchHit } from "@orchid/shared/gen/SearchHit";
import type { SwitchMatch } from "@orchid/shared/gen/SwitchMatch";
import type { Symbols } from "@orchid/shared/gen/Symbols";
import type { TableMeta } from "@orchid/shared/gen/TableMeta";
import type { TableRow } from "@orchid/shared/gen/TableRow";
import type { TableWindow } from "@orchid/shared/gen/TableWindow";
import type { TagCount } from "@orchid/shared/gen/TagCount";
import type { TerminalTheme } from "@orchid/shared/gen/TerminalTheme";
import type { ToolCheck } from "@orchid/shared/gen/ToolCheck";
import type { Trashed } from "@orchid/shared/gen/Trashed";
import type { TreeEntry } from "@orchid/shared/gen/TreeEntry";
import type { Typeset } from "@orchid/shared/typeset";
import type { TypesetError } from "@orchid/shared/gen/TypesetError";
import type { PageBox } from "@orchid/shared/gen/PageBox";
import type { PagePlace } from "@orchid/shared/gen/PagePlace";
import type { PdfAnnotationEntry } from "@orchid/shared/gen/PdfAnnotationEntry";
import type { PdfOutlineEntry } from "@orchid/shared/gen/PdfOutlineEntry";
import type { PdfPageSize } from "@orchid/shared/gen/PdfPageSize";
import type { PdfTextRun } from "@orchid/shared/gen/PdfTextRun";
import type { PdfPagesResult } from "@orchid/shared/gen/PdfPagesResult";
import type { SourcePlace } from "@orchid/shared/gen/SourcePlace";
import type { VaultEvent } from "@orchid/shared/gen/VaultEvent";
import type { VaultInfo } from "@orchid/shared/gen/VaultInfo";
import type { WriteOutcome } from "@orchid/shared/gen/WriteOutcome";

/** Search in Vault's match case / whole word / regex options. */
/** A Lean file in English (written by crates/orchid-run/src/lean/InEnglish.lean):
 *  Lean's errors, or if it has none, a note in Markdown. */
export interface LeanReading {
  errors: { line: number; text: string }[];
  text: string;
  /** True when cached from an older translator version (show immediately while refreshing). */
  stale?: boolean;
}

export type ExactSearch = { matchCase: boolean; wholeWord: boolean; regex: boolean };

export type {
  AgentExit, AnsiPart, BatchCellResult, CopilotToolCall, CopilotToolsCommand, CellExit, CellOutput, CmdError, CsvEdit, DeadLink, ExportedOutputs, FolderEnv, Heading, HeadingMatch, Imported, JupyterNotebook, KernelArgument, KernelCompletions, LinkHealth, LspExit, LspServer, MatchCount, MergeWriteOutcome, NoteContent, NoteVersion, OpenRequest, RenameReport, Replaced, ReplaceReport, ResolvedLink, Reverted, RunExit, RunOutput, Scene, SearchHit, SwitchMatch, Symbols, TableMeta, TableRow, TableWindow, TagCount, TurnFile,
  TerminalTheme, ToolCheck, Trashed, TreeEntry, Typeset, TypesetError, VaultEvent, VaultInfo, WriteOutcome,
  CssSnippet, DiagnosticsReport, LiveWebAsk, LiveWebClip, LiveWebFind, LiveWebFound, LiveWebSaved, LiveWebState, PdfContext, ScreenPoint, VaultStateFiles, WebBounds, WebHole, WindowPlace,
  PageBox, PagePlace, PdfAnnotationEntry, PdfOutlineEntry, PdfPageSize, PdfPagesResult, PdfTextRun, SourcePlace,
};

type ErrorKind = CmdError["kind"];

const LABELS: Record<ErrorKind, string> = {
  noVault: "No vault is open",
  invalidPath: "Not a valid path",
  notFound: "Not found",
  alreadyExists: "Already exists",
  notText: "Not a text file",
  io: "Could not read or write the file",
  cantRun: "Can't run this file",
  cantFormat: "Couldn't format the code",
  internal: "Something went wrong",
};

/** What went wrong in the backend's own words, without its label. */
export const detailOf = (e: unknown) => (e instanceof BackendError && e.detail ? e.detail : errorMessage(e));

/** A cell as `formatCells` formatted it, or why it couldn't. */
export type Formatted = { Ok: string | null } | { Err: string };

export class BackendError extends Error {
  readonly kind: ErrorKind;
  /** The backend's message without the label, if it gave one. */
  readonly detail: string | undefined;

  constructor(error: CmdError) {
    const detail = "message" in error && error.message ? errorMessage(error.message) : undefined;
    super(detail ? `${LABELS[error.kind]}: ${detail}` : LABELS[error.kind]);
    this.kind = error.kind;
    this.detail = detail;
  }
}

/** Whether `e` is the backend refusing with `kind` ("notFound", …). */
export function isBackendError(e: unknown, kind: ErrorKind): e is BackendError {
  return e instanceof BackendError && e.kind === kind;
}

/** Where a piece of a vault's remembered state is kept: its `.orchid/`
 *  folder, or this machine's data folder. */
export type StateScope = "vault" | "machine";

/** What the textbook cleanup would do to a book (`textbook_preview`). */
export interface TextbookPreview {
  pdf?: { path: string };
  candidate: string;
  stable: boolean;
  preservation: { bodyRetention: number; captionChecks: number; removedOutputs?: number };
  chapters: { title: string; line: number; originalLine: number; structural: number; quality: number }[];
  changes: { line: number; before: string; after: string }[];
  findings: { line?: number; page?: number; priority?: string; message: string }[];
  evidence?: [string, string, number][];
  sections: { title: string; profiles: string[] }[];
  math?: { total: number; unavailable?: string };
  unavailable?: string;
}

/** Live websites, each a native webview laid over its tab, by the id `open` gives. */
export interface LiveWeb {
  open(url: string, bounds: WebBounds, visible: boolean, opts: { path: string; zoom: number }): Promise<string>;
  /** A site is likely to be opened soon: have a webview ready for it. */
  warm(): void;
  /** A page of `url`'s site is about to be opened: connect to it now. */
  connect(url: string): void;
  /** Where a site is, and where in it Orchid's page shows and is clicked
   *  instead. Under an open menu or dialog all its clicks, and the keyboard,
   *  are the page's; `shows` is how much of it shows (1: all). */
  bounds(id: string, bounds: WebBounds, holes: WebHole[], underLayer: boolean, shows: number): void;
  visible(id: string, visible: boolean): void;
  zoom(id: string, zoom: number): void;
  navigate(id: string, url: string): Promise<void>;
  go(id: string, dir: -1 | 1): void;
  reload(id: string): void;
  focus(id: string): void;
  /** Take the keyboard from whichever site has it, for a field in Orchid's page. */
  blur(): void;
  /** Paint and count what's found in the page, and go to a match. */
  find(id: string, find: LiveWebFind): Promise<LiveWebFound>;
  clip(id: string): Promise<LiveWebClip>;
  close(id: string): void;
  /** Answer a page's `alert` or `confirm`; its script waits until then. */
  answer(question: number, ok: boolean): void;
  onState(listener: (state: LiveWebState) => void): Promise<() => void>;
  onAsk(listener: (ask: LiveWebAsk) => void): Promise<() => void>;
  onSaved(listener: (saved: LiveWebSaved) => void): Promise<() => void>;
}

export interface Backend {
  pickVaultFolder(): Promise<string | null>;
  /** Ask the user for files (absolute paths), starting in `folder`; none if they cancel. */
  pickFiles(folder?: string): Promise<string[]>;
  openVault(path: string): Promise<VaultInfo>;
  /** Create (if needed) and open the bundled sample vault. */
  openSampleVault(): Promise<VaultInfo>;
  /** Custom CSS snippets from the open vault's `.orchid/snippets/*.css`. */
  vaultSnippets(): Promise<CssSnippet[]>;
  importSnippet(root: string, name: string, css: string): Promise<void>;
  /** Detect installed external tools and basic system info. */
  diagnosticsReport(): Promise<DiagnosticsReport>;
  closeVault(): Promise<void>;
  currentVault(): Promise<VaultInfo | null>;
  recentVaults(): Promise<VaultInfo[]>;
  forgetVault(path: string): Promise<void>;
  /** The note an `orchid://open?path=…` link from another app last asked
   *  for, once: the vault to show it in and its path there. Rejects
   *  (`invalidPath`, `notFound`) if the link can't be opened. */
  takeOpenRequest(): Promise<OpenRequest | null>;
  /** A link asked for a note (`takeOpenRequest` has it); resolves with an unsubscribe function. */
  onOpenRequested(listener: () => void): Promise<() => void>;
  isReady(): Promise<boolean>;
  tree(): Promise<TreeEntry[]>;
  /** Direct hidden entries in `dir` (`""` = vault root), or all direct entries
   *  when `dir` is itself a hidden folder. */
  listHidden?(dir: string): Promise<TreeEntry[]>;
  readNoteLines?(path: string, line: number, limit?: number): Promise<string>;
  reformatOutputs?(note: string, changes: { at: number; language: string; code: string; out: string }[]): Promise<void>;
  readNote(path: string): Promise<NoteContent>;
  noteHashes?(paths: string[]): Promise<(string | null)[]>;
  bibliographyKeys?(path: string): Promise<string[]>;
  writeNote(path: string, text: string, baseHash: string): Promise<WriteOutcome>;
  /** Like `writeNote`, attempting an atomic 3-way merge in Rust against `baseText` on conflict. */
  writeNoteMerged(path: string, text: string, baseHash: string, baseText: string): Promise<MergeWriteOutcome>;
  /** Indexed headings of `path` from SQLite, without reading disk. */
  headingsOf?(path: string): Promise<Heading[]>;
  /** Notes mentioning `path`'s title or aliases without already linking to it. */
  unlinkedMentions(path: string, limit?: number): Promise<SearchHit[]>;
  createNote(path: string, text: string): Promise<string>;
  createFolder(path: string): Promise<void>;
  /** The settings of the folder's `language` environment, whether or not
   *  there is one yet. */
  folderEnvSettings(path: string, language: string): Promise<FolderEnv>;
  setupFolderEnv(path: string, language: string, version: string, packages: string): Promise<void>;
  /** Save bytes (a pasted or dropped file) as a new file at `path`, creating
   *  missing folders. A taken name becomes `name 1.ext`, `name 2.ext`, …
   *  (never overwritten). Resolves with the path used. */
  createAttachment(path: string, bytes: Uint8Array): Promise<string>;
  /** Replace the bytes of the existing file at `path` (a PDF saved with
   *  new highlights). If its first `kept` bytes are the file's as it was
   *  opened (a PDF saved incrementally), only the rest need be sent. */
  replaceFile(path: string, bytes: Uint8Array, kept?: number): Promise<void>;
  /** Copy a file or folder from outside the vault (absolute `src`, e.g. a
   *  Finder drop) into folder `destDir` ("" = vault root), numbered like
   *  `createAttachment` if the name is taken. A folder comes with its
   *  contents, less hidden files and symlinks. */
  importFile(src: string, destDir: string): Promise<Imported>;
  deletePath(path: string): Promise<void>;
  trashRemovedImages?(): Promise<void>;
  folderLock(path: string, locked?: boolean): Promise<boolean>;
  checkDeletePaths(paths: string[]): Promise<void>;
  /** What's in the vault's trash, newest first (kept a week, then deleted). */
  trash(): Promise<Trashed[]>;
  trashedText(id: string): Promise<string>;
  /** What's in a trashed folder, at the paths it had: depth first, folders
   *  before files at each level. */
  trashedFolder(id: string): Promise<TreeEntry[]>;
  /** Put a trashed file or folder back where it was (`name 1.ext`, … if
   *  that's taken). Returns the path it's at. */
  restoreTrashed(id: string): Promise<string>;
  deleteTrashed(id: string): Promise<void>;
  emptyTrash(): Promise<void>;
  renamePath(from: string, to: string, updateLinks: boolean): Promise<RenameReport>;
  quickSwitch(query: string, limit: number): Promise<SwitchMatch[]>;
  /** Calls `onHit` per hit as they stream in; resolves with the hit count.
   *  `#tag`, `tag:tag` or `tag:#tag` keeps only notes with that tag or one
   *  nested under it (any case); a query may be tags alone.
   *  With `exact`, the notes' text is scanned with its options instead,
   *  notes with most matches first. */
  search(query: string, limit: number, onHit: (hit: SearchHit) => void, exact?: ExactSearch): Promise<number>;
  /** Where a link's `target` as written in `from` points: any `#subpath`
   *  included, a Markdown href still percent-encoded (the core splits it;
   *  no file part means `from`). `markdown` for `[t](path)` links, as opposed
   *  to wikilinks; see `relativeFirst` for which are looked up beside `from`
   *  first. */
  resolveLink(from: string, target: string, markdown?: boolean): Promise<ResolvedLink | null>;
  /** The files `path`'s links and embeds point at, each once (as indexed:
   *  saved text). */
  linksFrom(path: string): Promise<string[]>;
  /** The notes that link to or embed `path`, each once. */
  linkedFrom(path: string): Promise<string[]>;
  /** As `linkedFrom`, each note with the sentences its links are in (the
   *  links marked), as search hits. */
  linkContexts(path: string): Promise<SearchHit[]>;
  /** The headings and callout titles that have every word of `query`, best first. */
  headingsMatching(query: string, limit: number): Promise<HeadingMatch[]>;
  /** How many `- [ ] …` tasks the notes have. */
  openTasks(): Promise<number>;
  /** How much an exact search matches in all, the notes in `skip` aside. */
  countMatches(query: string, exact: ExactSearch, skip: string[]): Promise<MatchCount>;
  /** Replace what an exact search finds in the notes as saved, or in the note
   *  `only`; never in those in `skip`. `$1` stands for a regex's group. */
  replaceMatches(query: string, exact: ExactSearch, replacement: string, only: string | null, skip: string[]): Promise<ReplaceReport>;
  /** A note's (or drawing's) earlier versions, newest first; not one the same as the file now. */
  noteHistory(path: string): Promise<NoteVersion[]>;
  noteVersion(path: string, id: string): Promise<string>;
  /** Keep the note's text as a version of its own: the next save starts
   *  another, so what replaces it (a restore, a lint) can be undone. */
  keepNoteVersion(path: string): Promise<void>;
  /** Keep `text`, which couldn't be saved to the note, as one of its versions. */
  keepNoteText(path: string, text: string): Promise<void>;
  /** Keep the whole vault as it is now, as checkpoint `key` (a copilot turn starts). */
  checkpointTake(key: string): Promise<void>;
  /** The copilot turn of checkpoint `key` ended: the files it changed. */
  checkpointClose(key: string): Promise<string[]>;
  /** Put back what the turn of checkpoint `key` changed, but files changed
   *  since; files it made are listed (`created`) for the caller to trash.
   *  Only files in `paths` when given. */
  checkpointRevert(key: string, paths?: string[]): Promise<Reverted>;
  /** Each file the copilot turn of checkpoint `key` changed, before and after
   *  (null: it wasn't there; both null: not text). */
  checkpointDiff(key: string, paths?: string[]): Promise<TurnFile[]>;
  /** A file of one of the copilot's skills (`~/.config/devin/skills`,
   *  `~/.agents/skills`), which are outside the vault. */
  skillList(): Promise<string[]>;
  skillRead(path: string): Promise<string>;
  /** Every tag in the vault (no `#`), most used first. */
  tags(): Promise<TagCount[]>;
  /** Show `path` (a file or folder) selected in Finder. */
  revealPath(path: string): Promise<void>;
  /** Open a preview in the default web browser: an HTML or SVG file in the
   *  vault, a Typst or LaTeX file's pages (raw PDF bytes), or a rendered video
   *  or picture (a path on disk, from a run). */
  openInBrowser(target: BrowserTarget): Promise<void>;
  /** Links and embeds whose target doesn't exist, and the images, PDFs,
   *  audio and video nothing links to, embeds or names. */
  linkHealth(): Promise<LinkHealth>;
  /** `linkHealth().deadLinks` alone, without looking for unused images. */
  deadLinks(): Promise<DeadLink[]>;
  /** Subscribe to batched vault changes; resolves with an unsubscribe function. */
  onVaultEvent(listener: (events: VaultEvent[]) => void): Promise<() => void>;
  /** URL an `<img>` can load for a vault-relative file. */
  assetUrl(path: string): string;
  /** URL a frame can load a vault HTML page from, with its relative links
   *  (CSS, scripts, images) resolving beside it. */
  pageUrl(path: string): string;
  /** URL a `<video>` or `<img>` can load for a file a run rendered (absolute). */
  mediaUrl(path: string): string;
  /** Run a source file in its folder, calling `onOutput` as output arrives;
   *  resolves when it ends. `runId` (unique per run) is what `stopRun` takes. */
  runFile(path: string, runId: number, onOutput: (output: RunOutput) => void, compile?: boolean): Promise<RunExit>;
  /** Whether Run file renders `path` as manim scenes rather than running it. */
  sceneFile(path: string): Promise<boolean>;
  /** The videos (or pictures) a ```manim block of `note` renders, cached by
   *  its source; rejects with what manim printed if it fails. */
  renderScene(note: string, code: string): Promise<Scene[]>;
  stopRun(runId: number): Promise<void>;
  /** Compile `text`, the Typst file `path` as the editor has it: its
   *  pages' keys and the PDF (none when the keys are `have`); no pages if it
   *  failed, and its errors. */
  typeset(path: string, text: string, have: string[], needPdf?: boolean): Promise<Typeset>;
  /** Which of the languages `among` (two-letter codes) `text` is in, if any. */
  identifyLanguage(text: string, among: string[]): Promise<string | null>;
  /** `text` translated, on this computer; `within` is the sentence
   *  it's a word of, if it's one. An empty `text` gets the languages loaded. */
  translate(from: string, to: string, text: string, within: string | null): Promise<Translation>;
  /** The languages `sayText` has a voice for: none where the page has voices. */
  spokenLanguages(): Promise<string[]>;
  /** `text`, in language `code`, said aloud: a WAV file. */
  sayText(code: string, text: string): Promise<ArrayBuffer>;
  /** A Typst file opened: the backend finds the fonts its preview will
   *  need, so the first preview is as quick as the rest. */
  prepareTypeset(): Promise<void>;
  /** A Lean file opened: Run file looks up its toolchain now. */
  prepareRun(path: string): Promise<void>;
  /** A Lean file as saved, in English by fixed rules; `stopRun` ends it. */
  leanInEnglish(path: string, runId: number): Promise<LeanReading>;
  /** What `leanInEnglish` last gave for `path`, or null if the file has
   *  changed since. */
  savedLeanEnglish(path: string): Promise<LeanReading | null>;
  /** `path`'s preview closed: the backend drops what it kept to compile it. */
  forgetTypeset(path: string): Promise<void>;
  /** Where the spot at `line` (1-based; LaTeX goes by it) or `offset`
   *  (UTF-16; Typst goes by it) of `path` shows on the pages last made;
   *  null when it shows nowhere. */
  typesetPlace(path: string, line: number, offset: number): Promise<PagePlace | null>;
  /** The spot in `path` that page `page` (1-based) of the pages last made
   *  shows at `(x, y)`, in points from its top-left corner. */
  typesetSpot(path: string, page: number, x: number, y: number): Promise<SourcePlace | null>;
  /** The HTML page `path`, as saved, printed to raw PDF bytes by headless
   *  Chrome, as the vault's CV script prints it. */
  printPage(path: string): Promise<Uint8Array>;
  /** Fence names that run as cells (Orchid's alias table). */
  cellLanguages(): Promise<string[]>;
  /** Run a code block of `note` in its session for the language (fresh if
   *  no kernel), calling `onOutput` as output arrives. `cellId` is unique per
   *  run; `stopCell` takes it. `ahead`: the code of cells queued behind it,
   *  whose packages install with its own, in one go. `answers`: lines its
   *  first `input()`s get without asking (a parked cell run again). `was`:
   *  the block's code when it last ran; a file its `%%writefile` wrote under
   *  another name is deleted. */
  runCell(note: string, language: string, code: string, cellId: number, onOutput: (output: CellOutput) => void, ahead?: string[], answers?: string[], was?: string, rustWarnings?: boolean): Promise<CellExit>;
  /** Run a batch of Rust cells in one IPC call; `null` marks cells that should
   *  fall back to streaming `runCell` (e.g. `evcxr`, `%%writefile`, or impure cells). */
  runRustBatch?(note: string, codes: string[], cellIds: number[]): Promise<(BatchCellResult | null)[]>;
  /** Stop a cell, running or still waiting. */
  stopCell(cellId: number): Promise<void>;
  /** The line a running cell asked for with `input()`. */
  answerInput(cellId: number, value: string): Promise<void>;
  /** Set a cell waiting for `input()` aside so the cells behind it run: it
   *  ends as "asking". False if it isn't asking. */
  parkCell(cellId: number): Promise<boolean>;
  /** Silently delete `names` from `note`'s live `language` session without
   *  starting a kernel or bumping execution counts (Python, R). */
  forgetVariables(note: string, language: string, names: string[]): Promise<void>;
  closeSessions(note: string): Promise<void>;
  /** Delete files a removed `%%writefile` cell wrote, unless a cell in `kept` still writes them. */
  dropWrittenFiles(note: string, language: string, code: string, kept?: string[]): Promise<void>;
  /** Start a note's kernel for a language before its first cell (nothing if
   *  it has no kernel or one is running). Resolves once it's ready (its
   *  name) or failed (null). */
  warmSession(note: string, language: string): Promise<string | null>;
  /** Compile a Rust program cell before it's run, running none of it. */
  buildAhead(note: string, language: string, code: string): Promise<void>;
  /** What could finish the word at character `cursor` of `code`, from the
   *  kernel `note`'s cells in `language` run in: its matches, replacing
   *  characters `from` to `to`. Null with no kernel yet, or a busy one. */
  completeCode(note: string, language: string, code: string, cursor: number, variables: boolean): Promise<KernelCompletions | null>;
  /** What the function `callee` (a dotted name) takes, from the kernel
   *  `note`'s cells in `language` run in. Null with no kernel yet, a busy
   *  one, or a name that isn't a function. */
  codeArguments(note: string, language: string, callee: string): Promise<KernelArgument[] | null>;
  /** End a note's warmed kernels that no cell has run in. */
  coolSessions(note: string): Promise<void>;
  /** A note or folder was renamed: its sessions follow. */
  renameSessions(from: string, to: string): Promise<void>;
  /** What each cell (code in `language`) defines and uses, in order; null
   *  for a language Orchid can't analyse. */
  analyzeCells(language: string, codes: string[]): Promise<(Symbols | null)[]>;
  /** `code` (in `language`: a fence name or a source file's extension)
   *  formatted by its formatter, with the config found from `path`'s
   *  folder; null for a language Orchid can't format. Rejects when the
   *  formatter fails (often, the code doesn't parse). A `cell` is a note's
   *  code block. Unless `wait`, a formatter not installed yet rejects and
   *  is installed meanwhile. */
  formatCode(path: string, language: string, code: string, cell: boolean, wait?: boolean): Promise<string | null>;
  /** Each of `codes`, the note at `path`'s cells in `language`, as
   *  `formatCode` formats a cell: `Ok` with the code (null for a language
   *  Orchid can't format), or `Err` with why it couldn't be. */
  formatCells(path: string, language: string, codes: string[], wait?: boolean): Promise<Formatted[]>;
  /** Independent cells from one folder. Null requests normal per-note formatting. */
  formatFolderBatch?(path: string, language: string, codes: string[]): Promise<Formatted[] | null>;
  /** The formatters' config files (`ruff.toml`, `.clang-format`, …) found
   *  from `path`'s folder up, as they are now: it reads differently once one
   *  is added, edited or removed, so what was formatted before is again. */
  formatConfig(path: string): Promise<string>;
  /** A notebook's outputs as `saveOutputs` last kept them, if any. */
  loadOutputs(note: string, snapshot?: boolean): Promise<string | null>;
  /** Commit a cell patch. A null result requests a full snapshot after a stale revision. */
  saveOutputs(note: string, json: string): Promise<string | null>;
  parseJupyter(json: string): Promise<JupyterNotebook>;
  /** Create a notebook, returning a warning if its outputs could not be cached. */
  importJupyter(path: string, json: string): Promise<string | null>;
  /** Write a new .ipynb with the editor's current text and outputs. */
  exportJupyter(path: string, text: string, language: string, outputs: readonly ExportedOutputs[]): Promise<void>;
  plutoToOrchid(text: string): Promise<string>;
  orchidToPluto(text: string): Promise<string>;
  /** The MCP server (a command) giving this window's agent Orchid's tools. */
  copilotTools(): Promise<CopilotToolsCommand>;
  /** The agent called one of Orchid's tools; `copilotToolReply` answers it. */
  onCopilotTool(listener: (call: CopilotToolCall) => void): Promise<() => void>;
  copilotToolReply(id: number, text: string, isError: boolean, images?: { data: string; mimeType: string }[]): Promise<void>;
  /** The language server for the source file at `path`, if its language
   *  has one: which, and the project folder it works in. With `cells` (a
   *  fence language, `python`), for the note's code blocks in it; null for
   *  one without a server. */
  lspServer(path: string, cells?: string): Promise<LspServer | null>;
  /** The docs, as Markdown, of a Rust built-in type or keyword, from the
   *  toolchain's source; null for any other word, or without it. */
  rustWordDocs(word: string): Promise<string | null>;
  /** Start language server `server` in `root` (installing it first if
   *  Orchid can). Each message it sends (JSON-RPC, no header) goes to
   *  `onMessage`; resolves when it ends. `serverId` (unique per start) is
   *  what `lspSend` takes. */
  lspStart(serverId: number, server: string, root: string, onMessage: (message: string) => void): Promise<LspExit>;
  lspSend(serverId: number, message: string): Promise<void>;
  lspSendBatch?(serverId: number, messages: string[]): Promise<void>;
  lspStop(serverId: number): Promise<void>;
  /** Start the copilot's agent: `program` (looked up on the login shell's
   *  PATH) with `args` and extra `env`, in the vault folder. ACP stdout bursts
   *  are parsed in Rust into coalesced `AgentEvent` batches sent to `onEvents`;
   *  resolves when it ends. `agentId` (unique per start) is what `agentRequest`,
   *  `agentNotify`, `agentReply`, and `stopAgent` take.
   *  `files` (name, text) are written to the app's cache first; `{files}` in
   *  `args` names their folder. */
  startAgent(agentId: number, program: string, args: string[], env: [string, string][], files: [string, string][], onEvents: (events: AgentEvent[]) => void): Promise<AgentExit>;
  /** Send an ACP JSON-RPC request to the agent and await its result (rejects with `RpcFailure` on JSON-RPC error). */
  agentRequest<T = unknown>(agentId: number, method: string, params: unknown): Promise<T>;
  agentNotify(agentId: number, method: string, params: unknown): Promise<void>;
  /** Reply to an incoming ACP request (`AgentEvent` with `kind: "request"`). */
  agentReply(agentId: number, id: number | string, result: unknown, error?: AcpRpcError): Promise<void>;
  stopAgent(agentId: number): Promise<void>;
  /** Whether nothing the agent started (a command left running) would end with it. */
  agentIdle(agentId: number): Promise<boolean>;
  /** The open vault's saved copilot chats, each one's `meta` as saved (kept
   *  with the app, never in the vault). */
  chatsList(): Promise<unknown[]>;
  chatLoad(id: string): Promise<string>;
  /** Save a chat whole (JSON with a `meta` field); `id` is letters, digits, `-` and `_`. */
  chatSave(id: string, chat: string): Promise<void>;
  chatDelete(id: string): Promise<void>;
  /** Ids of saved chats matching all words of `query` (searched directly in Rust). */
  chatSearch?(query: string): Promise<string[]>;
  /** Rewrite `meta.notes` across saved chats on rename/move (excluding `skipIds`), in Rust. */
  chatRenameNotes?(from: string, to: string, skipIds: string[]): Promise<number>;
  /** Extract a 1-based inclusive page range `[from, to]` of a PDF in Rust. */
  pdfReadPages(path: string, from: number, to: number): Promise<PdfPagesResult>;
  /** Extract all pages of a PDF as `[Page N]` blocks in Rust. */
  pdfExtractText(path: string): Promise<string>;
  pdfContext(path: string, inline: boolean, limit: number): Promise<PdfContext>;
  pdfContextRead(path: string, range: { page?: number; line?: number; limit?: number }): Promise<string>;
  /** A PDF's outline (bookmarks), flattened in order, read natively; null
   *  where that isn't possible (read it with pdf.js then). */
  pdfOutline(path: string): Promise<PdfOutlineEntry[] | null>;
  /** A PDF's annotations as the copilot lists them, read natively; null
   *  where that isn't possible (read them with pdf.js then). */
  pdfAnnotations(path: string): Promise<PdfAnnotationEntry[] | null>;
  /** Each page's size as shown (PDF units), to draw its pages natively; null
   *  where they can't be. Absent where nothing draws natively. */
  pdfPageSizes?(path: string): Promise<PdfPageSize[] | null>;
  /** Page `page` (1-based) drawn `width` pixels wide, as PNG; null where it
   *  can't be. */
  pdfPageImage?(path: string, page: number, width: number): Promise<Uint8Array | null>;
  /** Open a PDF for exact byte-range reads (bypasses `asset://` range limits and HTTP cache). */
  pdfOpenRange?(path: string, chunkSize: number): Promise<{ length: number; initialData: Uint8Array }>;
  /** Read exact bytes `[begin, end)` from a vault PDF. */
  pdfReadRange?(path: string, begin: number, end: number): Promise<Uint8Array>;
  /** The Typst/LaTeX preview's pages `keys` (`Typeset.pages`), each one's
   *  size as shown (null for one no longer kept); null where they can't be
   *  drawn natively (pdf.js draws them then). */
  typesetPageSizes?(keys: string[]): Promise<(PdfPageSize | null)[] | null>;
  /** The preview's page `key` drawn `width` pixels wide, as PNG; null if it
   *  can't be. */
  typesetPageImage?(key: string, width: number): Promise<Uint8Array | null>;
  /** The preview's page `key`'s text in runs, to select over its image. */
  typesetPageText?(key: string): Promise<PdfTextRun[] | null>;
  /** The vault path of a vault file's URL (`assetUrl`), or null. */
  vaultPathOf?(url: string): string | null;
  /** Save the text of the PDF at `path` for the agent to read (kept with
   *  the app, never in the vault); resolves with the file's absolute path. */
  pdfTextSave(path: string, text: string): Promise<string>;
  /** Save an image pasted into the copilot's message box, kept with the app
   *  (never in the vault); resolves to its absolute path. */
  pastedImageSave(ext: string, bytes: Uint8Array): Promise<string>;
  /** Open a web or mail link in the default app. */
  openExternal(url: string): Promise<void>;
  /** Live websites in Web Viewer tabs; absent where there are no native webviews. */
  liveWeb?: LiveWeb;
  /** An open Web Viewer tab's address, title and rendered text (for the copilot). */
  websiteText(path: string): Promise<{ url: string; title: string; text: string }>;
  /** Load `url` in a hidden webview, run Orchid Clipper, localize images,
   *  format code blocks, and save the note into `folder`; returns its vault path. */
  websiteClipUrl(folder: string, url: string): Promise<string>;
  /** Post-process Orchid Clipper Markdown (localize images, format code blocks)
   *  and save the note into `folder`; returns its vault path. */
  websiteClipSave(folder: string, title: string, markdown: string): Promise<string>;
  /** The user asked to quit or closed the window; the UI saves, then calls `exitApp` or `cancelQuit`. */
  onQuitRequested(listener: () => void): Promise<() => void>;
  exitApp(): Promise<void>;
  cancelQuit(): Promise<void>;
  /** Paste into whatever has focus, the clipboard's text without its formatting. */
  pastePlain(): Promise<void>;
  /** Clipboard HTML as the Markdown to paste; null to paste its plain text. */
  richPaste(html: string): Promise<string | null>;
  /** Save the figures `keys` of Aster's page cache as new files at `path`,
   *  numbered; the path each saved one went to. */
  pasteAsterFigures(path: string, keys: string[]): Promise<Record<string, string>>;
  /** Clean up `text`, the textbook at `path`, without changing the file. */
  textbookPreview(path: string, text: string, removeOutputs: boolean): Promise<TextbookPreview>;
  /** Open another window showing `path` ("": an empty tab); resolves to its label. */
  openWindow(path: string, place?: WindowPlace): Promise<string>;
  /** Put window `label`'s top-left corner at `at`: it follows a tab being dragged out. */
  moveWindow(label: string, at: ScreenPoint): Promise<void>;
  /** Bring window `label` forward: the tab dragged out into it was let go. */
  focusWindow(label: string): Promise<void>;
  /** Close window `label` without saving: the tab dragged out into it came back. */
  discardWindow(label: string): Promise<void>;
  /** This window (not the main one) is being closed; the UI saves, then calls `closeWindow` or `cancelQuit`. */
  onCloseRequested(listener: () => void): Promise<() => void>;
  closeWindow(): Promise<void>;
  /** Close every window but the main one, each saving first; false if one stayed open. */
  closeOtherWindows(): Promise<boolean>;
  /** Whether the open vault's folder is still there. */
  vaultAvailable(): Promise<boolean>;
  rescan(): Promise<void>;
  /** Zoom the whole window's content (1 = actual size). */
  setZoom(factor: number): Promise<void>;
  /** Put the window's traffic lights `x` in and `y` down (points), centred
   *  in the title strip (`trafficLights.ts`). */
  setTrafficLights(x: number, y: number): Promise<void>;
  /** Whether this window is in full screen: now, then as it changes (macOS;
   *  never called elsewhere). Resolves with an unsubscribe function. */
  onFullscreen(listener: (on: boolean) => void): Promise<() => void>;
  /** Called with true once Orchid has been in the background for minutes,
   *  with false when it's back in front after that (macOS; never called
   *  elsewhere). Resolves with an unsubscribe function. */
  onBackground(listener: (on: boolean) => void): Promise<() => void>;
  /** Bounce the Dock icon until Orchid is brought to the front. */
  requestAttention(): Promise<void>;
  setWindowTitle(title: string): Promise<void>;
  setWindowBg?(rgb: [number, number, number]): Promise<void>;
  /** Install deferred native menu & secondary plugins after first paint. */
  finishStartup?(): Promise<void>;
  /** The native menu's shortcuts, by item id: an accelerator
   *  ("CmdOrCtrl+Shift+C"), or "" for none. Ids not in the menu are skipped. */
  setShortcuts(accelerators: Record<string, string>): Promise<void>;
  /** The native menu's items greyed out (`enabled` false) or ticked
   *  (`checked`), by item id. Ids not in the menu are skipped. */
  setMenuState(states: Record<string, { enabled: boolean; checked?: boolean }>): Promise<void>;
  /** The open vault's remembered state as files (`vaultState.ts`): its
   *  `.orchid/` folder's and this machine's, by name; null with no vault. */
  vaultState(): Promise<VaultStateFiles | null>;
  /** Download a newer release and put it in place, to run from the next
   *  launch; its version, or null if there was none. */
  installUpdate(): Promise<string | null>;
  restart(): Promise<void>;
  /** Keep `text` as `scope`'s `name` for the vault at `root` (skipped if
   *  that vault is no longer open). With `seen`, what the file held when last
   *  known ("" for no file): if it holds something else now, nothing is
   *  written and that comes back; null once written. */
  writeVaultState(root: string, scope: StateScope, name: string, text: string, seen?: string): Promise<string | null>;
  /** Start the window's shell in the vault's folder `dir` ("" for the vault's own, or
   *  the vault's if `dir` has gone) in a `cols` × `rows` terminal,
   *  ending the one already running. What it prints goes to `onOutput`; when
   *  it ends, its exit code (null if unknown) to `onExit`. */
  terminalOpen(dir: string, cols: number, rows: number, onOutput: (data: Uint8Array) => void, onExit: (code: number | null) => void): Promise<void>;
  terminalWrite(data: string): Promise<void>;
  terminalResize(cols: number, rows: number): Promise<void>;
  /** The user's own terminal's colours and font (Ghostty's), as far as it says. */
  terminalTheme(): Promise<TerminalTheme>;
  /** Files dropped on the window from Finder: absolute paths, and where
   *  (points from the top left of the window, which are CSS pixels until
   *  the page is zoomed). Resolves with an unsubscribe function. */
  onFileDrop(listener: (paths: string[], at: { x: number; y: number }) => void): Promise<() => void>;
  /** Files from Finder are being dragged over the window at `at` (points,
   *  as `onFileDrop`); null once they leave or are dropped. */
  onFileDragOver(listener: (at: { x: number; y: number } | null) => void): Promise<() => void>;
  /** Native menu selections (by item id); resolves with an unsubscribe function. */
  onMenu(listener: (id: string) => void): Promise<() => void>;
  /** Open a Parquet or CSV/TSV file in the Rust table engine; returns column stats and initial rows. */
  tableOpen(path: string): Promise<TableMeta>;
  tableWindow(path: string, offset: number, limit: number, sortCol: number | null, descending: boolean): Promise<TableWindow>;
  /** Format a rectangular selection (inclusive displayed rows, -1 = header) as TSV. */
  tableCopyRange(path: string, rowStart: number, rowEnd: number, colStart: number, colEnd: number, sortCol: number | null, descending: boolean): Promise<string>;
  /** Apply a byte-preserving edit to a CSV/TSV file on disk and return updated metadata. */
  tableEditCsv(path: string, edit: CsvEdit): Promise<TableMeta>;
}

/** What a preview's Open in browser opens (`Backend.openInBrowser`). */
export type BrowserTarget = { page: string } | { path: string; pdf: Uint8Array } | { media: string };
