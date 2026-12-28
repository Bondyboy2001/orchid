// The app's actions, tying the backend to the vault, workspace and documents.
import { type Backend, detailOf, isBackendError, type Replaced, type ScreenPoint, type VaultEvent, type VaultInfo } from "./ipc";
import { DAILY_TEMPLATE, dailyPath } from "./daily";
import { starter } from "./sourceKinds";
import { CustomIcons } from "./state/customIcons.svelte";
import { LockedFiles } from "./state/lockedFiles.svelte";
import { PdfPlaces } from "./state/pdfPlaces";
import { errorList, TypesetResults } from "./state/typesetResults";
import type { AgentTools } from "./agent/agentTools";
import type { VaultFormatter } from "./formatVault";
import { PageErrors, pageErrorList } from "./pageErrors";
import { RecentFiles, RecentList } from "./state/recentFiles.svelte";
import { EnglishShown } from "./state/english.svelte";
import { TextPlaces } from "./state/textPlaces";
import { Settings, type SettingsValues } from "./state/settings.svelte";
import { Hotkeys, isReserved, shownLabel } from "./state/hotkeys.svelte";
import { editorFor } from "./editor/active";
import { clearCachedEditorState, editorBundle } from "./editor/loader";
import { languageServer, resetLoadedLanguageServers } from "./editor/lspLoader";
import type { EditorView } from "@codemirror/view";
import { pdfNavFor } from "./state/pdfNav.svelte";
import { headingPage } from "./pdf/place";
import { useNativePdf } from "./pdf/native";
import { tableFor } from "./state/tables";
import { discardPdfs, flushPdfs, pdfFor } from "./state/pdfPanes";
import { linkFileText, linkFileUrl, webUrl } from "./website/link";
import { websiteFor } from "./website/sites";
import type { LinkHover, LinkTarget } from "./editor/links";
import { Documents } from "./state/documents.svelte";
import { VaultStore } from "./state/vault.svelte";
import { SvelteMap } from "svelte/reactivity";
import { errorMessage } from "./primitives/errorMessage";
import {
  ATTACHMENTS, COPILOT_PATH, copilotTabId, copilotTabPath, displayName, extensionOf, fileName, fold, inFolder, isCopilotTab, isHiddenPdfPath, isHtml, isImage, isJupyter, isLanguage, isWriting, isLean, isMarkdown, isMarkdownBook,
  isNote, isPage, isTerminal, isVirtualTab, isNotebook, isPdf, isSource, isText, isVersioned, numbered, outermost,
  parentOf, renamedName, siteName, stem, titleAbove, under, isTypeset, isUntitled, isWebLink, isWebTab, showsWebsite, webTabNumber, webTabPath, withoutExtension, withScheme,
} from "./paths";
import { missingNotePath } from "./state/resolver";
import { copilotChatKey, defaultStorage, type KeyValueStore, type PathStore, readObject, vaultKey, type VaultStateName, writeJson } from "./storage";
import { saveStartupTabs, saveStartupTheme, type StartupTab, startupTabs } from "./startup";
import { preloadViewer, shownMode } from "./views";
import type { FindAction } from "./editor/activeActions";
import { VaultStateStore } from "./vaultState";
import { applySnippets } from "./snippets";
import { otherWindow, type OtherWindow } from "./window";
import { type ViewMode, Workspace, type WorkspaceSnapshot } from "./state/workspace.svelte";
import type { Command } from "./state/palette.svelte";
import { SearchPanel } from "./state/panels.svelte";
import { followedImagePath, imageExtension, linkFor, noteImagePath, pdfPageLink } from "./attachments";
import { Runs } from "./state/runs.svelte";
import { Sidebar } from "./state/sidebar.svelte";
import type { Copilot } from "./state/copilot.svelte";
import type { Languages } from "./state/languages.svelte";
import type { CopilotHub } from "./state/copilotHub";
import type { CodeSnippet } from "./state/copilotHelpers";
import type { CodeAsk } from "./state/copilotHelpers";
import { type CopilotMode, CopilotPlace } from "./state/copilotPlace.svelte";
import { Notebooks } from "./state/notebooks.svelte";
import { canCompile, runKind } from "./notebook/run";
import { exerciseAppend, languageChanges, notebookLanguage, notebookTemplate } from "./notebook/notebook";
import { applyChanges } from "./textChange";
import { frontmatterEnd } from "./noteText";
import { setPageZoom } from "./pageZoom";
import { saveStartupSnapshot } from "./startupSnapshot";
import { codeSizeFor, DEFAULT_FONTS, FONT_KIND_LIST, FONT_SIZES, isFontId, isFontSize, type FontId, type FontKind } from "./fonts/fonts";
import { DEFAULT_SYSTEM_THEMES, DEFAULT_THEME, fontKey, isDark, isThemeId, sizeKey, type SystemThemes, type ThemeId } from "./themes";
import { MAC } from "./platform";
import { OPEN_TASKS_QUERY } from "./openTasks";
import {
  canStepZoom, checkNames, cleanName, commandById, type CommandDef, type CommandId, COMMANDS, type ConfirmQuestion, copilotFocused,
  DEFAULT_SHORTCUTS, DEFAULT_ZOOM_KEY, exportsPdf,
  holdPdfsForDrag, LAYOUT_KEY, LEFT_TABS, MATCH_SYSTEM_KEY, type LeftTab, type MenuItemState,
  type NoticeAction, MIN_PANES, nameProblem, RECENT_COMMANDS, RECENT_COMMANDS_KEY,
  snapZoom, steppedZoom, taken, systemThemeKey, THEME_KEY, type UiState, UPDATE_CHECK_MS, validZoom, ZOOM_KEY,
} from "./appCommands";


const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-GB")} ${n === 1 ? one : many}`;

const defaultSizes = (): Record<FontKind, number> => ({ interface: FONT_SIZES.interface.default, file: FONT_SIZES.file.default, code: FONT_SIZES.code.default });

export class Orchid {
  readonly backend: Backend;
  readonly vault: VaultStore;
  workspace = $state(new Workspace(() => this.#defaultView(), (p) => this.locked.has(p)));
  docs: Documents;
  recent = $state<VaultInfo[]>([]);
  ui = $state<UiState>({
    overlay: null, notice: null, editTitle: null, confirm: null, viewImage: null, linkPreview: null, fileDrag: null, tabDrop: null, splitDrop: null, nameNew: null, showInFiles: null,
  });
  /** The files other than notes that last changed on disk, and how many
   *  such changes there have been: an HTML page's preview draws again when
   *  one it may link to does. */
  changedFiles = $state<{ paths: string[]; seq: number }>({ paths: [], seq: 0 });
  /** The window's width in CSS pixels. */
  viewport = $state(globalThis.innerWidth ?? Infinity);
  /** Files, search, outline, recent files and a PDF's annotations. */
  readonly left = new Sidebar<LeftTab>("left", LEFT_TABS, { open: true, width: 260, tab: "files" }, {
    min: 180,
    max: 600,
    changed: () => this.#saveLayout(),
    resizing: holdPdfsForDrag,
    room: (): number => this.viewport - MIN_PANES - (this.copilotPlace.docked ? this.copilotPlace.sidebar.minWidth : 0),
  });
  /** Where the copilot shows, and whether it does. */
  readonly copilotPlace = new CopilotPlace(
    new Sidebar<"copilot">("right", ["copilot"], { open: false, width: 380, tab: "copilot" }, {
      min: 280,
      max: 760,
      changed: () => this.#saveLayout(),
      resizing: holdPdfsForDrag,
      room: (): number => this.viewport - MIN_PANES - (this.left.open ? this.left.shownWidth : 0),
    }),
    () => this.workspace,
    () => this.#saveLayout(),
  );
  /** Last explicit preview trigger `{ path, at }`, to deduplicate the immediate
   *  filesystem watcher echo right after an agent write. */
  #lastPreviewed: { path: string; at: number } | null = null;
  /** The primary agent chat (loaded on demand so startup stays light). */
  copilot = $state<Copilot | null>(null);
  /** Additional concurrent Copilot instances opened as workspace tabs, keyed by tab path (`\0copilot/<id>`). */
  copilots = new SvelteMap<string, Copilot>();
  /** The languages being learned (loaded once a file or note needs them). */
  languages = $state<Languages | null>(null);
  #copilotHub: CopilotHub | null = null;
  #copilotLoading = new Map<string, Promise<Copilot>>();
  #nextCopilotTab = 1;
  #pdfText?: (path: string) => Promise<string>;
  /** What each Typst or LaTeX preview last made of its file. */
  readonly typeset = new TypesetResults();
  /** The runtime errors of each HTML page drawn beside its editor. */
  readonly pageErrors = new PageErrors();
  /** The vault search (kept here so it survives switching sidebar tabs). */
  search: SearchPanel;
  /** Run file output panels and page previews. */
  runs: Runs;
  /** Notebook cell outputs and the runs that fill them. */
  notebooks: Notebooks;
  /** Page zoom (⌘+ / ⌘− / ⌘0): the whole window, as Obsidian's; the same
   *  for every vault. */
  zoom = $state(1);
  /** The zoom ⌘0 and Reset go back to (Settings → Default zoom). */
  defaultZoom = $state(1);
  /** Ids of the commands last run from the palette, most recent first. */
  readonly recentCommands: RecentList;
  /** Shortcuts changed in Settings. */
  readonly hotkeys: Hotkeys;
  /** The theme ("Change theme"), the same for every vault. */
  theme = $state<ThemeId>(DEFAULT_THEME);
  /** Whether the theme follows macOS's light and dark looks, and the one for each. */
  matchSystem = $state(false);
  systemThemes = $state<SystemThemes>({ ...DEFAULT_SYSTEM_THEMES });
  #systemDark = typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches;
  /** Interface, text and code fonts ("Change … font"), the theme's, the same for every vault. */
  fonts = $state<Record<FontKind, FontId>>({ ...DEFAULT_FONTS });
  /** Their sizes in px (Settings' sliders), the theme's, the same for every vault. */
  fontSizes = $state<Record<FontKind, number>>(defaultSizes());
  /** Daily-note and editor settings of the open vault. */
  settings = $state(Settings.load(null, ""));
  /** Icons chosen for files and folders in the tree, for the open vault. */
  icons = $state(CustomIcons.load(null, ""));
  /** Notes locked in reading view, for the open vault. */
  locked = $state(LockedFiles.load(null, ""));
  /** The files shown lately in the open vault, newest first. */
  recentFiles = $state(RecentFiles.load(null, ""));
  /** Where each PDF was being read. */
  pdfPlaces = PdfPlaces.load(null, "");
  /** Open virtual Web Viewer tabs (`\0web/<id>` -> `{ url, title }`). */
  webTabs = new SvelteMap<string, { url: string; title: string }>();
  #nextWebTab = 1;
  #webTabsTimer: ReturnType<typeof setTimeout> | null = null;
  /** Where each note or source file was left. */
  textPlaces = TextPlaces.load(null, "");
  englishShown = EnglishShown.load(null, "");
  #now: () => Date;
  #noticeSeq = 0;
  #titleSeq = 0;
  #autosaveMs: number;
  /** The WebView's storage, with the open vault's own keys kept in files too. */
  readonly storage: VaultStateStore;
  /** False from a vault switch until its saved tabs are restored, so an early
   *  save (the UI saves from an effect) can't overwrite them with nothing. */
  #restored = $state(false);
  /** Set in a window other than the main one: it opened with this file, and
   *  leaves the vault, links and the saved tabs to the main window. */
  #other: OtherWindow | null;

  constructor(
    backend: Backend,
    {
      autosaveMs = 500,
      storage,
      now = () => new Date(),
      pdfText,
      window = otherWindow,
    }: {
      autosaveMs?: number;
      storage?: KeyValueStore;
      now?: () => Date;
      /** The text of a PDF (pdf.js's by default; tests have no pdf.js). */
      pdfText?: (path: string) => Promise<string>;
      window?: OtherWindow | null;
    } = {},
  ) {
    this.backend = backend;
    useNativePdf(backend);
    this.#other = window;
    this.#now = now;
    this.#autosaveMs = autosaveMs;
    this.storage = new VaultStateStore(backend, storage ?? defaultStorage());
    this.storage.onNews = (names) => this.#readAgain(names);
    this.recentCommands = new RecentList(this.storage, RECENT_COMMANDS_KEY, RECENT_COMMANDS);
    this.hotkeys = new Hotkeys(this.storage);
    this.vault = new VaultStore(backend);
    this.docs = this.#newDocuments();
    this.search = $state(new SearchPanel(backend));
    this.runs = $state(new Runs(backend));
    this.notebooks = new Notebooks(backend, {
      rustWarnings: () => this.settings.values.rustWarnings,
      onSaveError: (path, message) => this.notify(`Couldn't keep the outputs of ${displayName(path)}: ${message}`),
    });
    this.#pdfText = pdfText;
    this.#loadLayout();
    // While the vault folder is missing nothing may be written: pause saves
    // (edits stay in memory) and save them once it is back.
    this.vault.onAvailability = (available) => {
      if (available) void this.docs.resume();
      else this.docs.pause();
    };
  }

  /** All live Copilot instances in this window (primary + extra tabs). */
  #allCopilots(): Copilot[] {
    return [...(this.copilot ? [this.copilot] : []), ...this.copilots.values()];
  }

  /** Orchid has been in the background a while: stop the agents not working. */
  restCopilots() {
    for (const c of this.#allCopilots()) void c.rest();
  }

  /** The Copilot instance for a tab path (or the primary Copilot for `COPILOT_PATH` / omitted). */
  copilotFor(path?: string | null): Copilot | null {
    if (!path || path === COPILOT_PATH) return this.copilot;
    return this.copilots.get(path) ?? null;
  }

  /** Activate the Copilot tab or sidebar that currently has `chatId` open. */
  #focusChatTab(chatId: string): boolean {
    if (this.copilot && (this.copilot.chatId === chatId || this.copilot.runningChats.includes(chatId))) {
      this.copilotPlace.show();
      if (this.copilot.chatId !== chatId) void this.copilot.openChat(chatId);
      this.copilot.focusAsked++;
      return true;
    }
    for (const [path, instance] of this.copilots) {
      if (instance.chatId === chatId || instance.runningChats.includes(chatId)) {
        this.workspace.open(path, { newTab: true });
        if (instance.chatId !== chatId) void instance.openChat(chatId);
        instance.focusAsked++;
        return true;
      }
    }
    return false;
  }

  #copilotDeps(hub: CopilotHub, tabPath: string) {
    const extra = tabPath !== COPILOT_PATH;
    return {
      backend: this.backend,
      storage: this.storage,
      root: () => this.vault.info?.root ?? null,
      docs: () => this.docs,
      flush: () => this.docs.flush(),
      reveal: (path: string, written: boolean) => {
        // Background Copilot tabs shouldn't hijack focus from the user's active tab.
        if (extra && this.workspace.activePath !== tabPath) return false;
        return this.showForAgent(path, written);
      },
      context: () => this.#promptContext(),
      beside: () => this.#besideContext(),
      selection: () => this.#selectedForAsk(),
      nativePdf: (path: string) => !this.#pdfText && !pdfFor(path),
      pdfText:
        this.#pdfText ??
        ((path: string) =>
          pdfFor(path)?.text() ??
          this.backend.pdfExtractText(path)),
      confirm: (question: { title: string; items?: string[]; okLabel: string }) => this.confirm(question),
      trash: (path: string) => this.#trash(path),
      rename: (from: string, to: string) => this.rename(from, stem(to)),
      visible: () => (extra ? this.workspace.visiblePaths.includes(tabPath) : this.copilotPlace.open || this.workspace.visiblePaths.includes(COPILOT_PATH)),
      notify: (text: string) => this.notify(text),
      attention: () => {
        if (!document.hasFocus()) void this.backend.requestAttention().catch(() => {});
      },
      files: () => this.vault.files(),
      filesVersion: () => this.vault.filesVersion,
      hub,
      tabKey: extra ? (copilotTabId(tabPath) ?? undefined) : undefined,
      fresh: extra,
      onFocusChat: (chatId: string) => this.#focusChatTab(chatId),
      preview: extra ? undefined : this.copilotPlace.preview,
    };
  }

  /** Whether the vault has a language being learned. */
  readonly learning = $derived.by(() => this.vault.files().some(isLanguage));

  loadLanguages(): Promise<Languages> {
    if (this.languages) return Promise.resolve(this.languages);
    return import("./state/languages.svelte").then(({ Languages }) => (this.languages ??= new Languages(this)));
  }

  loadCopilot(): Promise<Copilot> {
    return this.loadCopilotFor(COPILOT_PATH);
  }

  /** The copilot of tab `path` (the primary one's if none), made when first
   *  wanted: its code and `agent/*` stay out of what launch loads. */
  loadCopilotFor(path?: string | null): Promise<Copilot> {
    const tab = path || COPILOT_PATH;
    const existing = this.copilotFor(tab);
    if (existing) return Promise.resolve(existing);
    const pending = this.#copilotLoading.get(tab);
    if (pending) return pending;
    const job = import("./state/copilot.svelte").then(({ Copilot, CopilotHub }) => {
      this.#copilotHub ??= new CopilotHub();
      const instance = new Copilot(this.#copilotDeps(this.#copilotHub, tab));
      if (tab === COPILOT_PATH) this.copilot = instance;
      else this.copilots.set(tab, instance);
      this.#copilotLoading.delete(tab);
      if (this.vault.info) void instance.loadChats();
      return instance;
    });
    this.#copilotLoading.set(tab, job);
    return job;
  }

  /** Open a new independent Copilot tab in the active pane (optionally opening `chatId`). */
  async openNewCopilotTab(chatId?: string): Promise<string> {
    if (chatId && this.#focusChatTab(chatId)) {
      const existing = this.workspace.copilotTabPaths.find((p) => this.copilotFor(p)?.chatId === chatId);
      if (existing) return existing;
    }
    const taken = new Set(this.workspace.copilotTabPaths);
    let path = copilotTabPath(String(this.#nextCopilotTab++));
    while (taken.has(path)) path = copilotTabPath(String(this.#nextCopilotTab++));
    this.workspace.open(path, { newTab: true });
    const c = await this.loadCopilotFor(path);
    if (chatId) await c.openChat(chatId);
    c.focusAsked++;
    return path;
  }

  /** Load chats if Copilot is already loaded, or load Copilot now when its
   *  sidebar is open or a remembered chat may need to resume on launch. */
  #maybeLoadCopilot() {
    if (this.copilot) {
      void this.copilot.loadChats();
    } else {
      const root = this.vault.info?.root;
      if (root && (this.copilotPlace.open || this.storage.getItem(copilotChatKey(root)))) {
        void this.loadCopilot();
      }
    }
    for (const c of this.copilots.values()) void c.loadChats();
  }

  /** What the tabs saved for the vault at `root` will show first, to read alongside `tree()`. */
  #savedTabs(root: string): StartupTab[] {
    if (this.#other) return [];
    try {
      return startupTabs(JSON.parse(this.storage.getItem(vaultKey("workspace", root)) ?? "null") as WorkspaceSnapshot);
    } catch {
      return [];
    }
  }

  /** On launch: reattach to the vault the shell opened (the command-line,
   *  default or last vault), or list recent ones. */
  async start() {
    setPageZoom(this.zoom);
    if (this.zoom !== 1) void this.backend.setZoom(this.zoom).catch(() => {});
    try {
      // The vault's remembered state is read alongside: it's in files.
      const [info, state] = await Promise.all([
        this.backend.currentVault().then((v) => {
          performance.mark?.("orchid:current-vault-done");
          return v;
        }),
        this.backend.vaultState().catch(() => null).then((s) => {
          performance.mark?.("orchid:vault-state-done");
          return s;
        }),
      ]);
      performance.mark?.("orchid:vault-info");
      if (info) {
        this.storage.load(state?.root === info.root ? state : null);
        // The shell already has it open (command-line launch, page reload):
        // attach, don't reopen, so indexing isn't cancelled and redone.
        if (this.vault.info || this.docs.loaded().length > 0) this.#reset();
        const showing = this.#savedTabs(info.root);
        // A PDF beside the pane worked in waits till past the first paint: pdf.js is heavy.
        const sidePdf = showing.some((t) => t.viewer === "pdf" && !t.focused);
        for (const { path, viewer, text, focused } of showing) {
          if (text) void this.docs.get(path).load();
          if (viewer === "notebook") {
            void this.notebooks.ensureRestored(path);
            void this.notebooks.ensureLoaded();
          }
          if (viewer && (viewer !== "pdf" || focused)) void preloadViewer(viewer).catch(() => {});
        }
        await this.vault.attach(info, (events) => this.#onEvents(events));
        performance.mark?.("orchid:tree-ready");
        this.#restoreWorkspace();
        performance.mark?.("orchid:workspace-restored");
        if (this.#other?.open) this.open(this.vault.canonical(this.#other.open));
        void this.#release();
        // Defer non-critical recent-vault statting, copilot chat resume, and cell-language discovery past the first painted frame.
        requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(() => {
          void this.reloadSnippets();
          // Stagger heavier secondary subsystems across separate frames so they
          // don't stack into one main-thread stall right after first paint.
          setTimeout(() => this.#maybeLoadCopilot(), 16);
          if (sidePdf) setTimeout(() => void preloadViewer("pdf").catch(() => {}), 32);
        })));
        // Long after launch, so it never competes with opening.
        if (!this.#other) setTimeout(() => void this.updateOrchid(true), UPDATE_CHECK_MS);
      } else {
        this.recent = await this.backend.recentVaults();
      }
    } finally {
      this.vaultChecked = true;
    }
  }

  /** Hold both the picker and shell until the vault check and workspace restoration finish. */
  vaultChecked = $state(false);
  /** Names of currently loaded `.orchid/snippets/*.css` files. */
  snippets = $state<string[]>([]);

  /** Load and apply custom CSS snippets from `<vault>/.orchid/snippets/*.css`. */
  async reloadSnippets(): Promise<string[]> {
    const list = await this.backend.vaultSnippets().catch(() => []);
    this.snippets = list.map((s) => s.name);
    applySnippets(list);
    return this.snippets;
  }

  /** Open another vault. Returns false if the user chose to stay (unsaved notes). */
  async openVault(path: string): Promise<boolean> {
    if (!(await this.#leaveVault())) return false;
    this.vaultChecked = false;
    try {
      this.#reset();
      await this.vault.open(path, (events) => this.#onEvents(events));
      this.storage.load(await this.backend.vaultState().catch(() => null));
      this.#restoreWorkspace();
      this.#maybeLoadCopilot();
      void this.reloadSnippets();
      void this.notebooks.ensureLoaded();
    } finally {
      this.vaultChecked = true;
    }
    await this.refreshVaults();
    return true;
  }

  /** Create (if needed) and open the built-in sample vault. */
  async openSampleVault(): Promise<boolean> {
    if (!(await this.#leaveVault())) return false;
    this.vaultChecked = false;
    try {
      this.#reset();
      const info = await this.backend.openSampleVault();
      const [, state] = await Promise.all([
        this.vault.attach(info, (events) => this.#onEvents(events)),
        this.backend.vaultState().catch(() => null),
      ]);
      this.storage.load(state);
      this.#restoreWorkspace();
      if (!this.workspace.activePath && this.vault.has("Welcome.md")) {
        this.open("Welcome.md");
      }
      this.#maybeLoadCopilot();
      void this.reloadSnippets();
      void this.notebooks.ensureLoaded();
    } finally {
      this.vaultChecked = true;
    }
    await this.refreshVaults();
    return true;
  }

  #newDocuments() {
    return new Documents(this.backend, {
      autosaveMs: this.#autosaveMs,
      onTrouble: () => void this.vault.checkAvailable(),
      onSaveError: (path, message) => this.notify(`Couldn't save ${displayName(path)}: ${message}. Retrying.`),
    });
  }

  /** File actions are refused while the vault folder is unavailable. */
  #writable() {
    if (this.vault.unavailable) throw new Error("The vault folder is unavailable, so nothing can be changed right now.");
  }

  /** Create a note and open it (quick switcher "create"). */
  async createAndOpen(path: string, options: { newTab?: boolean } = {}) {
    this.#writable();
    checkNames(path);
    try {
      await this.backend.createNote(path, starter(path)?.text ?? "");
    } catch (e) {
      // It exists after all (perhaps spelled differently): open that one.
      if (!isBackendError(e, "alreadyExists")) throw e;
      path = this.vault.canonical(path);
    }
    this.openNew(path, options);
  }

  #reset() {
    this.#formattingVault = null;
    this.#formatter = null;
    this.#restored = false;
    this.snippets = [];
    applySnippets([]);
    this.#loadVaultStores(null, "");
    this.ui.notice = null;
    clearCachedEditorState();
    this.docs.dispose();
    this.workspace = new Workspace(() => this.#defaultView(), (p) => this.locked.has(p));
    this.docs = this.#newDocuments();
    this.search = new SearchPanel(this.backend);
    this.notebooks.closeAll();
    this.copilotPlace.preview.close();
    this.copilot?.reset();
    for (const c of this.copilots.values()) c.dispose();
    this.copilots.clear();
    resetLoadedLanguageServers();
    this.languages?.dispose();
    this.languages = null;
    this.runs.stopAll();
    this.runs = new Runs(this.backend);
  }

  /**
   * Save everything and wait. If a note still isn't safely on disk (write
   * failing), keep its text in the file's history, then ask before letting
   * its changes go.
   */
  async #settle(): Promise<boolean> {
    this.flushWorkspace();
    const [pdfs] = await Promise.all([
      flushPdfs(),
      this.docs.flush(),
      this.notebooks.flush(),
      ...this.#allCopilots().map((c) => c.flush()),
    ]);
    await this.storage.flush();
    const left = this.docs.unsaved();
    if (left.length === 0 && pdfs.length === 0) {
      await this.docs.cleanRemovedImages();
      return true;
    }
    // A note's text goes into its history first; a PDF's highlights can't.
    const kept = await Promise.all(left.map((d) => this.backend.keepNoteText(d.path, d.text()).then(() => true, () => false)));
    const lost = pdfs.length > 0 || kept.includes(false);
    return this.confirm({
      title: lost ? "Discard changes not saved anywhere?" : "Discard unsaved changes?",
      items: [...left.map((d) => d.path), ...pdfs],
      okLabel: "Discard",
    });
  }

  #answer: ((ok: boolean) => void) | null = null;

  /** Ask a yes/no question in Orchid's dialog; true if they go ahead. A
   *  second question replaces an unanswered one, which counts as "no". */
  confirm(question: ConfirmQuestion): Promise<boolean> {
    this.answerConfirm(false);
    this.ui.confirm = question;
    return new Promise((resolve) => (this.#answer = resolve));
  }

  /** A URL the webview can load `path` from: a vault path, or an absolute
   *  one (a pasted image, a file from Finder). */
  fileUrl(path: string): string {
    return path.startsWith("/") ? this.backend.mediaUrl(path) : this.backend.assetUrl(path);
  }

  /** The dialog was answered (or dismissed: false). */
  answerConfirm(ok: boolean) {
    const answer = this.#answer;
    this.#answer = null;
    this.ui.confirm = null;
    answer?.(ok);
  }

  /** Before switching vaults: only the main window may, once the other
   *  windows (on this vault) have saved and closed, and its own notes saved. */
  async #leaveVault(): Promise<boolean> {
    if (this.#other) {
      this.notify("Switch vaults in the main window.");
      return false;
    }
    if (!(await this.backend.closeOtherWindows())) return false;
    return this.#settle();
  }

  /** Open `path` in a window of its own, saved first so it shows what this one does. */
  async openInNewWindow(path: string) {
    await Promise.all([this.flush(), flushPdfs()]);
    await this.backend.openWindow(path);
  }

  /** Whether pane `paneId`'s New tab can be closed: not when it is all the
   *  main window shows (that window stays). */
  canCloseNewTab(paneId: number): boolean {
    const pane = this.workspace.panes.find((p) => p.id === paneId);
    return !!pane && (pane.newTabAt !== null || pane.tabs.length > 0 || this.workspace.panes.length > 1 || this.#other !== null);
  }

  /** Close pane `paneId`'s New tab (⌘W, its ×). A pane left with nothing
   *  closes too, as does a window other than the main one. */
  async closeNewTab(paneId = this.workspace.activePane) {
    const pane = this.workspace.panes.find((p) => p.id === paneId);
    if (!pane || !this.canCloseNewTab(paneId)) return;
    this.workspace.closeNewTab(paneId);
    if (pane.tabs.length > 0) return;
    if (this.workspace.panes.length > 1) this.workspace.closePane(paneId);
    else if (this.#other) await this.closeWindow();
  }

  /** Pane `paneId`'s empty tab moves to a window of its own (its menu's Open in new window). */
  async newTabInNewWindow(paneId: number) {
    await this.backend.openWindow("");
    this.workspace.closeNewTab(paneId);
  }

  /** A tab dragged out of the window: `path` ("" for an empty tab) opens in
   *  a window of its own behind the pointer, saved first; it follows the
   *  pointer (`backend.moveWindow`) until `landDetached` or `discardWindow`.
   *  Resolves to the window's label. */
  async detach(path: string, place: { at: ScreenPoint; background?: [number, number, number] }): Promise<string> {
    await Promise.all([this.flush(), flushPdfs()]);
    return this.backend.openWindow(path, { ...place, behind: true });
  }

  /** The tab (`tabId`, or `paneId`'s empty tab) dragged out into window
   *  `label` was let go: that window comes forward and the tab closes here.
   *  A window other than the main one closes with its last tab, so the tab
   *  seems to have carried it along. */
  async landDetached(label: string, from: { tabId: number } | { paneId: number }) {
    await this.backend.focusWindow(label);
    if ("tabId" in from) await this.closeTab(from.tabId);
    else this.workspace.closeNewTab(from.paneId);
    if (this.#other && this.workspace.panes.every((p) => p.tabs.length === 0 && p.newTabAt === null)) await this.closeWindow();
  }

  /** Close this window (not the main one): save first. */
  async closeWindow() {
    if (await this.#settle()) await this.backend.closeWindow();
    else await this.backend.cancelQuit();
  }

  #agentTools: AgentTools | null = null;

  /** A newer Orchid installed while this one runs, as its version: it
   *  opens from the next launch. */
  updateReady = $state<string | null>(null);

  /** Look for a newer Orchid and put it in place; `quiet` (the check after
   *  launch) says nothing unless one was installed. */
  async updateOrchid(quiet = false) {
    try {
      const version = await this.backend.installUpdate();
      if (version) {
        this.updateReady = version;
        this.notify(`Orchid ${version} is ready: restart to use it`);
      } else if (!quiet) this.notify("Orchid is up to date");
    } catch (e) {
      if (!quiet) this.notify(`Couldn't check for updates: ${errorMessage(e)}`);
    }
  }

  /** Save, then open again on the update installed. */
  async restartToUpdate() {
    if (await this.#settle()) await this.backend.restart();
  }

  async quit() {
    if (!this.#other && this.vault.info && !this.vault.unavailable) saveStartupSnapshot();
    if (await this.#settle()) await this.backend.exitApp();
    else await this.backend.cancelQuit();
  }

  /** Answer an agent that calls Orchid's tools: the copilot's, or one
   *  outside Orchid. */
  listenForAgentTools() {
    return this.backend.onCopilotTool(({ id, tool, args }) => {
      void this.#answerAgentTool(tool, args)
        .catch((e: unknown) => ({ text: errorMessage(e), isError: true, images: undefined }))
        .then(({ text, isError, images }) => this.backend.copilotToolReply(id, text, isError, images));
    });
  }

  async #answerAgentTool(tool: string, args: Record<string, unknown>) {
    const { AgentTools } = await import("./agent/agentTools");
    this.#agentTools ??= new AgentTools(this);
    return this.#agentTools.answer(tool, args);
  }

  async listenForQuit() {
    const quit = await this.backend.onQuitRequested(() => void this.quit());
    const close = await this.backend.onCloseRequested(() => void this.closeWindow());
    return () => {
      quit();
      close();
    };
  }

  #key() {
    return this.vault.info ? vaultKey("workspace", this.vault.info.root) : null;
  }

  /** Remember the open tabs for this vault (the UI calls this on every change). */
  saveWorkspace() {
    const key = this.#key();
    if (!key || !this.#restored || this.#other) return;
    this.#remember(key, JSON.stringify(this.workspace.snapshot()));
    this.#saveStartupTabs();
  }

  #saveStartupTabs() {
    if (this.vault.info) saveStartupTabs(this.storage, this.vault.info.root, startupTabs(this.workspace.snapshot()));
  }

  #workspaceSoon: ReturnType<typeof setTimeout> | null = null;

  saveWorkspaceSoon() {
    this.#workspaceSoon ??= setTimeout(() => {
      this.#workspaceSoon = null;
      this.saveWorkspace();
    }, 400);
  }

  flushWorkspace() {
    this.textPlaces.flush();
    this.pdfPlaces.flush();
    if (this.#webTabsTimer !== null) {
      clearTimeout(this.#webTabsTimer);
      this.#webTabsTimer = null;
      this.#saveWebTabs();
    }
    if (this.#workspaceSoon === null) return;
    clearTimeout(this.#workspaceSoon);
    this.#workspaceSoon = null;
    this.saveWorkspace();
  }

  /** Remember which folders are expanded in the file tree (the UI calls this
   *  on every change). */
  saveExpanded() {
    const root = this.vault.info?.root;
    if (!root || !this.#restored || this.#other) return;
    const key = vaultKey("expanded", root);
    const value = JSON.stringify(this.vault.expandedFolders);
    if (this.storage.getItem(key) !== value) this.#remember(key, value);
  }

  /** Keep `value` for next launch. If storage is full or unavailable it just
   *  isn't remembered (what it records still applies now). */
  #remember(key: string, value: string) {
    try {
      this.storage.setItem(key, value);
    } catch {
      // Not remembered; still applied.
    }
  }

  #restoreWorkspace() {
    this.#restored = true;
    if (this.vault.info) {
      this.#loadVaultStores(this.storage, this.vault.info.root);
      try {
        this.vault.restoreExpanded(JSON.parse(this.storage.getItem(vaultKey("expanded", this.vault.info.root)) ?? "null"));
      } catch {
        // Broken saved data: folders start folded.
      }
    }
    const key = this.#key();
    // Another window starts with just its own file.
    if (!key || this.#other) return;
    try {
      const raw = this.storage.getItem(key);
      const snapshot = raw ? (JSON.parse(raw) as WorkspaceSnapshot) : null;
      if (snapshot && Array.isArray(snapshot.panes)) {
        this.workspace = Workspace.restore(snapshot, (p) => isVirtualTab(p) || this.vault.has(p) || isHiddenPdfPath(p), () => this.#defaultView(), (p) => this.locked.has(p));
        const root = this.vault.info?.root;
        const hiddenPdfs = new Set<string>();
        for (const pane of this.workspace.panes) {
          for (const tab of pane.tabs) {
            if (isHiddenPdfPath(tab.path)) hiddenPdfs.add(tab.path);
          }
        }
        for (const pdf of hiddenPdfs) {
          void this.vault.loadCompanionPdf(pdf).catch(() => {
            if (this.vault.info?.root === root) this.workspace.removed(pdf);
          });
        }
      }
    } catch {
      // Broken saved data: start with no tabs.
    }
    this.copilotPlace.tabsRestored();
    this.#saveStartupTabs();
  }

  async pickAndOpen() {
    const path = await this.backend.pickVaultFolder();
    if (path) await this.openVault(path);
  }

  async closeVault() {
    if (!(await this.#leaveVault())) return false;
    this.#reset();
    await this.vault.close();
    this.vaultChecked = true;
    await this.refreshVaults();
    return true;
  }

  #vaultsSeq = 0;

  async refreshVaults() {
    const seq = ++this.#vaultsSeq;
    const recent = await this.backend.recentVaults().catch(() => null);
    if (seq !== this.#vaultsSeq) return;
    if (recent !== null) this.recent = recent;
  }

  async forgetVault(root: string) {
    this.#vaultsSeq++;
    await this.backend.forgetVault(root);
    this.recent = await this.backend.recentVaults();
  }

  /** Open a file just made, the caret where its starter text wants typing. */
  openNew(path: string, options: { newTab?: boolean } = {}) {
    this.open(path, { ...options, line: starter(path)?.line });
  }

  open(path: string, options: { newTab?: boolean; line?: number; page?: number; from?: string; reuse?: boolean } = {}) {
    this.workspace.open(path, options);
    // A PDF showing in another pane turns to the page even if its tab already had it.
    if (options.reuse && options.page !== undefined && isPdf(path)) pdfFor(path)?.goTo(options.page);
    if (isVirtualTab(path)) return void this.#release();
    if (!isHiddenPdfPath(path)) this.vault.reveal(path);
    this.recentFiles.visit(path);
    void this.#release();
  }

  /** Open `paths` (files; folders are passed over) as tabs in pane `paneId`,
   *  in order from `index`: files dropped on its tab bar. */
  openInPane(paneId: number, paths: string[], index: number) {
    let at = index;
    for (const path of paths) {
      if (this.vault.kind(path) === "folder" || isVirtualTab(path)) continue;
      const before = this.workspace.panes.find((p) => p.id === paneId)?.tabs.length ?? 0;
      this.workspace.openAt(paneId, path, at);
      const after = this.workspace.panes.find((p) => p.id === paneId)?.tabs.length ?? 0;
      if (after > before) at++;
      this.vault.reveal(path);
      this.recentFiles.visit(path);
    }
    void this.#release();
  }

  /** Show the active tab's previous (-1) or next (1) note in its history. */
  navigate(dir: -1 | 1) {
    // A Web Viewer tab goes through its own browser history first.
    const active = this.workspace.activePath;
    if (active && showsWebsite(active) && websiteFor(active)?.go(dir)) return;
    const path = dir < 0 ? this.workspace.back() : this.workspace.forward();
    if (path && !isVirtualTab(path)) this.vault.reveal(path);
    void this.#release();
  }

  /** Files shown lately that still exist, newest first (Recent files, and
   *  the quick switcher before anything is typed). */
  recentPaths(): string[] {
    return this.recentFiles.paths.filter((p) => !isVirtualTab(p) && this.vault.has(p));
  }

  async closeTab(tabId: number) {
    const tab = this.workspace.panes.flatMap((p) => p.tabs).find((t) => t.id === tabId);
    if (tab && tab.path === COPILOT_PATH) {
      this.copilotPlace.tabClosed();
    } else if (tab && isCopilotTab(tab.path)) {
      const extra = this.copilots.get(tab.path);
      if (extra) {
        await extra.flush();
        extra.dispose();
        this.copilots.delete(tab.path);
      }
    } else if (tab && isWebTab(tab.path)) {
      this.webTabs.delete(tab.path);
      this.#saveWebTabs();
    }
    this.workspace.close(tabId);
    await this.#release();
  }

  /** Let go of the notes, notebook sessions and run panels of files no tab
   *  shows or can go back or forward to (unsaved edits are saved first).
   *  Those in history are kept, so going back finds them as they were. */
  async #release() {
    const kept = new Set(this.workspace.retainedPaths);
    void this.#sweepFresh(kept);
    this.runs.release(kept);
    this.notebooks.release(kept);
    const docs = this.docs;
    for (const path of docs.loaded()) {
      // A language's words are marked in notes, and asked for by its card.
      if (kept.has(path) || (this.languages && isLanguage(path))) continue;
      const released = await docs.release(path);
      if (released) editorBundle()?.forgetEditorState(released);
    }
  }

  /** Only blank, untitled notes created this session are discarded on close. */
  #fresh = new Set<string>();

  async #sweepFresh(kept: Set<string>) {
    // Read now, before the release below lets go of the notes.
    const empty: string[] = [];
    for (const path of this.#fresh) {
      if (kept.has(path)) continue;
      this.#fresh.delete(path);
      const text = this.docs.openText(path);
      if (text !== null && isUntitled(path) && text.trim() === "") empty.push(path);
    }
    for (const path of empty) {
      try {
        await this.#trash(path);
      } catch {
        // still there: it stays
      }
    }
  }

  /** Run file (⌘R): save `path`, then run it, or show it as a page. */
  async runFile(path: string, compile = false) {
    if (compile && !canCompile(path)) throw new Error("Open a source file that supports compilation.");
    if (!runKind(path)) throw new Error(`Orchid can't run “${displayName(path)}”`);
    // Formatted first, as a notebook's cells are when they run; code that
    // doesn't parse runs as it is, to show why, as it does while its
    // formatter is first installed (not waited for).
    const view = isSource(path) ? editorFor(path) : null;
    if (!compile && view && !view.state.readOnly) {
      const { formatterFor, formatView } = await import("./editor/codeFormat");
      await formatView(view, formatterFor(this.backend, () => path, false), path);
    }
    await this.docs.flush(path);
    if (this.docs.unsaved().some((d) => d.path === path)) {
      throw new Error(`“${displayName(path)}” couldn't be saved, so it wasn't ${compile ? "compiled" : "run"}`);
    }
    await this.runs.start(path, this.docs.openText(path) === null ? "" : this.docs.get(path).baseHash, compile);
  }

  /** Show a Lean file in English beside its text, or hide it. It's read as
   *  saved, so it's saved first. */
  async toggleEnglish(path: string) {
    const { english } = this.runs;
    const show = !english.get(path);
    this.englishShown.set(path, show);
    if (!show) return english.close(path);
    await this.docs.flush(path);
    if (this.docs.unsaved().some((d) => d.path === path)) {
      throw new Error(`“${displayName(path)}” couldn't be saved, so it wasn't read`);
    }
    english.read(path, this.docs.get(path).baseHash);
  }

  /** Update the floating hover link preview target (unresolved internal links are ignored). */
  hoverLink(hover: LinkHover | null, from: string) {
    if (!hover || !this.settings.values.hoverPreview) {
      this.ui.linkPreview = null;
      return;
    }
    const ok =
      hover.link.kind === "url"
        ? /^https?:\/\//i.test(hover.link.target)
        : this.vault.resolves(from, hover.link.target, hover.link.kind === "markdown");
    if (!ok) {
      this.ui.linkPreview = null;
      return;
    }
    this.ui.linkPreview = { link: hover.link, from, rect: hover.rect, image: hover.image, immediate: hover.immediate };
  }

  /** Follow a link written in `from`: open its target in a new tab (or
   *  switch to its tab), which can go back to `from`; a link within `from`
   *  stays in its tab. A link to a note that doesn't exist opens the quick
   *  switcher with its name typed, where ⇧↵ creates it; to another missing
   *  file it only says so. A `#tag` searches the vault for it. */
  async follow(link: LinkTarget, from: string, newTab?: boolean) {
    if (link.kind === "tag") {
      this.left.show("search");
      this.search.replacing = false;
      await this.search.run(`#${link.target}`);
      return;
    }
    if (link.kind === "url") {
      if (/^https?:\/\//i.test(link.target)) {
        this.openWeb(link.target, { newTab: newTab ?? true });
      } else {
        await this.backend.openExternal(link.target);
      }
      return;
    }
    const found = await this.backend.resolveLink(from, link.target, link.kind === "markdown");
    if (!found) {
      const name = missingNotePath(link.target, link.kind === "markdown", from);
      if (name === null) {
        this.notify(`“${link.target.trim()}” doesn't exist`);
        return;
      }
      this.openSwitcher(name);
      return;
    }
    const { path, subpath } = found;
    let line: number | undefined;
    let page: number | undefined;
    if (subpath && isNote(path)) {
      const [{ subpathLine }, text] = await Promise.all([
        import("./state/navigation"),
        this.docs.openText(path) ?? this.backend.readNote(path).then((r) => r.text),
      ]);
      line = subpathLine(text, subpath, true) ?? undefined;
    } else if (isPdf(path)) {
      const m = /^page=(\d+)$/i.exec(subpath);
      if (m) page = Number(m[1]);
      if (isHiddenPdfPath(path)) {
        try {
          await this.vault.loadCompanionPdf(path);
        } catch (e) {
          this.notify(errorMessage(e));
          return;
        }
      }
      if (isNote(from) && newTab === undefined && this.#openPdfSplitLeft(path, from, page)) {
        return;
      }
    }
    // A link with no tab asked for shows a copy already open in another pane, there.
    this.open(path, { newTab: newTab ?? path !== from, line, page, from: from || undefined, reuse: newTab === undefined });
  }

  /** Open a linked PDF in a split pane to the left of the Markdown note it was
   *  clicked from, unless the PDF is already open in another pane (which is
   *  reused instead) or the note isn't currently shown in any pane. */
  #openPdfSplitLeft(path: string, from: string, page?: number): boolean {
    const sourcePane =
      (this.workspace.pane.tabs.some((t) => t.path === from) ? this.workspace.pane : null) ??
      this.workspace.panes.find((p) => p.tabs.some((t) => t.path === from));
    if (!sourcePane) return false;
    const otherPane = this.workspace.panes.find((p) => p.id !== sourcePane.id && p.tabs.some((t) => t.path === path));
    if (otherPane) {
      const tab = otherPane.tabs.find((t) => t.path === path)!;
      otherPane.active = tab.id;
      if (page !== undefined) {
        tab.page = page;
        pdfFor(path)?.goTo(page);
      }
      this.recentFiles.visit(path);
      void this.#release();
      return true;
    }
    this.workspace.splitOpen(path, sourcePane.id, "left", { page });
    if (page !== undefined) pdfFor(path)?.goTo(page);
    if (!isHiddenPdfPath(path)) this.vault.reveal(path);
    this.recentFiles.visit(path);
    void this.#release();
    return true;
  }

  /** Rename in place: `newName` without the extension, which is kept. */
  async rename(path: string, newName: string) {
    this.#writable();
    const problem = nameProblem(newName.trim());
    if (problem) throw new Error(problem);
    const kind = this.vault.kind(path);
    const to = this.renamedPath(path, newName);
    if (to === path) return;
    // The disk ignores case: "plan" clashes with "Plan" (unless it's this file).
    const clash = this.vault.canonical(to);
    if (fold(to) !== fold(path) && this.vault.has(clash)) throw new Error(taken(clash));
    try {
      await this.#renameAndReload(path, to);
    } catch (e) {
      throw isBackendError(e, "alreadyExists") ? new Error(taken(to)) : e;
    }
    await this.#moveImagesAlong(path, to, kind === "folder");
  }

  /** Where `rename(path, newName)` puts it: the same folder, the extension kept. */
  renamedPath(path: string, newName: string): string {
    return inFolder(parentOf(path), renamedName(path, this.vault.kind(path) === "folder", newName.trim()));
  }

  /** After a note or folder moved from `from` to `to`: a note's images named
   *  after it are renamed to match (links updated); a folder's twin in the
   *  hidden images folder moves with it. Failures become notices. */
  async #moveImagesAlong(from: string, to: string, folder: boolean) {
    const lastRename = this.#lastRename; // the note's, not its images'
    try {
      if (folder) {
        // Its twin may not exist (no images yet), or be unknown to the tree,
        // which never shows the hidden folder: just try.
        if (!under(from, ATTACHMENTS)) {
          await this.#renameAndReload(`${ATTACHMENTS}/${from}`, `${ATTACHMENTS}/${to}`).catch((e) => {
            if (!isBackendError(e, "notFound")) throw e;
          });
        }
      } else if (isNote(to)) {
        await this.docs.flush(); // links come from the saved text
        for (const image of await this.backend.linksFrom(to)) {
          const dest = followedImagePath(image, from, to);
          if (dest && dest !== image) await this.#renameAndReload(image, dest);
        }
      }
    } catch (e) {
      this.notify(`Couldn't rename the images of “${displayName(to)}”: ${errorMessage(e)}`);
    } finally {
      this.#lastRename = lastRename;
    }
  }

  #lastRename: { to: string; at: number } | null = null;

  /** Whether `path` was just renamed (or moved) by the app: its view is
   *  re-made, and shouldn't pull focus from wherever the user went. */
  renamedJustNow(path: string): boolean {
    const r = this.#lastRename;
    return r !== null && under(path, r.to) && performance.now() - r.at < 2000;
  }

  /** A request to name a note in its tab is dropped once another note is
   *  active (it would otherwise steal focus when that note next shows). */
  dropStaleTitleRequest(active: string | null) {
    if (this.ui.editTitle && this.ui.editTitle.path !== active) this.ui.editTitle = null;
  }

  /** Ask the note's tab to edit its name in place, the name selected. */
  editTitle(path: string) {
    this.ui.editTitle = { path, seq: ++this.#titleSeq };
  }

  /** Rename, then show open notes the rename rewrote links in (the core
   *  reports those writes as local, which editors otherwise ignore). */
  async #renameAndReload(from: string, to: string) {
    // Apply the move now: the shell's own event arrives later (batched on
    // another thread), and `rewritten` uses post-rename paths. That event is
    // then dropped: arriving after a quick rename back, it would undo it.
    // Pending saves first: a note saved after the rename would hit the old
    // path, and one still unsaved when the rename rewrites its links would
    // look changed elsewhere (and be merged).
    await Promise.all([this.docs.flush(), flushPdfs()]);
    this.vault.ownRenames.expect(from, to);
    let report;
    try {
      report = await this.backend.renamePath(from, to, true);
    } catch (e) {
      this.vault.ownRenames.cancel(from, to);
      throw e;
    }
    this.#lastRename = { to, at: performance.now() };
    const moved = { type: "renamed" as const, from, to };
    this.vault.apply(moved);
    this.#onEvents([moved]);
    await Promise.all(report.rewritten.map((path) => this.docs.reload(path)));
    const [one, ...more] = report.skipped;
    if (one) this.notify(more.length ? `Couldn't update the links in ${more.length + 1} notes` : `Couldn't update the links in “${displayName(one)}”`);
  }

  /** Move into `folder` ("" = vault root). */
  async move(path: string, folder: string) {
    this.#writable();
    if (under(folder, path)) throw new Error("Can't move a folder into itself.");
    const to = inFolder(folder, fileName(path));
    if (to === path) return;
    const clash = this.vault.canonical(to);
    const takenHere = () => new Error(taken(clash, folder ? `in ${displayName(folder)}` : "at the top of the vault"));
    if (this.vault.has(clash)) throw takenHere();
    const kind = this.vault.kind(path);
    try {
      await this.#renameAndReload(path, to);
    } catch (e) {
      throw isBackendError(e, "alreadyExists") ? takenHere() : e;
    }
    await this.#moveImagesAlong(path, to, kind === "folder");
  }

  async #saveBeforeDeletingNotes(paths: string[]) {
    if (!paths.some((p) => isNote(p) || this.vault.kind(p) === "folder")) return;
    await this.docs.flush();
    if (this.docs.unsaved().length) throw new Error("Couldn’t save pending edits to check for shared images. Nothing was deleted.");
  }

  /** Move to the vault's trash after asking. Returns whether it was deleted. */
  async remove(path: string) {
    this.#writable();
    await this.backend.checkDeletePaths([path]);
    const what = this.vault.kind(path) === "folder" ? "folder" : isNote(path) ? "note" : "file";
    const ok = await this.confirm({ title: `Delete ${what}?`, items: [path], okLabel: "Delete" });
    if (!ok) return false;
    await this.#saveBeforeDeletingNotes([path]);
    await this.#trash(path);
    return true;
  }

  /** Move several files and folders to the Trash after asking once
   *  (`question`, or a general one). Returns whether they were deleted. */
  async removeAll(paths: string[], question?: ConfirmQuestion) {
    const top = outermost(paths);
    if (top.length === 1 && !question) return this.remove(top[0]);
    this.#writable();
    await this.backend.checkDeletePaths(top);
    const ok = await this.confirm(
      question ?? { title: `Delete ${top.length} items?`, items: top, okLabel: "Delete" },
    );
    if (!ok) return false;
    await this.#saveBeforeDeletingNotes(top);
    for (const path of top) await this.#trash(path);
    return true;
  }

  /** Delete every highlight and drawing in the PDF at `path` (open in a
   *  pane) after asking. */
  async clearAnnotations(path: string) {
    const pdf = pdfFor(path);
    if (!pdf) return;
    this.#writable();
    const n = await pdf.annotationCount();
    if (!n) return this.notify("No annotations to clear");
    const title = n === 1 ? "Clear 1 annotation?" : `Clear all ${n} annotations?`;
    if (!(await this.confirm({ title, items: [path], okLabel: "Clear" }))) return;
    await pdf.clearAnnotations();
  }

  /** Clear every cell's output in the note or notebook at `path`. */
  clearOutputs(path: string) {
    if (this.notebooks.cellActions(path).canClear) this.notebooks.clear(path);
  }

  /** Copy the file at `path` beside itself, under the next free name, and open the copy. */
  async duplicate(path: string) {
    this.#writable();
    const root = this.vault.info?.root;
    if (!root) return;
    await Promise.all([this.docs.flush(), flushPdfs()]);
    if (this.docs.unsaved().some((d) => d.path === path)) throw new Error("Couldn’t save pending edits, so nothing was copied.");
    const copy = await this.backend.importFile(`${root}/${path}`, parentOf(path));
    this.open(copy.path, { newTab: true });
    this.vault.reveal(copy.path);
  }

  /** List the images no note uses, offering to move them all to the Trash. */
  async unusedImages() {
    const images = (await this.backend.linkHealth()).unusedImages;
    if (!images.length) return this.notify("No unused images");
    const n = images.length;
    const title = n === 1 ? "1 unused image" : `${n} unused images`;
    if (await this.removeAll(images, { title, items: images, okLabel: "Delete all" }))
      this.notify(n === 1 ? "Deleted 1 image" : `Deleted ${n} images`);
  }

  /** List the links and embeds whose target doesn't exist, saving first so
   *  what's typed counts. */
  async brokenLinks() {
    const before = this.ui.overlay;
    await this.docs.flush();
    const links = await this.backend.deadLinks();
    if (this.ui.overlay !== before) return; // another opened meanwhile
    if (!links.length) return this.notify("No broken links");
    this.ui.overlay = { kind: "broken-links", links };
  }

  /** Move several files and folders into `folder`: all that can go, then
   *  throws saying how many moved and why the first that didn't. */
  async moveAll(paths: string[], folder: string) {
    const top = outermost(paths);
    let moved = 0;
    let first: unknown = null;
    for (const path of top) {
      try {
        await this.move(path, folder);
        moved++;
      } catch (e) {
        first ??= e;
      }
    }
    if (first === null) return;
    if (top.length === 1) throw first;
    throw new Error(`Moved ${moved} of ${top.length}. ${errorMessage(first)}`);
  }

  async #trash(path: string) {
    // Highlights not yet saved go with the file, rather than failing to save after.
    const keep = await discardPdfs(path);
    try {
      await this.backend.deletePath(path);
    } catch (e) {
      keep(); // still there: its highlights save again
      throw e;
    }
    // Update the tree now rather than when the batched event arrives; the
    // event then finds nothing left to remove.
    this.vault.apply({ type: "removed", path });
    this.#followPaths([{ type: "removed", path }]);
    this.workspace.removed(path);
    this.docs.discard(path); // pending saves must not recreate it
    await this.#release(); // its tabs and history are gone: so are its sessions and panels
  }

  /** `wanted`, or the first of its numbered alternatives no file has (`own`,
   *  the path of the file it's for, counts as free). */
  #freePath(wanted: string, own?: string): string {
    let path = wanted;
    for (let n = 1; this.vault.has(path) && (own === undefined || fold(path) !== fold(own)); n++) path = numbered(wanted, n);
    return path;
  }

  async newFolder(parent = "") {
    this.#writable();
    const path = this.#freePath(inFolder(parent, "Untitled folder"));
    await this.backend.createFolder(path);
    this.vault.reveal(`${path}/x`);
    this.left.show("files");
    this.ui.nameNew = path;
    return path;
  }

  /** "New source file": ask which kind, to make in `folder`. */
  chooseSourceKind(folder = "") {
    this.ui.overlay = { kind: "new-source", folder };
  }

  /** Create "untitled.<ext>" (or "untitled N.<ext>") in `folder`, holding
   *  `text` (else its starter), for the file tree to name (`name` until it
   *  is); returns its path. */
  async newSourceFile(folder = "", ext = "txt", text?: string, name = "untitled") {
    this.#writable();
    const path = this.#freePath(inFolder(folder, `${name}.${ext}`));
    await this.backend.createNote(path, text ?? starter(path)?.text ?? "");
    this.vault.reveal(path);
    this.left.show("files");
    this.ui.nameNew = path;
    return path;
  }

  /** "New notebook": ask which language, to make one in `folder`. */
  chooseNotebookLanguage(folder = "") {
    void this.notebooks.ensureLoaded();
    this.ui.overlay = { kind: "notebook-language", folder };
  }

  /** Ask which language the notebook at `path` should be in. */
  chooseLanguageFor(path: string) {
    void this.notebooks.ensureLoaded();
    this.ui.overlay = { kind: "notebook-language", path };
  }

  /** Create "Untitled.notebook" (or "Untitled N.notebook") in `folder`, in
   *  language `fence` with one empty cell, and open it to be named. */
  async newNotebook(folder: string, fence: string) {
    this.#writable();
    const path = this.#freePath(inFolder(folder, "Untitled.notebook"));
    await this.backend.createNote(path, notebookTemplate(fence));
    this.open(path, { newTab: true });
    this.editTitle(path);
  }

  /** Make the open notebook at `path` a `fence` notebook: rewrite the old language's cells.
   *  Their outputs go (they ran as the old one). */
  setNotebookLanguage(path: string, fence: string) {
    if (notebookLanguage(this.docs.openText(path) ?? "") === fence) return;
    this.notebooks.clear(path);
    void this.notebooks.restart(path, { warm: false }).catch(() => {});
    this.docs.edit(path, (text) => applyChanges(text, languageChanges(text, fence)));
  }

  /** The open file's text, unsaved edits included. */
  async textOf(path: string): Promise<string> {
    return this.docs.openText(path) ?? (await this.backend.readNote(path)).text;
  }

  /** A free path beside `path`, with extension `ext`: `a/Sums.jl` → `a/Sums.notebook`. */
  #sibling(path: string, ext: string): string {
    return this.#freePath(`${withoutExtension(path)}.${ext}`);
  }

  /** "Import Pluto notebook": the open Pluto `.jl` as a julia notebook beside it, opened. */
  async importPluto() {
    this.#writable();
    const path = this.workspace.activePath;
    const text = path && /\.jl$/i.test(path) ? await this.textOf(path) : null;
    if (!path || text === null || !text.startsWith("### A Pluto.jl notebook ###")) {
      return this.notify("Open a Pluto notebook to import it");
    }
    const to = this.#sibling(path, "notebook");
    await this.backend.createNote(to, await this.backend.plutoToOrchid(text));
    this.open(to, { newTab: true });
  }

  /** "Open as notebook": the Jupyter notebook as an Orchid notebook beside
   *  it, opened, its outputs showing as a run of it would have left them. */
  async importJupyter(path = this.workspace.activePath) {
    this.#writable();
    if (!path || !isJupyter(path)) return this.notify("Open a Jupyter notebook to open it as a notebook");
    const to = this.#sibling(path, "notebook");
    try {
      const warning = await this.backend.importJupyter(to, await this.textOf(path));
      if (warning) this.notify(`Couldn't keep the outputs of ${displayName(to)}: ${warning}`);
    } catch (e) {
      return this.notify(`Couldn't import ${fileName(path)}: ${errorMessage(e)}`);
    }
    this.open(to, { newTab: true });
  }

  /** The open notebook's path and text, for an export; null (and said so) if
   *  the active tab isn't a notebook. */
  async #notebookToExport(): Promise<{ path: string; text: string } | null> {
    this.#writable();
    const path = this.workspace.activePath;
    if (!path || !isNotebook(path)) {
      this.notify("Open a notebook to export it");
      return null;
    }
    return { path, text: await this.textOf(path) };
  }

  /** Write an export of the notebook at `path` beside it, as a `.extension`. */
  async #writeExport(path: string, extension: string, text: string) {
    const to = this.#sibling(path, extension);
    await this.backend.createNote(to, text);
    this.vault.reveal(to);
    this.notify(`Exported ${fileName(to)}`);
  }

  /** "Export as Jupyter notebook": the open notebook as a `.ipynb` beside it. */
  async exportJupyter() {
    const notebook = await this.#notebookToExport();
    if (!notebook) return;
    const outputs = await this.notebooks.outputsOf(notebook.path);
    const language = notebookLanguage(notebook.text) ?? "python";
    const to = this.#sibling(notebook.path, "ipynb");
    await this.backend.exportJupyter(to, notebook.text, language, outputs);
    this.vault.reveal(to);
    this.notify(`Exported ${fileName(to)}`);
  }

  /** "Export as Pluto notebook": the open julia notebook as a Pluto `.jl` beside it. */
  async exportPluto() {
    const notebook = await this.#notebookToExport();
    if (!notebook) return;
    const isJulia = notebookLanguage(notebook.text) === "julia";
    if (!isJulia) return this.notify("Only Julia notebooks export to Pluto");
    await this.#writeExport(notebook.path, "jl", await this.backend.orchidToPluto(notebook.text));
  }

  /** "Export as PDF": the open Typst or LaTeX file, as typed, compiled to a
   *  PDF beside it. A PDF of the same name is replaced: it's this file's. */
  async exportPdf() {
    this.#writable();
    const path = this.workspace.activePath;
    if (!path || !exportsPdf(path)) return this.notify("Open a Typst, LaTeX or HTML file to export it");
    let bytes: Uint8Array;
    if (isTypeset(path)) {
      const out = await this.backend.typeset(path, await this.textOf(path), []);
      if (!out.pdf) return this.notify(`Couldn't export: ${out.errors[0]?.message ?? "it didn't compile"}`);
      bytes = out.pdf;
    } else {
      // A page prints as saved: what's typed is saved first.
      await this.docs.flush();
      if (this.docs.unsaved().some((d) => d.path === path)) {
        return this.notify(`Couldn't export: “${displayName(path)}” couldn't be saved`);
      }
      try {
        bytes = await this.backend.printPage(path);
      } catch (e) {
        return this.notify(`Couldn't export: ${errorMessage(e)}`);
      }
    }
    const to = `${withoutExtension(path)}.pdf`;
    if (this.vault.has(to)) await this.backend.replaceFile(to, bytes);
    else await this.backend.createAttachment(to, bytes);
    this.vault.reveal(to);
    this.notify(`Exported ${fileName(to)}`);
  }

  /** A new, empty Excalidraw drawing in `folder`, named in the file tree. */
  async newDrawing(folder = "") {
    const { EMPTY_DRAWING } = await import("./drawing/scene");
    return this.newSourceFile(folder, "excalidraw", EMPTY_DRAWING);
  }

  /** Create "Untitled.md" (or "Untitled N.md") in `folder` and open it. */
  async newNote(folder = "") {
    this.#writable();
    const path = this.#freePath(inFolder(folder, "Untitled.md"));
    await this.backend.createNote(path, "");
    this.#fresh.add(path);
    this.open(path, { newTab: true });
    this.editTitle(path); // name it first, as in Obsidian
  }

  flush() {
    return Promise.all([this.docs.flush(), this.notebooks.flush()]).then(() => {});
  }

  #formattingVault: Promise<number> | null = null;
  /** The open vault's, kept as it skips the notes it last left as they were. */
  #formatter: VaultFormatter | null = null;

  lintVault(): Promise<number> {
    if (this.#formattingVault) return this.#formattingVault;
    const run = this.#formatVault().finally(() => {
      if (this.#formattingVault === run) this.#formattingVault = null;
    });
    this.#formattingVault = run;
    return run;
  }

  async #formatVault(): Promise<number> {
    this.#writable();
    const { docs } = this;
    const { VaultFormatter } = await import("./formatVault");
    if (this.docs !== docs) return 0; // another vault opened meanwhile
    this.#formatter ??= new VaultFormatter(this);
    return this.#formatter.run();
  }

  /** Show `text` as a toast; returns its number, to clear it by later. */
  notify(text: string, { lasting = false, action }: { lasting?: boolean; action?: NoticeAction } = {}): number {
    this.ui.notice = { text, seq: ++this.#noticeSeq, ...(lasting && { lasting }), ...(action && { action }) };
    return this.#noticeSeq;
  }

  /** Apply and remember settings; returns what's wrong with them, or null. */
  saveSettings(values: SettingsValues): string | null {
    if (!this.#restored) return "The vault is still opening; try again in a moment.";
    return this.settings.save(values, this.#now());
  }

  chooseFolderEnvironment(folder = "") {
    this.#writable();
    const [collection, title] = folder.split("/");
    if (/^(books|courses)$/i.test(collection)) {
      if (!title) {
        this.notify("Choose a book or course folder to set up its environment.");
        return;
      }
      folder = collection + "/" + title;
    }
    this.ui.overlay = { kind: "folder-environment", folder };
  }

  /** "New website": ask for the address to keep in `folder`. */
  chooseLanguage(folder = "") {
    this.ui.overlay = { kind: "new-language", folder };
  }

  /** Open the file for the language called `name`, made in `folder` if the vault has none. */
  async newLanguage(folder: string, name: string) {
    this.#writable();
    let path = this.vault.files().find((p) => isLanguage(p) && fold(stem(p)) === fold(name));
    if (!path) {
      const { EMPTY_LANGUAGE } = await import("./language/words");
      path = inFolder(folder, `${name}.language`);
      await this.backend.createNote(path, EMPTY_LANGUAGE);
      this.vault.reveal(path);
    }
    this.open(path, { newTab: true });
  }

  chooseWebLink(folder = "") {
    this.ui.overlay = { kind: "new-web-link", folder };
  }

  /** Create a website link to `url` in `folder`, for the file tree to name;
   *  returns its path. */
  async newWebLink(folder: string, url: string) {
    const href = webUrl(url);
    if (!href) throw new Error("Invalid URL");
    const site = siteName(href) ?? "";
    return this.newSourceFile(folder, "url", linkFileText(href), nameProblem(site) ? "Website" : site);
  }

  /** The address the website link at `path` holds; null if it has none. */
  async webLinkUrl(path: string): Promise<string | null> {
    return linkFileUrl((await this.backend.readNote(path)).text);
  }

  /** Open `url` (empty: blank address bar) in a virtual Web Viewer tab. */
  openWeb(url = "", opts: { newTab?: boolean } = {}): string {
    const trimmed = url.trim();
    const address = trimmed && withScheme(trimmed);
    const title = (siteName(address) ?? address) || "Web";
    let path = webTabPath(String(this.#nextWebTab++));
    while (this.webTabs.has(path)) path = webTabPath(String(this.#nextWebTab++));
    this.webTabs.set(path, { url: address, title });
    this.#saveWebTabs();
    this.workspace.open(path, { newTab: opts.newTab ?? true });
    void this.#release();
    return path;
  }

  webTab(path: string): { url: string; title: string } | null {
    return this.webTabs.get(path) ?? null;
  }

  webTabTitle(path: string): string {
    if (isWebLink(path)) return stem(path);
    return this.webTabs.get(path)?.title || "Web";
  }

  /** What a tab is called: a file's name (with its folder's when another
   *  file has the same name), or a built-in tab's. */
  tabName(path: string): string {
    if (isTerminal(path)) return "Terminal";
    if (isCopilotTab(path)) return this.copilotFor(path)?.title || "Copilot";
    return isWebTab(path) ? this.webTabTitle(path) : this.vault.label(path);
  }

  updateWebTab(path: string, patch: { url?: string; title?: string }) {
    const prev = this.webTabs.get(path);
    if (!prev) return;
    const nextUrl = patch.url ?? prev.url;
    const nextTitle = patch.title ?? prev.title;
    if (nextUrl === prev.url && nextTitle === prev.title) return;
    this.webTabs.set(path, { url: nextUrl, title: nextTitle });
    this.#saveWebTabsSoon();
  }

  #saveWebTabsSoon() {
    if (this.#webTabsTimer !== null) return;
    this.#webTabsTimer = setTimeout(() => {
      this.#webTabsTimer = null;
      this.#saveWebTabs();
    }, 300);
  }

  #loadWebTabs(storage: KeyValueStore | null, root: string) {
    if (this.#webTabsTimer !== null) {
      clearTimeout(this.#webTabsTimer);
      this.#webTabsTimer = null;
    }
    this.webTabs.clear();
    for (const [k, saved] of Object.entries(readObject(storage, vaultKey("web-tabs", root)))) {
      if (!isWebTab(k) || !saved) continue;
      const { url, title } = saved as { url?: unknown; title?: unknown };
      this.webTabs.set(k, { url: typeof url === "string" ? url : "", title: typeof title === "string" ? title : "Web" });
      const n = webTabNumber(k);
      if (Number.isFinite(n) && n >= this.#nextWebTab) this.#nextWebTab = n + 1;
    }
  }

  #saveWebTabs() {
    if (this.vault.info) writeJson(this.storage, vaultKey("web-tabs", this.vault.info.root), Object.fromEntries(this.webTabs));
  }

  /** Clip the webpage at `url` directly into a Markdown note (loading it in a
   *  hidden webview, running Orchid Clipper, downloading images, and formatting
   *  code blocks) and open it in a new tab. */
  async clipUrl(folder: string, url: string) {
    this.#writable();
    const host = url.trim().replace(/^[a-z]+:\/\//i, "").split(/[/?#]/)[0];
    const notice = this.notify(`Clipping ${host}…`, { lasting: true });
    try {
      const target = await this.backend.websiteClipUrl(folder, url);
      if (this.ui.notice?.seq === notice) this.ui.notice = null;
      this.open(target, { newTab: true });
    } catch (e) {
      this.notify(detailOf(e));
    }
  }

  now(): Date {
    return this.#now();
  }

  /** Where today's daily note is, as the vault spells it ("journal" finds "Journal/"). */
  todayPath(): string {
    return this.vault.canonical(dailyPath(this.#now(), this.settings.values));
  }

  /** Open today's daily note, creating it (from the checklist template) if needed. */
  async openToday(newTab = false) {
    const path = this.todayPath();
    if (!this.vault.has(path)) {
      this.#writable();
      try {
        await this.backend.createNote(path, DAILY_TEMPLATE);
      } catch (e) {
        // Created elsewhere since the tree last heard: open that one.
        if (!isBackendError(e, "alreadyExists")) throw e;
      }
    }
    this.open(path, { newTab });
  }

  /** The link to insert in `note` for the new file at `path`. */
  #linkTo(path: string, note: string): string {
    const same = this.vault.named(fileName(path));
    return linkFor(path, note, same.some((p) => fold(p) === fold(path)) ? same : [...same, path]);
  }

  /** Save pasted images as `note`'s images (hidden folder, named after the
   *  note) and embed them at its cursor (one insertion, so one undo step).
   *  Failures become notices. */
  async pasteImages(note: string, images: readonly { bytes: Uint8Array; type: string }[]) {
    this.#writable();
    const links: string[] = [];
    for (const { bytes, type } of images) {
      try {
        const path = await this.backend.createAttachment(noteImagePath(note, imageExtension(type)), bytes);
        links.push(this.#linkTo(path, note));
      } catch (e) {
        this.notify(`Couldn't save the pasted image: ${errorMessage(e)}`);
      }
    }
    if (links.length && !this.docs.insert(note, links.join("\n"))) this.notify(`“${displayName(note)}” isn't ready for editing`);
  }

  /** Copy files and folders dropped from Finder (absolute paths) into the
   *  vault: onto a note, into its attachment folder with links to the files
   *  inserted at its cursor (the drop point); onto a folder, into it.
   *  Failures become notices. Returns the paths added. */
  async dropFiles(paths: readonly string[], target: { note: string } | { folder: string }): Promise<string[]> {
    this.#writable();
    const note = "note" in target ? target.note : null;
    const folder = "note" in target ? "" : this.vault.canonical(target.folder);
    const links: string[] = [];
    const added: string[] = [];
    for (const src of paths) {
      try {
        let imported = await this.backend.importFile(src, folder);
        // An image dropped on a note is one of its images, like a pasted one.
        if (note !== null && !imported.folder && isImage(imported.path)) imported = { path: await this.#nameAsNoteImage(imported.path, note), folder: false };
        added.push(imported.path);
        // A folder has nothing to link to; say where it went instead.
        if (note !== null && imported.folder) this.notify(`Copied the folder “${fileName(imported.path)}” to ${folder ? `“${folder}”` : "the vault"}`);
        else if (note !== null) links.push(this.#linkTo(imported.path, note));
      } catch (e) {
        this.notify(`Couldn't add “${fileName(src)}”: ${errorMessage(e)}`);
      }
    }
    if (note !== null && links.length && !this.docs.insert(note, links.join("\n"))) {
      this.notify(`“${displayName(note)}” isn't ready for editing`);
    }
    if (note === null && added.length === 1) this.vault.reveal(added[0]);
    return added;
  }

  /** Vault attachments follow the same after-save checks as keyboard deletions. */
  async deleteImage(note: string, embed: { target: string; markdown: boolean }, removeEmbed: () => void): Promise<boolean> {
    this.#writable();
    const path = (await this.backend.resolveLink(note, embed.target, embed.markdown))?.path;
    if (!path || (under(path, ATTACHMENTS) && isImage(path))) {
      removeEmbed();
      return true;
    }
    await this.docs.flush(); // so other notes' embeds are counted as saved
    const others = (await this.backend.linkedFrom(path)).filter((p) => fold(p) !== fold(note));
    const also = others.length === 1 ? `“${displayName(others[0])}”` : `${others.length} other notes`;
    const ok = await this.confirm({
      title: "Delete image?",
      items: [path],
      message: others.length ? `${also} also ${others.length === 1 ? "shows" : "show"} it.` : undefined,
      okLabel: "Delete",
    });
    if (!ok) return false;
    removeEmbed();
    await this.#trash(path);
    return true;
  }

  /** Rename an image just added for `note` to the next free
   *  `.attachments/…/<note name>[ n].ext`. Returns its new path. */
  async #nameAsNoteImage(path: string, note: string): Promise<string> {
    const to = this.#freePath(noteImagePath(note, extensionOf(path).slice(1)), path);
    if (fold(to) === fold(path)) return path;
    await this.backend.renamePath(path, to, false);
    this.vault.apply({ type: "renamed", from: path, to });
    return to;
  }

  /** A vault is open and settled (its settings and tabs are loaded). */
  #opened() {
    return this.vault.info !== null && this.#restored;
  }

  /** The open vault's settings and tabs are loaded, so the active file is the one the user left. */
  get restored() {
    return this.#restored;
  }

  #defaultView(): ViewMode {
    return this.settings.values.defaultView;
  }

  revealInFinder(path: string) {
    return this.#outside(this.backend.revealPath(path));
  }

  async setFolderLocked(path: string, locked: boolean) {
    this.#writable();
    await this.backend.folderLock(path, locked);
    this.notify(locked ? "Folder locked against deletion" : "Folder unlocked");
  }

  /** List every task still to do, in the Search panel. */
  showOpenTasks() {
    this.left.show("search");
    this.search.replacing = false;
    void this.search.run(OPEN_TASKS_QUERY);
  }

  /** Replace what the search finds with its replacement, in every note (after
   *  asking) or in `only`. Locked notes are left alone. The message it ends
   *  with can undo it. */
  async replaceMatches(only: string | null = null) {
    this.#writable();
    const { query, replacement } = this.search;
    const exact = this.search.exact;
    if (!query || !exact || this.search.error) return;
    // What's typed and not yet saved counts, and mustn't be written over.
    await this.docs.flush();
    if (this.docs.unsaved().length) throw new Error("Some changes couldn’t be saved, so nothing was replaced.");
    const skip = [...this.locked.paths];
    if (only === null) {
      const { matches, notes } = await this.backend.countMatches(query, exact, skip);
      if (!matches) return void this.notify(skip.length ? "Every match is in a locked note" : "No matches");
      const ok = await this.confirm({
        title: `Replace ${plural(matches, "match", "matches")} in ${plural(notes, "note")}?`,
        message: `${replacement ? `“${query}” becomes “${replacement}”.` : `“${query}” is taken out.`} Names inside links change too, which can break them.${this.search.hits.some((h) => this.locked.has(h.path)) ? " Locked notes are left as they are." : ""}`,
        okLabel: "Replace",
      });
      if (!ok) return;
    } else if (this.locked.has(only)) {
      return void this.notify(`“${displayName(only)}” is locked`);
    }
    const { changed, skipped } = await this.backend.replaceMatches(query, exact, replacement, only, skip);
    await this.#showWritten(changed);
    void this.search.run(query);
    const count = changed.reduce((n, c) => n + c.count, 0);
    const left = skipped.length ? `. Couldn't change ${skipped.length === 1 ? `“${displayName(skipped[0])}”` : `${skipped.length} notes`}` : "";
    if (!changed.length) return void this.notify(left ? left.slice(2) : "Nothing was replaced");
    this.notify(`Replaced ${plural(count, "match", "matches")} in ${plural(changed.length, "note")}${left}`, {
      action: { label: "Undo", run: () => void this.#undoReplace(changed).catch((e) => this.notify(errorMessage(e))) },
    });
  }

  /** Take in writes the core made and reports as this app's own, which open
   *  notes otherwise ignore. */
  async #showWritten(changed: readonly { path: string }[]) {
    await Promise.all(changed.map(({ path }) => this.docs.reload(path)));
  }

  /** Put the notes a replace changed back, but for any changed again since. */
  async #undoReplace(changed: readonly Replaced[]) {
    this.#writable();
    await this.docs.flush();
    const back: Replaced[] = [];
    // One at a time: there can be thousands.
    for (const note of changed) {
      const outcome = await this.backend.writeNote(note.path, note.before, note.hash).catch(() => null);
      if (outcome?.status === "written") back.push(note);
    }
    await this.#showWritten(back);
    void this.search.run(this.search.query);
    const left = changed.length - back.length;
    this.notify(left ? `Put back ${plural(back.length, "note")}; ${left} changed since` : "Replacement undone");
  }

  toggleLock(path: string) {
    const locked = !this.locked.has(path);
    this.locked.set(path, locked);
    this.notify(locked ? "Locked" : "Unlocked");
  }

  /** Put where `path` is on disk on the clipboard: the whole path, as
   *  Finder's "Copy as Pathname" gives, so it works outside the vault too. */
  async copyPath(path: string) {
    const root = this.vault.info?.root;
    try {
      await navigator.clipboard.writeText(root ? `${root}/${path}` : path);
    } catch {
      return this.notify("Orchid couldn't use the clipboard");
    }
    this.notify("Copied path");
  }

  async #outside(done: Promise<void>) {
    try {
      await done;
    } catch (e) {
      this.notify(errorMessage(e));
    }
  }

  /** What's remembered for the vault at `root` (with no `storage`, nothing yet). */
  #loadVaultStores(storage: KeyValueStore | null, root: string) {
    this.settings = Settings.load(storage, root);
    this.icons = CustomIcons.load(storage, root);
    this.locked = LockedFiles.load(storage, root);
    this.recentFiles = RecentFiles.load(storage, root);
    this.pdfPlaces = PdfPlaces.load(storage, root);
    this.#loadWebTabs(storage, root);
    this.textPlaces = TextPlaces.load(storage, root);
    this.englishShown = EnglishShown.load(storage, root);
  }

  /** The window has the focus again: another machine may have changed what's
   *  remembered for the vault (reading places, settings) in the meantime. */
  async catchUp() {
    if (!this.vault.info) return;
    this.textPlaces.flush();
    this.pdfPlaces.flush();
    await this.storage.refresh();
  }

  #readAgain(names: readonly VaultStateName[]) {
    const root = this.vault.info?.root;
    if (root === undefined) return;
    // A place still waiting to be saved is kept.
    this.textPlaces.flush();
    this.pdfPlaces.flush();
    if (names.includes("settings")) this.settings = Settings.load(this.storage, root);
    if (names.includes("icons")) this.icons = CustomIcons.load(this.storage, root);
    if (names.includes("locked")) this.locked = LockedFiles.load(this.storage, root);
    if (names.includes("pdf-places")) this.pdfPlaces = PdfPlaces.load(this.storage, root);
    if (names.includes("text-places")) this.textPlaces = TextPlaces.load(this.storage, root);
    this.storage.reread(names);
  }

  /** Keep what's remembered by path with its files as they're renamed, moved or deleted. */
  #followPaths(events: readonly VaultEvent[]) {
    const stores: PathStore[] = [this.icons, this.locked, this.recentFiles, this.pdfPlaces, this.textPlaces, this.englishShown];
    for (const store of stores) store.applyBatch(events);
  }

  #activeLocked(): boolean {
    const path = this.workspace.activePath;
    return !!path && this.locked.has(path);
  }

  #activeFile(): string | null {
    const path = this.workspace.activePath;
    return path && !isVirtualTab(path) ? path : null;
  }

  #activeNote(): string | null {
    const path = this.workspace.activePath;
    return path && isNote(path) ? path : null;
  }

  #loadLayout() {
    try {
      const layout = JSON.parse(this.storage.getItem(LAYOUT_KEY) ?? "{}") as Record<string, unknown>;
      this.left.restore({ open: layout.leftOpen, width: layout.leftWidth, tab: layout.leftTab });
      this.copilotPlace.restore(layout);
      const theme = this.storage.getItem(THEME_KEY);
      if (isThemeId(theme)) this.theme = theme;
      for (const side of ["light", "dark"] as const) {
        const own = this.storage.getItem(systemThemeKey(side));
        if (isThemeId(own)) this.systemThemes[side] = own;
      }
      this.matchSystem = this.storage.getItem(MATCH_SYSTEM_KEY) === "1";
      if (this.matchSystem) {
        this.theme = this.systemThemes[this.#systemSide];
        this.#remember(THEME_KEY, this.theme);
      }
      this.#saveStartupTheme();
      this.#loadFonts();
      const fallback = Number(this.storage.getItem(DEFAULT_ZOOM_KEY));
      if (validZoom(fallback)) this.defaultZoom = this.zoom = snapZoom(fallback);
      const zoom = Number(this.storage.getItem(ZOOM_KEY));
      if (validZoom(zoom)) this.zoom = snapZoom(zoom);
    } catch {
      // A damaged value: keep the defaults.
    }
  }

  #saveLayout() {
    const { left, copilotPlace } = this;
    this.#remember(LAYOUT_KEY, JSON.stringify({ leftWidth: left.width, leftOpen: left.open, leftTab: left.tab, ...copilotPlace.layout() }));
  }

  /** Show a file the copilot's agent is editing: its tab if one is open
   *  (in any pane), else a new tab. Focus stays where it is (the chat). A
   *  file not in the vault yet is shown once `written`. */
  showForAgent(path: string, written: boolean): boolean {
    if (!this.#opened() || (!written && !this.vault.has(path))) return false;
    if (written && isPage(path)) this.previewInCopilot(path);
    for (const pane of this.workspace.panes) {
      const tab = pane.tabs.find((t) => t.path === path);
      if (tab) {
        pane.active = tab.id;
        return true;
      }
    }
    this.open(path, { newTab: true });
    return true;
  }

  /** The file showing in a pane other than the active one that `fits`, with its pane's id. */
  #beside(fits: (path: string) => boolean): { path: string; pane: number } | null {
    const { panes, activePane } = this.workspace;
    for (const pane of panes) {
      const path = pane.id === activePane ? undefined : pane.tabs.find((t) => t.id === pane.active)?.path;
      if (path && fits(path)) return { path, pane: pane.id };
    }
    return null;
  }

  /** The PDF showing in another pane, if any. */
  get pdfBeside(): string | null {
    return this.#beside(isPdf)?.path ?? null;
  }

  /** The notebook showing in another pane, if any. */
  get notebookBeside(): string | null {
    return this.#beside(isNotebook)?.path ?? null;
  }

  /** Turn the PDF beside by `by` pages; focus and caret stay put. */
  turnPdfBeside(by: number) {
    const path = this.pdfBeside;
    const pdf = path ? pdfFor(path) : null;
    if (pdf) pdf.goTo(pdf.page() + by);
  }

  /** Show the PDF beside where `heading` is (the one at the caret by default):
   *  its bookmark, else its exercise number found in the pages. Focus stays. */
  async showInPdfBeside(heading?: string) {
    const path = this.pdfBeside;
    const pdf = path ? pdfFor(path) : null;
    if (!path || !pdf) return this.notify("Not found in the PDF");
    const file = this.workspace.activePath;
    const view = heading === undefined && file && isNote(file) ? editorFor(file) : null;
    const text = view
      ? (await import("./state/outline")).headingTextAt(view.state.doc.toString(), view.state.doc.lineAt(view.state.selection.main.head).number - 1)
      : heading;
    const page = text ? await headingPage(pdfNavFor(path)?.outline ?? null, () => pdf.pageTexts(), text).catch(() => null) : null;
    if (page === null) return this.notify("Not found in the PDF");
    pdf.goTo(page);
  }

  /** Append `## selected text` and an empty cell to the notebook beside, and
   *  put its caret in the cell (one edit in the notebook's editor, so undo and
   *  autosave work as for typing). */
  addExerciseBeside(selected: string) {
    const target = this.#beside(isNotebook);
    if (!target) return;
    const view = editorFor(target.path);
    const text = view ? view.state.doc.toString() : this.docs.openText(target.path);
    if (typeof text !== "string") return;
    const add = exerciseAppend(text, selected, notebookLanguage(text) ?? "python");
    if (!add) return;
    if (!view) {
      this.docs.edit(target.path, (current) => current + add.insert);
      return;
    }
    view.dispatch({
      changes: { from: view.state.doc.length, insert: add.insert },
      selection: { anchor: add.caret },
      scrollIntoView: true,
      userEvent: "input",
    });
    this.workspace.activePane = target.pane;
    view.focus();
  }

  /** Put the caret back in the active file's editor (esc from the copilot). */
  focusEditor() {
    const path = this.workspace.activePath;
    (path ? editorFor(path) : null)?.focus();
  }

  toggleCopilot() {
    const closing = this.copilotPlace.open;
    const wasFocused = closing && copilotFocused();
    if (closing) this.copilotPlace.hide();
    else this.copilotPlace.show();
    if (wasFocused) this.focusEditor();
  }

  /** Dock the copilot, float it or make it a tab; it shows there, the caret in its box. */
  moveCopilot(mode: CopilotMode) {
    this.copilotPlace.setMode(mode);
    this.#withCopilot((c) => c.focusAsked++);
  }

  leaveCopilotTab() {
    this.copilotPlace.leaveTab();
    this.#withCopilot((c) => c.focusAsked++);
  }

  /** Show a page beside a chat in a tab (`copilot`, else the primary one), loading it again if it shows already. */
  previewInCopilot(path: string, copilot?: Copilot | null) {
    (copilot ?? this.copilotPlace).preview.show(path);
    this.#lastPreviewed = { path, at: Date.now() };
  }

  /** Save an HTML or SVG code block as a vault file and run it live. */
  async saveAndRunHtml(code: string, lang: string, target?: Copilot | null): Promise<string> {
    this.#writable();
    const isSvg = lang.trim().toLowerCase() === "svg";
    const ext = isSvg ? ".svg" : ".html";
    const title = isSvg ? null : /<title[^>]*>([^<]+)<\/title>/i.exec(code)?.[1];
    const path = this.#freePath(`${cleanName(title ?? "") || (isSvg ? "Drawing" : "Preview")}${ext}`);
    await this.backend.createNote(path, code.endsWith("\n") ? code : `${code}\n`);
    const inTab = (target && target !== this.copilot) || this.copilotPlace.mode === "tab";
    if (!inTab) this.open(path, { newTab: true });
    this.previewInCopilot(path, target);
    return path;
  }

  /** Open the copilot to write about the active note (and its selection),
   *  with the caret in the message box. */
  askCopilot() {
    this.#withCopilot((c) => c.ask());
    this.#toCopilot();
  }

  /** Have the copilot explain the active file's selected text. */
  explainSelection() {
    this.#withCopilot((c) => c.explain());
    this.#toCopilot();
  }

  /** Open the copilot to write about a code block, as a card on the message;
   *  `ask`: have the block's error fixed or explained straight away. */
  askAboutCode(snippet: CodeSnippet, ask?: CodeAsk) {
    this.#withCopilot((c) => {
      const next = ask ? { ...snippet, fix: true } : snippet;
      c.addSnippet(next);
      if (ask) void c.askAboutError(next, ask);
    });
    this.#toCopilot();
  }

  #toCopilot() {
    this.copilotPlace.show();
    this.#withCopilot((c) => c.focusAsked++);
  }

  /** Run `use` on the copilot: at once if it's loaded, else when it is. */
  #withCopilot(use: (c: Copilot) => unknown) {
    if (this.copilot) use(this.copilot);
    else void this.loadCopilot().then(use);
  }

  /** Put a copilot reply in the active note, at its cursor; with a PDF or
   *  another file active, in the note showing beside it. */
  insertReply(text: string) {
    const note = this.#activeNote() ?? this.workspace.visiblePaths.find(isNote);
    if (!note) this.notify("Open a note to insert into");
    else {
      void import("./editor/format").then(({ tidyBlankLines }) => {
        if (!this.docs.insert(note, tidyBlankLines(text))) this.notify(`“${displayName(note)}” isn't ready for editing`);
      });
    }
  }

  /** Save a copilot reply as a new note at the top of the vault, named
   *  after its first heading (else `title`), and open it. */
  async saveReply(text: string, title: string) {
    this.#writable();
    const { lintNote } = await import("./editor/format");
    const heading = /^#{1,6}\s+(.+)$/m.exec(text)?.[1] ?? title;
    const name = cleanName(heading.replace(/[*`=~]/g, "")) || "Copilot reply";
    const path = this.#freePath(`${name}.md`);
    const body = lintNote(text, name);
    await this.backend.createNote(path, body.endsWith("\n") ? body : `${body}\n`);
    this.open(path, { newTab: true });
  }

  /** The text selected in the note or PDF at `path`, if any. */
  #selectedText(path: string): string | null {
    if (isPdf(path)) return pdfFor(path)?.selection() ?? null;
    if (!isText(path) || !this.docs.peek(path)?.selected) return null;
    const view = editorFor(path);
    const range = view?.state.selection.main;
    return view && range && !range.empty ? view.state.sliceDoc(range.from, range.to) : null;
  }

  /** Whether text is selected in the note or PDF at `path` (reactive). */
  hasSelection(path: string): boolean {
    return !!this.#selectedText(path);
  }

  /** The active tab's selected text, with its path, for Ask Copilot. */
  #selectedForAsk() {
    const path = this.#activeFile();
    const text = path ? this.#selectedText(path) : null;
    if (!path || !text) return null;
    const view = isNote(path) ? editorFor(path) : null;
    if (!view) return { path, text };
    const { from, to } = view.state.selection.main;
    const doc = view.state.doc;
    return { path, text, range: { from, to, fromLine: doc.lineAt(from).number, toLine: doc.lineAt(to).number } };
  }

  #selectedNow(snippet: CodeSnippet, findSelected: typeof import("./editor/replacePreview").findSelected, say: boolean) {
    const view = editorFor(snippet.path);
    const at = view && snippet.selection ? findSelected(view.state.doc.toString(), snippet.code, snippet.selection.from, snippet.selection.to) : null;
    if (!view) {
      if (say) this.notify(`Open “${this.vault.label(snippet.path)}” to replace the text`);
      return null;
    }
    if (!at && say) this.notify("The selected text has changed");
    return at ? { view, ...at } : null;
  }

  /** Show reply `text` in place of the text it answers (null: stop showing it). */
  previewReplace(snippet: CodeSnippet, text: string | null) {
    const view = editorFor(snippet.path);
    if (!view) return;
    void import("./editor/replacePreview").then(({ findSelected, previewReplace, replyText }) => {
      const at = text === null ? null : this.#selectedNow(snippet, findSelected, false);
      previewReplace(view, at && text !== null ? { from: at.from, to: at.to, text: replyText(text) } : null);
    });
  }

  /** Put reply `text` in place of the text it answers. */
  replaceSelection(snippet: CodeSnippet, text: string) {
    void import("./editor/replacePreview").then(({ findSelected, replyText }) => {
      const at = this.#selectedNow(snippet, findSelected, true);
      if (!at) return;
      const insert = replyText(text);
      at.view.dispatch({ changes: { from: at.from, to: at.to, insert }, selection: { anchor: at.from + insert.length }, scrollIntoView: true });
    });
  }

  /** Live Lean LSP errors/warnings on `view`, falling back to any errors last
   *  reported by the In English pane, formatted concisely for Copilot context. */
  #leanErrorList(path: string, view: EditorView | null): string {
    const live = view ? (languageServer()?.editorDiagnostics(view) ?? []) : [];
    if (live.length) {
      const shown = live.slice(0, 15).map((d) => `Line ${d.line} (${d.severity}): ${d.message.trim()}`);
      const extra = live.length > 15 ? `\n… ${live.length - 15} more diagnostics` : "";
      return `${shown.join("\n")}${extra}`.slice(0, 3_000);
    }
    const eng = this.runs.english.get(path)?.text?.errors;
    if (eng?.length) {
      const shown = eng.slice(0, 15).map((e) => `Line ${e.line}: ${e.text.trim()}`);
      const extra = eng.length > 15 ? `\n… ${eng.length - 15} more errors` : "";
      return `${shown.join("\n")}${extra}`.slice(0, 3_000);
    }
    return "";
  }

  /** The file in a copilot message: for a PDF its page, for a note its caret's line. */
  #fileContext(path: string) {
    if (isPdf(path)) return { path, page: pdfFor(path)?.page() ?? null };
    if (showsWebsite(path)) return { path, page: null, url: websiteFor(path)?.page() ?? null };
    const view = isText(path) ? editorFor(path) : null;
    const line = view ? view.state.doc.lineAt(view.state.selection.main.head).number : 1;
    const context = { path, page: null, line: line > 1 ? line : null };
    const errors = isTypeset(path)
      ? errorList(this.typeset.errors(path))
      : isHtml(path)
        ? pageErrorList(this.pageErrors.errors(path))
        : isLean(path)
          ? this.#leanErrorList(path, view)
          : "";
    return errors ? { ...context, errors } : context;
  }

  /** The active tab's file or Web Viewer tab, sent with a copilot message. */
  #promptContext() {
    const path = this.workspace.activePath;
    if (path && isWebTab(path)) return this.#fileContext(path);
    return path && !isVirtualTab(path) ? this.#fileContext(path) : null;
  }

  /** The files showing in the other panes (and a PDF or Web Viewer tab behind),
   *  sent with a copilot message. */
  #besideContext() {
    const visible = this.workspace.visiblePaths.filter((p) => !isVirtualTab(p) || isWebTab(p));
    const onVirtual = isVirtualTab(this.workspace.activePath) && !isWebTab(this.workspace.activePath);
    const showing = (onVirtual ? visible : visible.slice(1)).map((path) => ({ ...this.#fileContext(path), line: null }));
    const reading = (path: string) => isPdf(path) || showsWebsite(path);
    if (visible.some(reading)) return showing;
    const tab = this.workspace.panes.flatMap((p) => p.tabs).find((t) => reading(t.path))?.path;
    return tab ? [...showing, { ...this.#fileContext(tab), line: null, tab: true }] : showing;
  }

  /** The zoom as shown: "83%". */
  get zoomPercent(): string {
    return this.percent(this.zoom);
  }

  percent(zoom: number): string {
    return `${Math.round(zoom * 100)}%`;
  }

  canStepDefaultZoom(step: 1 | -1): boolean {
    return canStepZoom(this.defaultZoom, step);
  }

  /** A step bigger (1) or smaller (−1) for the default zoom, or back to 100% (0); the window follows. */
  async stepDefaultZoom(step: 1 | -1 | 0) {
    this.defaultZoom = step ? steppedZoom(this.defaultZoom, step) : 1;
    this.#remember(DEFAULT_ZOOM_KEY, String(this.defaultZoom));
    await this.#setZoom(this.defaultZoom);
  }

  get canZoomIn(): boolean {
    return canStepZoom(this.zoom, 1);
  }

  get canZoomOut(): boolean {
    return canStepZoom(this.zoom, -1);
  }

  /** A step in (1) or out (−1), or back to the default zoom (0). */
  async stepZoom(step: 1 | -1 | 0) {
    if (step === 0) return this.#setZoom(this.defaultZoom);
    await this.#setZoom(steppedZoom(this.zoom, step));
  }

  async #setZoom(zoom: number) {
    this.zoom = zoom;
    setPageZoom(zoom);
    this.#remember(ZOOM_KEY, String(zoom));
    await this.backend.setZoom(zoom);
  }

  /** The theme's fonts and sizes as picked, else the defaults. */
  #loadFonts() {
    const fonts = { ...DEFAULT_FONTS };
    const sizes = defaultSizes();
    for (const kind of FONT_KIND_LIST) {
      const font = this.storage.getItem(fontKey(this.theme, kind));
      if (isFontId(kind, font)) fonts[kind] = font;
    }
    for (const kind of ["interface", "file"] as const) {
      const size = Number(this.storage.getItem(sizeKey(this.theme, kind)));
      if (isFontSize(kind, size)) sizes[kind] = size;
    }
    sizes.code = codeSizeFor(sizes.file);
    for (const kind of FONT_KIND_LIST) {
      if (this.fonts[kind] !== fonts[kind]) this.fonts[kind] = fonts[kind];
      if (this.fontSizes[kind] !== sizes[kind]) this.fontSizes[kind] = sizes[kind];
    }
  }

  /** Show `theme`, with its fonts and sizes, and remember it: while the theme
   *  follows macOS, as the one for how it looks now. */
  setTheme(theme: ThemeId) {
    if (this.matchSystem) return this.setSystemTheme(this.#systemSide, theme);
    this.#showTheme(theme);
  }

  #showTheme(theme: ThemeId) {
    this.previewTheme(theme);
    this.#remember(THEME_KEY, theme);
    this.#saveStartupTheme();
  }

  /** Keep what the next launch paints first. */
  #saveStartupTheme() {
    saveStartupTheme(this.storage, this.theme, this.matchSystem, this.systemThemes);
  }

  get #systemSide() {
    return this.#systemDark ? ("dark" as const) : ("light" as const);
  }

  /** The theme to show while macOS is light, or dark. */
  setSystemTheme(side: "light" | "dark", theme: ThemeId) {
    this.systemThemes[side] = theme;
    this.#remember(systemThemeKey(side), theme);
    this.#saveStartupTheme();
    this.#followSystem();
  }

  /** Have the theme follow macOS, or stay as it is now. */
  setMatchSystem(on: boolean) {
    // The theme in use stays the one for its own look.
    if (on) this.setSystemTheme(isDark(this.theme) ? "dark" : "light", this.theme);
    this.matchSystem = on;
    this.#remember(MATCH_SYSTEM_KEY, on ? "1" : "");
    this.#saveStartupTheme();
    this.#followSystem();
  }

  /** macOS turned dark, or light. */
  setSystemDark(dark: boolean) {
    this.#systemDark = dark;
    this.#followSystem();
  }

  #followSystem() {
    if (this.matchSystem) this.#showTheme(this.systemThemes[this.#systemSide]);
  }

  /** Show `theme` without remembering it: the picker previewing it. */
  previewTheme(theme: ThemeId) {
    if (theme === this.theme) return;
    this.theme = theme;
    this.#loadFonts();
  }

  /** Show the interface or notes in `font` and remember it (for this theme). */
  setFont(kind: FontKind, font: FontId) {
    this.fonts[kind] = font;
    this.#remember(fontKey(this.theme, kind), font);
  }

  setInterfaceFontSize(size: number) {
    if (!isFontSize("interface", size)) return;
    this.fontSizes.interface = size;
    this.#remember(sizeKey(this.theme, "interface"), String(size));
  }

  /** Show notes' text at `size` px, code in step, and remember it (for this theme). */
  setFontSize(size: number) {
    if (!isFontSize("file", size)) return;
    if (this.fontSizes.file !== size) {
      this.fontSizes.file = size;
      this.fontSizes.code = codeSizeFor(size);
    }
    this.#remember(sizeKey(this.theme, "file"), String(size));
  }

  /** Show `font` without remembering it: a picker previewing it. */
  previewFont(kind: FontKind, font: FontId) {
    this.fonts[kind] = font;
  }

  /** The commands the palette offers: those not `hidden`, and of those for
   *  one kind of file, the ones for the file showing. */
  paletteCommands(): Command[] {
    const active = this.workspace.activePath;
    const path = isVirtualTab(active) ? null : active;
    const states = this.menuState();
    const cells = path && isNote(path) ? this.notebooks.cellActions(path) : null;
    const file: Command[] = [];
    const global: Command[] = [];
    for (const command of this.commands()) {
      const { id, hidden, noteTitle } = command;
      if (hidden || states[id]?.enabled === false) continue;
      if (id === "stop-cell" && !cells?.canStop) continue;
      if (id === "clear-outputs" && !cells?.canClear) continue;
      if (id === "restart-sessions" && !cells?.canRestart) continue;
      if (id === "reopen-closed-tab" && !this.workspace.canReopen((p) => this.vault.has(p))) continue;
      if (command.when || command.beside) file.push(noteTitle && path && isNote(path) ? { ...command, title: noteTitle } : command);
      else global.push(command);
    }
    return [...file, ...global];
  }

  /** The native menu's items as they stand for the tab showing: those for
   *  one kind of file enabled only when they fit it (as `paletteCommands`
   *  has them), and the ticked ones (its view, the panels) on or off. */
  menuState(): Record<string, MenuItemState> {
    const active = this.workspace.activePath;
    const path = isVirtualTab(active) ? null : active;
    const pdfBeside = this.pdfBeside !== null;
    const tab = this.workspace.activeTab;
    const shown = tab && path ? shownMode(path, this.workspace.viewOf(tab)) : null;
    const locked = this.#activeLocked();
    const states: Record<string, MenuItemState> = {};
    for (const { id, when, beside, view } of COMMANDS) {
      if (!when && !beside) continue;
      const enabled = (!when || (!!path && when(path))) && (!beside || pdfBeside);
      // A locked note shows its view ticked but can't change it.
      states[id] = view ? { enabled: enabled && !locked, checked: enabled && shown === view } : { enabled };
    }
    const split = states["toggle-split-view"].enabled;
    states["toggle-split-view"] = { enabled: split && !locked, checked: split && !!tab && this.workspace.splitOf(tab) };
    states["toggle-lock"].checked = locked;
    const vault = this.vault.info !== null;
    states["toggle-left-sidebar"] = { enabled: true, checked: this.left.open };
    states["toggle-copilot"] = { enabled: vault, checked: this.copilotPlace.open };
    states["toggle-terminal"] = { enabled: vault, checked: isTerminal(active ?? "") };
    return states;
  }

  /** Every command, by menu / shortcut id, with its shortcut (as changed in
   *  Settings); the palette offers those not `hidden`. */
  commands(): CommandDef[] {
    return this.#givenCommands().map((c) => ({ ...c, shortcut: this.hotkeys.shortcut(c.id, c.shortcut) }));
  }

  /** Command id -> current shortcut, independent of active tab / lock state
   *  so global shortcut lookup and native menu syncing never rerun on tab switches. */
  shortcutCommands(): { id: string; shortcut: string | undefined }[] {
    return COMMANDS.map((c) => ({ id: c.id, shortcut: this.hotkeys.shortcut(c.id, c.shortcut) }));
  }

  /** Command `id`'s shortcut, if it has one. */
  shortcut(id: string): string | undefined {
    return this.hotkeys.shortcut(id, DEFAULT_SHORTCUTS[id]);
  }

  /** Orchid's own shortcuts, by command id. */
  defaultShortcuts(): Record<string, string | undefined> {
    return { ...DEFAULT_SHORTCUTS };
  }

  /** Give command `id` the shortcut `label` ("" for none), or Orchid's own
   *  with `reset`. A shortcut another command had is moved, and said so. */
  setHotkey(id: string, label: string | { reset: true }) {
    if (typeof label === "string" && isReserved(label)) return this.notify(`${shownLabel(label)} is kept for ${MAC ? "macOS" : "the system"}`);
    const defaults = DEFAULT_SHORTCUTS;
    const taken = typeof label === "string" ? this.hotkeys.set(id, label, defaults) : this.hotkeys.reset(id, defaults);
    const from = taken && this.#givenCommands().find((c) => c.id === taken);
    if (from) this.notify(`Moved ${shownLabel((typeof label === "string" ? label : defaults[id]) ?? "")} from ${from.title}`);
  }

  #givenCommands(): readonly CommandDef[] {
    const locked = this.#activeLocked();
    return COMMANDS.map((c) => {
      if (c.id === "toggle-lock" && locked) return { ...c, title: "Unlock file" };
      if (c.id === "restart-to-update") return { ...c, hidden: this.updateReady === null };
      return c;
    });
  }

  /** Open the quick switcher (⌘O) with `query` typed in it. */
  openSwitcher(query = "") {
    this.ui.overlay = { kind: "switcher", query };
  }

  closeOverlay() {
    this.ui.overlay = null;
  }

  /** Open the note history dialog on `path`, saving it first so the history
   *  is compared with what's typed. */
  async showHistory(path: string) {
    await this.docs.flush();
    this.ui.overlay = { kind: "history", path };
  }

  /** Put a version's `text` back into the open note, as an edit (so ⌘Z takes
   *  it out again); it saves as typing does, and the text it replaces stays
   *  a version of its own. */
  async restoreVersion(path: string, text: string, label: string) {
    const notOpen = () => this.notify(`Open “${displayName(path)}” to restore it`);
    if (this.docs.openText(path) === null) return notOpen();
    try {
      await this.#keepVersion(path);
    } catch (e) {
      return this.notify(`Couldn't restore it: ${errorMessage(e)}`);
    }
    if (!this.docs.edit(path, () => text)) return notOpen(); // closed meanwhile
    this.closeOverlay();
    this.notify(`Restored the version from ${label}`);
  }

  /** Keep the note's text, saved first, as a version of its own, so what
   *  replaces it next (a restore, a lint) can be undone from history. */
  async #keepVersion(path: string) {
    await this.docs.flush();
    await this.backend.keepNoteVersion(path);
  }

  /** Show `path`'s row in the file tree: its folders opened, scrolled to, focused. */
  showInFiles(path: string) {
    this.vault.reveal(path);
    this.left.show("files");
    this.ui.showInFiles = path;
  }

  /** Open the icon picker for a file or folder in the tree. */
  chooseIcon(path: string) {
    this.ui.overlay = { kind: "icons", path };
  }

  /** Run a menu / shortcut command by id. Returns false for unknown ids.
   *  Failures are shown as a notice (menus and shortcuts have no other way).
   *  The menu's shortcuts fire behind Orchid's dialogs too: while one asks,
   *  only quitting goes ahead; while an overlay is open, ⌘W closes it,
   *  quitting and opening an overlay go ahead, and the rest are ignored. */
  async runCommand(id: string): Promise<boolean> {
    if (id !== "quit" && this.ui.confirm) return true;
    if (id !== "quit" && this.ui.overlay !== null && !commandById.get(id)?.opensOverlay) {
      if (id === "close-tab") this.closeOverlay();
      return true;
    }
    try {
      return await this.#run(id);
    } catch (e) {
      this.notify(errorMessage(e));
      return true;
    }
  }

  async #lintFile(view: EditorView, path: string, wait: boolean): Promise<string | null> {
    const { noteTidying, tidySource, tidyView } = await import("./editor/format");
    if (isNote(path)) {
      const title = titleAbove(path);
      if (noteTidying(view, title)) {
        await this.#keepVersion(path);
        tidyView(view, title); // read again: it may have been typed in meanwhile
      }
    } else tidySource(view, path);
    const { formatterFor, formatView } = await import("./editor/codeFormat");
    return formatView(view, formatterFor(this.backend, () => path, wait), path);
  }

  async #run(id: string): Promise<boolean> {
    const command = commandById.get(id);
    if (!command) return false;
    if (!command.needsVault || this.vault.info) await this.#actions[command.id]();
    return true;
  }

  /** The active tab's path and editor, if one shows. */
  #activeEditor(): { path: string; view: EditorView } | null {
    const path = this.workspace.activePath;
    const view = path ? editorFor(path) : null;
    return path && view ? { path, view } : null;
  }

  /** What each command does (`COMMANDS` says when it's offered). */
  readonly #actions: Record<CommandId, () => unknown> = {
    "open-vault": () => this.pickAndOpen(),
    "close-vault": () => this.closeVault(),
    quit: () => this.quit(),
    "check-for-updates": () => this.updateOrchid(),
    "restart-to-update": () => this.updateReady && this.restartToUpdate(),

    "new-note": () => this.newNote(),
    "new-folder": () => this.newFolder(),
    "new-source-file": () => this.chooseSourceKind(),
    "new-drawing": () => this.newDrawing(),
    "new-notebook": () => this.chooseNotebookLanguage(),
    "new-language": () => this.chooseLanguage(),
    "new-web-link": () => this.chooseWebLink(),
    "open-web-viewer": () => (this.ui.overlay = { kind: "open-web-viewer" }),
    "daily-today": () => this.#restored && this.openToday(),
    "open-tasks": () => this.#restored && this.showOpenTasks(),

    save: async () => {
      const active = this.#activeEditor();
      if (active && isText(active.path) && !active.view.state.readOnly) await this.#lintFile(active.view, active.path, false);
      await this.flush();
    },
    "rename-note": () => this.#withFile("rename", (path) => this.editTitle(path)),
    "duplicate-file": () => this.#withFile("duplicate", (path) => this.duplicate(path)),
    "delete-note": () => this.#withFile("delete", (path) => this.remove(path)),
    "note-history": () => {
      const path = this.workspace.activePath;
      return path && isVersioned(path) ? this.showHistory(path) : this.notify("Open a note to see its history");
    },
    "copy-file-path": () => this.#withFileInVault((path) => this.copyPath(path)),
    "show-in-files": () => this.#withFileInVault((path) => this.showInFiles(path)),
    "reveal-in-finder": () => this.#withFileInVault((path) => this.revealInFinder(path)),
    "lint-note": async () => {
      const active = this.#activeEditor();
      if (!active) return this.notify("Open a note or file to format it");
      if (active.view.state.readOnly) return this.notify("Switch to editing view to format the file");
      const failed = await this.#lintFile(active.view, active.path, true);
      if (failed) this.notify(`Couldn't format ${failed}`);
    },
    "review-words": async () => {
      const path = this.workspace.activePath;
      if (path && isLanguage(path)) (await this.loadLanguages()).show(path, true);
    },
    "correct-writing": async () => {
      const path = this.workspace.activePath;
      if (!path || !isWriting(path)) return;
      if (this.#activeEditor()?.view.state.readOnly) return this.notify("Switch to editing view to correct it");
      await (await this.loadLanguages()).writing.correct(path);
    },
    "word-count": async () => {
      const active = this.#activeEditor();
      if (!active) return this.notify("Open a note to count its words");
      // The selection if there is one, else the note (its frontmatter aside).
      const { countLabel, countText, selectedText } = await import("./editor/wordCount");
      const selected = selectedText(active.view);
      const whole = active.view.state.doc.toString();
      const text = selected.trim() ? selected : isNote(active.path) ? whole.slice(frontmatterEnd(whole)) : whole;
      this.notify(countLabel(countText(text)));
    },
    "setup-environment": () => this.chooseFolderEnvironment(parentOf(this.workspace.activePath ?? "")),
    "run-file": async () => {
      if (this.copilotPlace.shownPreview) return this.previewInCopilot(this.copilotPlace.shownPreview);
      // Anything else (a note, data) has nothing to run: ⌘R does nothing.
      const path = this.workspace.activePath;
      if (path && runKind(path)) await this.runFile(path);
    },
    "compile-file": () => {
      const path = this.workspace.activePath;
      return path && canCompile(path) ? this.runFile(path, true) : this.notify("Open a source file that supports compilation.");
    },
    "import-pluto": () => this.importPluto(),
    "export-pluto": () => this.exportPluto(),
    "import-jupyter": () => this.importJupyter(),
    "export-jupyter": () => this.exportJupyter(),
    "export-pdf": () => this.exportPdf(),

    "insert-code-block": async () => {
      const active = this.#activeEditor();
      if (!active || !isNote(active.path)) return this.notify("Open a note to insert a code block");
      if (active.view.state.readOnly) return this.notify("Switch to editing view to insert a code block");
      const insert = (editorBundle() ?? (await import("./editor/fences"))).insertCodeBlock;
      insert(active.view);
      active.view.focus();
    },
    "paste-plain": () => this.backend.pastePlain(),
    "fold-all-headings": () => this.#foldHeadings(true),
    "unfold-all-headings": () => this.#foldHeadings(false),
    "run-all-cells": async () => {
      const active = this.#activeEditor();
      if (!active) return this.notify("Open a note to run its cells");
      const { runAllCells } = await import("./editor/cells");
      if (!runAllCells(active.view)) this.notify("Switch to editing or reading view to run cells");
    },
    "stop-cell": () => this.workspace.activePath && this.notebooks.stopAll(this.workspace.activePath),
    "restart-sessions": () => this.workspace.activePath && this.notebooks.restart(this.workspace.activePath),
    "clear-outputs": () => this.workspace.activePath && this.clearOutputs(this.workspace.activePath),

    "copy-page-link": async () => {
      const path = this.workspace.activePath;
      const page = path && isPdf(path) ? pdfFor(path)?.page() : undefined;
      if (!path || !page) return this.notify("Open a PDF to link to its page");
      try {
        await navigator.clipboard.writeText(pdfPageLink(path, page, this.vault.named(fileName(path))));
        this.notify(`Copied link to page ${page}`);
      } catch {
        this.notify("Couldn't use the clipboard");
      }
    },
    "clear-annotations": () => {
      const path = this.workspace.activePath;
      return path && isPdf(path) && this.clearAnnotations(path);
    },
    "show-in-pdf-beside": () => this.showInPdfBeside(),
    "pdf-next-page-beside": () => this.turnPdfBeside(1),
    "pdf-previous-page-beside": () => this.turnPdfBeside(-1),

    "lint-vault": () => this.lintVault(),
    "unused-images": () => this.unusedImages(),
    "broken-links": () => this.brokenLinks(),
    "textbook-review": () => {
      const path = this.workspace.activePath;
      if (path && isMarkdownBook(path)) this.ui.overlay = { kind: "textbook-review" };
    },
    trash: () => (this.ui.overlay = { kind: "trash" }),

    "quick-open": () => this.openSwitcher(),
    "command-palette": () => (this.ui.overlay = { kind: "palette" }),
    search: () => this.left.show("search"),
    "show-outline": () => this.left.show("outline"),
    "toggle-left-sidebar": () => this.left.toggle(),
    find: () => this.#find("find"),
    "find-replace": () => this.#find("replace"),
    "find-next": () => this.#find("next"),
    "find-previous": () => this.#find("previous"),
    "go-back": () => this.navigate(-1),
    "go-forward": () => this.navigate(1),

    "new-tab": () => {
      // The New tab comes with the quick switcher open: ↵ fills it.
      this.workspace.newTab();
      this.openSwitcher();
    },
    "close-tab": () => {
      const tab = this.workspace.activeTab;
      // No active tab: the empty New tab is showing.
      return tab ? this.closeTab(tab.id) : this.closeNewTab();
    },
    "reopen-closed-tab": () => {
      const path = this.workspace.takeClosed((p) => this.vault.has(p));
      if (path) this.open(path, { newTab: true });
    },
    "split-right": () => this.workspace.splitActive(),
    "toggle-terminal": () => this.workspace.toggleTerminal(),
    "editing-view": () => this.#changeView("editing-view", () => this.workspace.setMode("edit")),
    "toggle-reading": () => this.#changeView("toggle-reading", () => this.workspace.toggleMode("read")),
    "toggle-raw": () => this.#changeView("toggle-raw", () => this.workspace.toggleMode("raw")),
    "toggle-split-view": () => this.#changeView("toggle-split-view", () => this.workspace.toggleSplit()),
    "add-property": async () => {
      const active = this.#activeEditor();
      if (!active || !isMarkdown(active.path)) return this.notify("Open a note to add a tag or property");
      if (active.view.state.readOnly || (this.workspace.activeTab && this.workspace.viewOf(this.workspace.activeTab) === "raw")) return this.notify("Switch to editing view to add a tag or property");
      const { addProperty } = await import("./editor/propertiesWidget");
      addProperty(active.view, frontmatterEnd(active.view.state.sliceDoc()) > 0);
    },
    "toggle-lock": () => {
      const path = this.workspace.activePath;
      if (path && isMarkdown(path)) this.toggleLock(path);
    },
    "zoom-in": () => this.#zoomSaying(1),
    "zoom-out": () => this.#zoomSaying(-1),
    "zoom-reset": () => this.#zoomSaying(0),

    "toggle-copilot": () => {
      if (!copilotFocused() && this.#selectedForAsk()?.range) this.askCopilot();
      // Showing, with the caret elsewhere: to the message box, not away.
      else if (this.copilotPlace.open && !copilotFocused()) this.#toCopilot();
      else this.toggleCopilot();
    },
    "ask-copilot": () => this.askCopilot(),
    explain: () => (this.#selectedForAsk() ? this.explainSelection() : this.notify("Select some text to explain")),
    "float-copilot": () => this.moveCopilot(this.copilotPlace.untabbed === "float" ? "side" : "float"),
    "fullscreen-copilot": () => (this.copilotPlace.mode === "tab" ? this.leaveCopilotTab() : this.moveCopilot("tab")),
    "new-copilot-chat": async () => {
      this.copilotPlace.preview.close();
      this.copilotPlace.show();
      await (await this.loadCopilot()).newChat();
    },
    "new-copilot-tab": () => this.openNewCopilotTab(),

    settings: () => (this.ui.overlay = { kind: "settings" }),
    "change-theme": () => (this.ui.overlay = { kind: "theme" }),
    "change-interface-font": () => (this.ui.overlay = { kind: "interface-font" }),
    "change-file-font": () => (this.ui.overlay = { kind: "file-font" }),
    "change-code-font": () => (this.ui.overlay = { kind: "code-font" }),
    "change-font-size": () => (this.ui.overlay = { kind: "font-sizes" }),
  };

  #withFile(verb: string, act: (path: string) => unknown) {
    const path = this.#activeFile();
    return path ? act(path) : this.notify(`Open a file to ${verb} it`);
  }

  #withFileInVault(act: (path: string) => unknown) {
    const path = this.workspace.activePath;
    return path && this.vault.has(path) ? act(path) : this.notify("Open a file first");
  }

  async #foldHeadings(fold: boolean) {
    const active = this.#activeEditor();
    if (!active || !isNote(active.path)) return this.notify("Open a note to fold its headings");
    const { foldAllHeadings } = await import("./editor/folding");
    foldAllHeadings(active.view, fold);
  }

  /** Find in whatever shows: the Edit menu owns ⌘F and ⌘G in the app, so the
   *  editor never sees them. */
  #find(action: FindAction) {
    const path = this.workspace.activePath;
    if (!path) return;
    const pdf = isPdf(path) ? pdfFor(path) : null;
    const page = pdf ? null : ((showsWebsite(path) ? websiteFor(path) : null) ?? tableFor(path));
    if (pdf || page) {
      if (action === "find") pdf ? pdf.open() : page?.find();
      else if (action !== "replace") (pdf ?? page)?.step(action === "previous");
      return;
    }
    const view = isText(path) ? editorFor(path) : null;
    if (view) void import("./editor/activeActions").then(({ find }) => find(view, action));
  }

  #changeView(id: CommandId, change: () => void) {
    const path = this.workspace.activePath;
    if (!path || !commandById.get(id)?.when?.(path)) return;
    if (this.locked.has(path)) this.notify("Unlock the file to change its view");
    else change();
  }

  async #zoomSaying(step: 1 | -1 | 0) {
    await this.stepZoom(step);
    this.notify(`Zoom ${this.zoomPercent}`);
  }

  /** Show the notes `orchid://open?path=…` links from other apps ask for,
   *  one at a time and once `started` (the launch vault shown) settles,
   *  starting with any link Orchid was launched by. */
  async listenForLinks(started: Promise<unknown>) {
    if (this.#other) return () => {};
    let last = started.catch(() => {});
    const next = () => (last = last.then(() => this.openLinked()));
    const unlisten = await this.backend.onOpenRequested(next);
    next();
    return unlisten;
  }

  /** Open the note a link asked for, as a click in the file tree would,
   *  first switching to the vault it belongs to as Open Vault would. */
  async openLinked() {
    try {
      const request = await this.backend.takeOpenRequest();
      if (!request) return;
      if (this.vault.info?.root !== request.vault && !(await this.openVault(request.vault))) return;
      this.open(this.vault.canonical(request.path));
    } catch (e) {
      this.notify(`Couldn't open the link: ${errorMessage(e)}`);
    }
  }

  async listenForMenu() {
    return this.backend.onMenu((id) => void this.runCommand(id));
  }

  #onEvents(events: readonly VaultEvent[]) {
    const batchChanged: string[] = [];
    const seenChanged = new Set<string>();
    const copilots = this.#allCopilots();
    const previews = [this.copilotPlace.preview, ...[...this.copilots.values()].map((c) => c.preview)];
    const activeWorkingCopilot = copilots.find((c) => c.working);
    this.#followPaths(events);
    for (const event of events) {
      if (event.type === "modified" && event.origin === "local") {
        for (const c of copilots) c.noteUserEdit(event.path);
      }
      this.docs.apply(event);
      this.search.changed(event);
      const paths = (event.type === "renamed" ? [event.from, event.to] : "path" in event ? [event.path] : []).filter((p) => !isNote(p));
      for (const path of paths) {
        this.#agentTools?.changed(path);
        if (!seenChanged.has(path)) {
          seenChanged.add(path);
          batchChanged.push(path);
        }
      }
      if (activeWorkingCopilot && (event.type === "added" || event.type === "modified") && isPage(event.path)) {
        const recent = this.#lastPreviewed;
        if (!recent || recent.path !== event.path || Date.now() - recent.at > 400) {
          this.previewInCopilot(event.path, activeWorkingCopilot);
        }
      }
      if (event.type === "renamed") {
        this.workspace.renamed(event.from, event.to);
        this.#fresh.delete(event.from);
        this.runs.renamed(event.from, event.to);
        this.notebooks.renamed(event.from, event.to);
        for (const c of copilots) c.renamed(event.from, event.to);
        for (const p of previews) p.renamed(event.from, event.to);
      }
      // A note deleted elsewhere keeps its tab (typing recreates it) but leaves history.
      // A PDF deleted elsewhere can't be recreated here, so close its tab instead of showing a dead notice.
      if (event.type === "removed") {
        if (isPdf(event.path)) this.workspace.removed(event.path);
        else this.workspace.forget(event.path);
        for (const p of previews) p.removed(event.path);
      }
    }
    if (batchChanged.length) {
      this.changedFiles = { paths: batchChanged, seq: this.changedFiles.seq + 1 };
    }
  }
}
