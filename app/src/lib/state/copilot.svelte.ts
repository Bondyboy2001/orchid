// The copilot: one agent program for the open vault, the chat (ACP session)
// on screen and any left running behind it. Starts when its panel first
// shows; the chat, the model and other session options, the agent's
// questions (permissions), following its edits and the saved chats (history)
// live here. No DOM.
import { type AgentExit, type Backend, isBackendError } from "../ipc";
import type { TurnFile } from "@orchid/shared/gen/TurnFile";
import { inVault, isPage, isPdf } from "../paths";
import { errorMessage } from "../primitives/errorMessage";
import { imageExtension } from "../attachments";
import type { PastedImage } from "../editor/paste";
import { copilotChatKey, type KeyValueStore } from "../storage";
import { SvelteMap } from "svelte/reactivity";
import {
  AcpClient, type AgentEvent, choices, type ClientHandlers, type ConfigChoice, type ConfigOption, dispatchAgentEvents, type McpServer,
  type PermissionOutcome, type PermissionRequest, type SessionSetup, type SessionUpdate,
} from "../agent/acp";
import {
  agentsOn, allAgents, type AgentPreset, type CopilotSettings, loadSettings, MODEL_UNAVAILABLE, modelKey, parseModelKey, pickModel, saveSettings, splitCommand,
} from "../agent/agents";
import { requestedSkill, skillNames } from "../agent/skills";
import { AgentFiles } from "../agent/files";
import { type ChatMeta, type ChatUsage, chatJson, chatTitle, chatWords, newChatId, readChat, readMeta, recap, renamedNotes, usageOf } from "../agent/history";
import { INVALID_PARAMS, RpcFailure } from "../agent/rpc";
import {
  applyUpdate, editedPaths, type Item, itemId, type ToolItem, turnChanges, lastUndoable, turnFiles, turnStart, type UserItem,
} from "../agent/transcript";
import { BoundedMap } from "../boundedMap";
import { nextFrame } from "../frame";
import { ID_BASE } from "../window";
import { Aside, type Asking } from "../agent/aside";
import { ChatPreview } from "./copilotPlace.svelte";
import { CopilotHub, type TurnWrites } from "./copilotHub";
import { CopilotMessage } from "./copilotMessage";
import type { Documents } from "./documents.svelte";
import {
  AUTH_REQUIRED, blocksOf, CARRY_ON, type CodeAsk, type CodeSnippet, type Connection, type CopilotError, type CopilotStatus, errorOf, type MessageEdit,
  orchidPrimer, pastedSnippet, pastesOf, pathsOf, PDF_INLINE_LIMIT, type PromptContext, type Running, sameBlock, START_TIMEOUT_MS,
  STOP_NOTICES, STREAM_SAVE_MAX_MS, STREAM_SAVE_MS, SURVEY_TTL_MS, type Turn, undoSaying, VAULT_INSTRUCTIONS, withTimeout,
} from "./copilotHelpers";

export { CopilotHub };

interface CopilotDeps {
  backend: Backend;
  storage: KeyValueStore | null;
  root(): string | null;
  docs(): Documents;
  flush(): Promise<void>;
  reveal(path: string, written: boolean): boolean;
  context(): PromptContext | null;
  beside(): PromptContext[];
  selection(): { path: string; text: string; range?: { from: number; to: number; fromLine: number; toLine: number } } | null;
  pdfText(path: string): Promise<string>;
  nativePdf?(path: string): boolean;
  confirm(question: { title: string; items?: string[]; okLabel: string }): Promise<boolean>;
  trash(path: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  visible(): boolean;
  notify(text: string): void;
  attention(): void;
  files(): readonly string[];
  filesVersion(): number;
  /** Shared with the window's other chats. */
  hub?: CopilotHub;
  tabKey?: string;
  fresh?: boolean;
  onFocusChat?: (chatId: string) => boolean;
  /** Its page beside the chat, if something else keeps it. */
  preview?: ChatPreview;
}

/** One agent's models in the picker. */
export interface ModelGroup {
  id: string;
  name: string;
  prefix: string;
  models: ConfigChoice[];
  signIn: string | null;
}

/** Of session options, the choice of model: one agent offers several. */
function modelOf(options: ConfigOption[]): ConfigOption | null {
  const models = options.filter((o) => o.category === "model" && o.type === "select");
  return models.find((o) => o.id === "model") ?? models[0] ?? null;
}
const effortOf = (options: ConfigOption[]) => options.find((o) => o.category === "thought_level" && o.type === "select");

/** How long the agent's program is kept with nobody using the copilot. It
 *  holds 70 to 430 MB, and reopens the chat in about a second. */
const REST_AFTER_MS = 10 * 60_000;

/** Models listed as recent in the picker. */
const RECENT_MODELS = 3;

const isDefaultChoice = (c: ConfigChoice) => c.value.toLowerCase() === "default";
const modelCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
let agentIds = ID_BASE;

/** Value+name equality for model/effort option lists without JSON serialization. */
function sameChoices(a: readonly ConfigChoice[] | undefined, b: readonly ConfigChoice[]): boolean {
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].value !== b[i].value || a[i].name !== b[i].name) return false;
  }
  return true;
}

/** The longest selected text put in a message (some eight pages). */
const QUOTE_MAX = 20_000;
/** A PDF's selected text for a message: longer (a whole book, with Select
 *  all), only where it starts and ends, as the PDF goes with the message. */
function quoted(selected: string): string {
  const text = selected.trim();
  return text.length <= QUOTE_MAX ? `“${text}”` : `the text from “${text.slice(0, 200).trimEnd()}…” to “…${text.slice(-200).trimStart()}”`;
}

export class Copilot {
  status = $state<CopilotStatus>("off");
  items = $state<Item[]>([]);
  /** Session options the agent offers: model, mode, … */
  options = $state.raw<ConfigOption[]>([]);
  error = $state<CopilotError | null>(null);
  /** The message being typed (kept while the panel is hidden). */
  draft = $state("");
  /** Files attached to the next message: vault paths, or absolute paths
   *  outside the vault (dropped from Finder). */
  attachments = $state<string[]>([]);
  /** Code blocks going with the next message. */
  snippets = $state<CodeSnippet[]>([]);
  settings = $state<CopilotSettings>(loadSettings(null));
  /** The agent's name, as it calls itself. */
  agentName = $state("");
  /** When the current turn started (ms since the epoch), while busy. */
  turnStarted = $state<number | null>(null);
  /** The vault's saved chats (summaries), newest first. */
  chats = $state.raw<ChatMeta[]>([]);
  /** The chat on screen, once it has a message (saved as it goes). */
  chatId = $state<string | null>(null);
  /** The history shows in place of the chat. */
  showHistory = $state(false);
  /** Bumped to put the caret in the message box (Ask Copilot). */
  focusAsked = $state(0);
  /** A message sent while the agent starts or works: it goes once it's ready. */
  queued = $state<Turn | null>(null);
  /** The user message being edited: sending replaces it and what followed. */
  editing = $state<MessageEdit | null>(null);
  /** A reply ended while the panel was hidden. */
  unseen = $state(false);
  /** How much of the model's context the chat uses, as the agent reports it. */
  usage = $state<ChatUsage | null>(null);
  /** Open files the user left out of this chat (vault paths), until added back. */
  excluded = $state.raw<string[]>([]);
  /** Agents that said, when asked for their models, that they need signing
   *  in: listed in the model picker as such until one answers. */
  signedOut = $state.raw<string[]>([]);
  /** The chat on screen's title (null for a new, unsent one). It stays on
   *  screen whatever tab is clicked: only New chat and History change it. */
  readonly title = $derived(this.chats.find((c) => c.id === this.chatId)?.title ?? null);
  /** The chat was cut short (an edited message): the agent's session still
   *  holds what followed, so the next message starts a fresh one. */
  #rewound = false;
  /** The last message, if it failed: its notice offers to send it again. */
  #failed = $state<(Turn & { notice: number }) | null>(null);
  /** The note the message being answered went with. */
  #about: string | null = null;
  /** Each user message (by item id) as it went to the agent, for Retry. */
  #sent = new Map<number, Turn>();
  #deps: CopilotDeps;
  #files: AgentFiles;
  /** What messages say to the agent, and what this chat has already sent it. */
  #message: CopilotMessage;
  #agentId = 0;
  #agent = $state.raw<AgentPreset | null>(null);
  #client: AcpClient | null = null;
  #sessionId: string | null = null;
  #starting: Promise<void> | null = null;
  #sessionStarting: Promise<void> | null = null;
  #takesSystemPrompt = false;
  /** The agent was stopped while nobody used it (`rest`), with these options
   *  chosen: it starts again when the message box is used. */
  #rested: { id: string; value: string }[] | null = null;
  #restTimer: ReturnType<typeof setTimeout> | null = null;
  #usedAt = 0;
  /** Starting again after a rest: nothing on screen says so. */
  waking = $state(false);
  /** The agent can reopen an earlier session (`session/load`). */
  #loadsSessions = false;
  /** Orchid's tools, for the agent's sessions. */
  #tools: McpServer[] = [];
  /** Replies carrying on behind the chat on screen, by session. */
  #running = new SvelteMap<string, Running>();
  /** Sessions whose messages have reached the agent: from then, leaving
   *  the chat leaves its reply running. */
  #prompting = new Set<string>();
  /** The chat on screen's summary. */
  #meta: ChatMeta | null = null;
  /** The saved chat the agent's session holds (null: none yet). */
  #sessionChat: string | null = null;
  /** A reopened chat's session, being loaded before its next message. */
  #joining: Promise<void> = Promise.resolve();
  /** Initial `loadChats()` promise so `#start()` can resume the last chat directly. */
  #chatsLoaded: Promise<void> = Promise.resolve();
  #saveTimer: ReturnType<typeof setTimeout> | null = null;
  /** Chats changed since they were last saved. */
  #unsaved = new Set<ChatMeta>();
  /** The storage key and chat last remembered as on screen. */
  #shownId = "";
  /** Files opened for the agent this turn (each is followed once). */
  #followed = new Set<string>();
  /** Streamed reply and thinking text not shown yet: it is shown once per
   *  frame, not once per chunk (a reply arrives in hundreds of pieces). */
  #streamed: SessionUpdate[] = [];
  /** Turns whose checkpoint is being closed (the files they changed found). */
  #closing = new WeakMap<UserItem, Promise<void>>();
  /** The page running beside this chat. */
  readonly preview: ChatPreview;
  /** Optional `.orchid/copilot.md` vault instructions loaded on start. */
  #vaultInstructions = "";
  skills = $state.raw(skillNames([]));
  #frameAsked = false;
  #hub: CopilotHub;
  /** The turn each session is answering, on screen or behind it. */
  #turns = new Map<string, TurnWrites>();
  /** Paths the user edited during each turn still running (left out of what the turn changed). */
  #turnUserEdited = new Map<UserItem, Set<string>>();
  #stopUserEdit: (() => void) | null = null;
  /** Per-instance agent & model preference so tabs can run different models independently. */
  #preferredAgent = $state.raw<string | null>(null);
  #preferredModels = $state.raw<Record<string, string>>({});

  readonly #agentList = $derived(agentsOn(this.settings));
  readonly #unavailable = $derived(new Set(this.settings.unavailable));

  #agents(): AgentPreset[] {
    return this.#agentList;
  }

  #agentById(id: string | undefined): AgentPreset {
    const list = this.#agents();
    return list.find((a) => a.id === id) ?? list[0];
  }

  #isOn(id: string): boolean {
    return this.#agents().some((a) => a.id === id);
  }

  /** The agent to start: this chat's, unless it's turned off. */
  #chosenAgent(): AgentPreset {
    const own = this.#preferredAgent;
    return this.#agentById(own && this.#isOn(own) ? own : this.defaultAgent);
  }

  /** Every agent, for Settings to turn on and off. */
  get providers(): { id: string; name: string; on: boolean }[] {
    return allAgents(this.settings).map(({ id, name }) => ({ id, name, on: this.#isOn(id) }));
  }

  /** Turn agent `id` on or off (the last one on stays on). Chats on one
   *  turned off carry on with another, once any reply under way ends. */
  setProvider(id: string, on: boolean) {
    if (!on && this.#agents().every((a) => a.id === id)) return;
    const others = (this.settings.off ?? []).filter((o) => o !== id);
    this.configure({ off: on ? others : [...others, id] });
    if (!on) for (const copilot of this.#hub.instances) void copilot.#leaveOff();
  }

  /** Move off an agent that is turned off, if nothing is running on it. */
  async #leaveOff() {
    const id = this.#agent?.id;
    if (!id || this.#isOn(id)) return;
    this.#aside?.stop();
    await (this.#starting ?? this.#sessionStarting);
    if (this.#agent?.id !== id || this.#isOn(id) || this.working || this.#running.size) return;
    const ready = this.status === "ready";
    this.#stopProcess();
    this.#agent = null;
    this.options = [];
    this.error = null;
    this.status = "off";
    if (ready) await this.start();
  }

  constructor(deps: CopilotDeps) {
    this.#deps = deps;
    this.preview = deps.preview ?? new ChatPreview();
    this.#hub = deps.hub ?? new CopilotHub();
    this.#hub.register(this);
    this.#stopUserEdit = deps.docs().onUserEdit((path) => this.noteUserEdit(path));
    this.settings = loadSettings(deps.storage);
    this.#files = new AgentFiles({
      backend: deps.backend,
      root: deps.root,
      docs: deps.docs,
      edited: (path, sessionId) => {
        this.#turns.get(sessionId)?.edited.add(path);
        if (sessionId === this.#sessionId) this.#follow(path, true);
      },
      pdfText: (path) => deps.pdfText(path),
      nativePdf: deps.nativePdf,
      trash: (path) => deps.trash(path),
      rename: deps.rename,
      about: (sessionId) => this.#running.get(sessionId)?.about ?? (sessionId === this.#sessionId ? this.#about : null),
      files: deps.files,
      filesVersion: deps.filesVersion,
    });
    this.#message = new CopilotMessage({
      backend: deps.backend,
      files: this.#files,
      pageMarks: this.#hub.pdfPageMarks,
      sessionId: () => this.#sessionId ?? "",
      primer: () => this.#primer(),
    });
  }

  dispose() {
    this.#stopProcess();
    this.#aside?.stop();
    this.#stopUserEdit?.();
    this.#stopUserEdit = null;
    this.#hub.unregister(this);
  }

  /** `path` was changed by the user through Orchid: no running turn's undo
   *  takes it back. */
  noteUserEdit(path: string) {
    for (const edited of this.#turnUserEdited.values()) edited.add(path);
  }

  /** The model new chats start with, unless its agent is turned off. */
  get defaultModel(): string | undefined {
    const key = this.settings.defaultModel;
    return key && this.#isOn(parseModelKey(key).agent) ? key : undefined;
  }

  get defaultAgent() {
    return this.defaultModel ? parseModelKey(this.defaultModel).agent : this.#agentById(this.settings.agent).id;
  }

  #modelFor(agent: string) {
    const pinned = this.settings.defaultModel && parseModelKey(this.settings.defaultModel);
    return this.#preferredModels[agent] ?? (pinned && pinned.agent === agent ? pinned.value : this.settings.models[agent]);
  }

  /** The model `agent`'s chats will be switched to, as far as is known
   *  before it starts (from the models it offered last time). */
  #startingModel(agent: AgentPreset): string | null {
    const listed = (this.settings.catalog[agent.id] ?? []).map((c) => c.value);
    return pickModel(listed, this.#modelFor(agent.id), "");
  }

  get shownName(): string {
    const agent = this.#agent ?? this.#chosenAgent();
    const pick = this.#startingModel(agent);
    return (this.settings.catalog[agent.id] ?? []).find((c) => c.value === pick)?.name ?? this.agentName;
  }

  /** The active note/PDF that will be sent implicitly with the next message
   *  (null if left out or none open). */
  get activeContext(): PromptContext | null {
    const active = this.#deps.context();
    return active && this.excluded.includes(active.path) ? null : active;
  }

  /** The open files, the active one first: each goes with the next message
   *  unless it was left out. */
  get openFiles(): { file: PromptContext; sent: boolean }[] {
    const active = this.#deps.context();
    const beside = this.#deps.beside().filter((c) => c.path !== active?.path);
    const attached = new Set(this.attachments);
    return [...(active ? [active] : []), ...beside]
      .filter((file) => !attached.has(file.path))
      .map((file) => ({ file, sent: !this.excluded.includes(file.path) }));
  }

  /** Leave open file `path` out of this chat's messages. */
  exclude(path: string) {
    if (!this.excluded.includes(path)) this.excluded = [...this.excluded, path];
  }

  /** Send open file `path` again. */
  include(path: string) {
    if (this.excluded.includes(path)) this.excluded = this.excluded.filter((p) => p !== path);
  }

  /** The model option, if the agent offers a choice of models. */
  readonly modelOption = $derived(modelOf(this.options));

  /** Options shown beside the model: reasoning effort, without "Default"
   *  (Claude Code's: the levels themselves are clearer). */
  readonly otherOptions = $derived(
    this.options
      .filter((o) => o.category === "thought_level" && o.type === "select")
      .map((o) => ({ ...o, options: choices(o).filter((c) => !isDefaultChoice(c) || c.value === o.currentValue) }))
      .filter((o) => o.options.length > 1),
  );

  /** Every agent's models (keyed by `modelKey`), under its name. An agent
   *  that needs signing in lists none, and its `signIn` key starts it, which
   *  says how. */
  readonly modelGroups = $derived.by((): ModelGroup[] => {
    const option = this.modelOption;
    const current = this.#agent;
    // Live and cached models are filtered alike.
    return this.#agentList.flatMap((agent) => {
      const live = agent.id === current?.id && option;
      const listed = live ? this.#offered(agent, choices(option)) : this.#offered(agent, this.settings.catalog[agent.id] ?? []);
      const signIn = !listed.length && this.signedOut.includes(agent.id) ? modelKey(agent.id, "") : null;
      if (!listed.length && !signIn) return [];
      const models = listed
        .map((c) => ({ value: modelKey(agent.id, c.value), name: c.name }))
        .sort((a, b) => modelCollator.compare(a.name, b.name));
      return [{ id: agent.id, name: agent.name, prefix: agent.prefix, models, signIn }];
    });
  });

  readonly #modelChoices = $derived(
    this.modelGroups
      .flatMap(({ name, prefix, models, signIn }) =>
        signIn ? [{ value: signIn, name: `${name} (not signed in)` }] : models.map((m) => ({ ...m, name: prefix + m.name })))
      .sort((a, b) => modelCollator.compare(a.name, b.name)),
  );

  /** The models of `modelGroups` in one list, each named with its agent. */
  modelChoices(): ConfigChoice[] {
    return this.#modelChoices;
  }

  /** The model option as the picker shows it: every agent's models, A to Z, the one
   *  in use chosen. */
  readonly modelPicker = $derived.by((): ConfigOption | null => {
    const option = this.modelOption;
    const agent = this.#agent;
    const models = this.#modelChoices;
    if (option && agent) return { ...option, currentValue: modelKey(agent.id, option.currentValue), options: models };
    // Not running (it couldn't start, say): another can still be picked.
    if (!models.length || this.status === "starting") return null;
    const chosen = this.#chosenAgent().id;
    return { id: "model", name: "Model", category: "model", type: "select", currentValue: modelKey(chosen, this.#modelFor(chosen) ?? ""), options: models };
  });

  /** Use model `key` (from `modelChoices`): another agent's starts that
   *  agent in place of this one, the chat carrying on. */
  async chooseModel(key: string) {
    const { agent, value } = parseModelKey(key);
    const model = this.modelOption;
    if (agent === this.#agent?.id && model && this.#client) {
      this.#usedModel(key);
      return this.setOption(model.id, value);
    }
    if (!this.#agents().some((a) => a.id === agent)) return;
    if (this.status === "busy") {
      this.#deps.notify("Wait for the reply to end, or stop it, to switch to another agent's model");
      return;
    }
    if (this.#running.size) {
      this.#deps.notify("Another chat is still running");
      return;
    }
    this.#preferredAgent = agent;
    // A signed-out agent's entry names no model: it's tried, not remembered.
    if (value) {
      this.#preferredModels = { ...this.#preferredModels, [agent]: value };
      this.settings.agent = agent;
      this.settings.models[agent] = value;
      this.#usedModel(key);
      this.#saveSettings();
    }
    await this.reconnect();
  }

  /** Stop the agent and start it again, the chat on screen carrying on. */
  async reconnect() {
    this.#stopProcess();
    this.error = null;
    this.status = "off";
    await this.start();
  }

  /** The chats whose replies carry on behind the one on screen (ids). */
  get runningChats(): string[] {
    return [...this.#running.values()].map((r) => r.meta.id);
  }

  #runningChat(id: string): Running | undefined {
    return [...this.#running.values()].find((r) => r.meta.id === id);
  }

  /** The vault path of `path` (absolute, or relative to the vault); throws outside it. */
  vaultPath(path: string): string {
    return this.#files.vaultPath(path);
  }
  /** `path` as the vault names it, or as it is if outside the vault. */
  #shownPath(path: string): string {
    try {
      return this.#files.vaultPath(path);
    } catch {
      return path;
    }
  }

  /** Start the agent and a chat, if not running yet. */
  start(): Promise<void> {
    if (this.status === "ready" || this.status === "busy") return Promise.resolve();
    if (this.#client) return this.#starting ?? this.#sessionStarting ?? Promise.resolve();
    this.#starting ??= this.#start().finally(() => (this.#starting = null));
    return this.#starting;
  }

  /** Start the agent before it's asked for, unless it has stopped (why
   *  stays on screen till the user tries again) or rests (`wake` ends that). */
  startAhead(): Promise<void> {
    return this.status === "off" && !this.#rested ? this.start() : Promise.resolve();
  }

  /** The copilot is being used: its agent, if resting, starts again, so it's
   *  most likely ready by the time a message is sent. */
  wake() {
    this.#usedAt = Date.now();
    if (this.#rested && this.status === "off") void this.start();
  }

  /** Stop the agent's program while nobody needs it, the chat staying as it
   *  is on screen. Not while it works or something it started still runs, nor
   *  if it couldn't reopen the chat. */
  async rest() {
    const id = this.#agentId;
    if (!this.#mayRest() || !(await this.#deps.backend.agentIdle(id).catch(() => false))) return;
    // (It may have been given something to do meanwhile.)
    if (id !== this.#agentId || !this.#mayRest()) return;
    const chosen = this.options.filter((o) => o.category === "thought_level").map((o) => ({ id: o.id, value: o.currentValue }));
    this.#stopProcess();
    this.status = "off";
    this.#rested = chosen;
  }

  #mayRest(): boolean {
    return this.status === "ready" && !!this.#client && !this.#running.size && !this.queued && (!this.#meta || this.#canLoad(this.#meta));
  }

  /** Rest once unused for `REST_AFTER_MS` (looked at again as long after, if
   *  it's busy then). */
  #restLater(wait = REST_AFTER_MS) {
    if (this.#restTimer) clearTimeout(this.#restTimer);
    this.#restTimer = setTimeout(() => {
      const left = this.#usedAt + REST_AFTER_MS - Date.now();
      if (left <= 0) void this.rest();
      if (this.#client) this.#restLater(left > 0 ? left : REST_AFTER_MS);
    }, wait);
  }

  #makeClient(id: number): AcpClient {
    return new AcpClient({
      request: (method, params) => this.#deps.backend.agentRequest(id, method, params),
      notify: (method, params) => void this.#deps.backend.agentNotify(id, method, params).catch(() => {}),
    });
  }

  #dispatchEvents(id: number, events: AgentEvent[], handlers: ClientHandlers) {
    dispatchAgentEvents(events, handlers, (reqId, result, error) =>
      this.#deps.backend.agentReply(id, reqId, result, error).catch(() => {}),
    );
  }

  async #start() {
    const root = this.#deps.root();
    if (!root) return;
    if (this.#client) this.#stopProcess();
    const agent = this.#chosenAgent();
    const rested = agent === this.#agent ? this.#rested : null;
    this.#rested = null;
    this.waking = !!rested;
    const [program, ...args] = splitCommand(agent.command);
    const id = ++agentIds;
    this.#agentId = id;
    this.#agent = agent;
    this.#sessionId = null;
    this.status = "starting";
    this.error = null;
    this.agentName = agent.name;
    // (After a rest the model stays shown while it starts.)
    if (!rested) this.options = [];
    const client = this.#makeClient(id);
    const handlers: ClientHandlers = {
      update: (sessionId, update) => this.#update(sessionId, update),
      requestPermission: (request) => this.#ask(request),
      readTextFile: (request) => this.#files.read(request),
      writeTextFile: (request) => this.#files.write(request),
    };
    this.#client = client;
    const files = agent.files?.(this.#startingModel(agent)) ?? {};
    this.#deps.backend.startAgent(id, program, args, Object.entries(agent.env ?? {}), Object.entries(files), (events) => this.#dispatchEvents(id, events, handlers)).then(
      (exit) => this.#ended(id, exit),
      (e: unknown) => this.#ended(id, null, e),
    );
    try {
      const [init, tools, extra, paths] = await Promise.all([
        withTimeout(client.initialize(), START_TIMEOUT_MS, `${agent.name} didn't answer. Is “${agent.command}” an ACP agent?`),
        this.#deps.backend.copilotTools().catch(() => null),
        this.#deps.backend.readNote(VAULT_INSTRUCTIONS).then((n) => n.text, () => ""),
        this.#deps.backend.skillList().catch(() => []),
        this.#chatsLoaded.catch(() => {}),
      ]);
      if (this.#agentId !== id) return;
      this.skills = skillNames(paths);
      this.#vaultInstructions = extra;
      this.agentName = init.agentInfo?.title || agent.name;
      this.#message.embeds = init.agentCapabilities?.promptCapabilities?.embeddedContext ?? false;
      this.#message.images = init.agentCapabilities?.promptCapabilities?.image ?? false;
      this.#loadsSessions = init.agentCapabilities?.loadSession ?? false;
      this.#takesSystemPrompt = !!init.agentCapabilities?.sessionCapabilities?.systemPrompt;
      this.#tools = tools ? [{ name: "orchid", ...tools, env: [] }] : [];
      const meta = this.#meta;
      await this.#openSession(client, root, meta && this.#canLoad(meta) ? meta : null);
      if (rested) await this.#chooseAgain(client, rested);
      if (this.#agentId !== id) return;
      this.status = "ready";
      this.#usedAt = Date.now();
      this.#restLater();
    } catch (e) {
      // (The process may have ended first, with a better explanation.)
      if (this.#agentId === id && !this.#is("error")) this.#startFailed(e);
    } finally {
      if (this.#agentId === id || !this.#agentId) this.waking = false;
    }
  }

  /** Put back the options chosen before a rest that the agent forgot. */
  async #chooseAgain(client: AcpClient, chosen: { id: string; value: string }[]) {
    for (const { id, value } of chosen) {
      if (this.#client !== client) return;
      const option = this.options.find((o) => o.id === id);
      if (option && option.currentValue !== value && choices(option).some((c) => c.value === value)) await this.setOption(id, value);
    }
  }

  /** The on-screen chat's context usage, kept with it. */
  #setUsage(usage: ChatUsage | null) {
    this.usage = usage;
    if (!this.#meta) return;
    if (usage) this.#meta.usage = usage;
    else delete this.#meta.usage;
  }

  async #newSession(client: AcpClient, root: string) {
    const session = await withTimeout(client.newSession(root, this.#tools, this.#setup()), START_TIMEOUT_MS, "The agent didn't start a chat.");
    if (this.#client !== client) return;
    this.#sessionId = session.sessionId;
    this.#sessionChat = null;
    if (this.#agent) this.#setSignedOut(this.#agent.id, false);
    this.#setUsage(null);
    this.#message.forget();
    this.options = session.configOptions ?? [];
    await this.#rememberModel(client);
    if (this.#client !== client) return;
    const level = this.settings.defaultEffort;
    const effort = effortOf(this.options);
    if (level && effort && effort.currentValue !== level && choices(effort).some((c) => c.value === level)) {
      await this.setOption(effort.id, level);
      if (this.#client !== client) return;
    }
    await this.#workMode(client);
  }

  /** Reopen session `id` (the agent's replay of it is not shown: its
   *  updates name a session that isn't ours until it answers). */
  async #loadSession(client: AcpClient, root: string, id: string) {
    const loaded = await withTimeout(client.loadSession(id, root, this.#tools, this.#setup()), START_TIMEOUT_MS, "The agent didn't reopen the chat.");
    if (this.#client !== client) return;
    this.#sessionId = id;
    const meta = this.#meta?.sessionId === id ? this.#meta : null;
    this.usage = meta?.usage ?? null;
    this.#message.forget();
    if (meta?.sent?.session === id) this.#message.recall(meta.sent);
    if (loaded?.configOptions?.length) this.options = loaded.configOptions;
    await this.#rememberModel(client);
    if (this.#client !== client) return;
    await this.#workMode(client);
  }

  #primer(): string {
    return orchidPrimer(this.#tools.length > 0, this.#vaultInstructions, this.#agent?.toolsInFiles);
  }

  #setup(): SessionSetup {
    return {
      systemPrompt: this.#takesSystemPrompt ? this.#primer() : undefined,
      meta: this.#agent?.sessionMeta,
    };
  }

  async #rememberModel(client: AcpClient) {
    if (this.#client !== client) return;
    const model = this.modelOption;
    const agent = this.#agent;
    if (!model || !agent) return;
    this.#catalogue(agent, model, this.options);
    const offered = this.#offered(agent, choices(model)).map((c) => c.value);
    const pick = pickModel(offered, this.#modelFor(agent.id), model.currentValue);
    if (pick && model.currentValue !== pick) await this.setOption(model.id, pick).catch(() => {});
  }

  /** The models of `models` that `agent` offers, less those that said they
   *  can't be used. */
  #offered(agent: AgentPreset, models: ConfigChoice[]): ConfigChoice[] {
    const blocked = this.#unavailable;
    const offered = agent.offers(models);
    return blocked.size ? offered.filter((c) => !blocked.has(modelKey(agent.id, c.value))) : offered;
  }

  /** Keep the models `agent` offers, to list while another runs. */
  #catalogue(agent: AgentPreset, model: ConfigOption, options: ConfigOption[]) {
    const effort = effortOf(options);
    const levels = effort ? choices(effort).filter((c) => !isDefaultChoice(c)).map(({ value, name }) => ({ value, name })) : [];
    const offered = agent.offers(choices(model)).map(({ value, name }) => ({ value, name }));
    const sameLevels = sameChoices(this.settings.efforts?.[agent.id], levels);
    const sameCatalog = sameChoices(this.settings.catalog[agent.id], offered);
    const now = Date.now();
    const lastSurveyed = this.settings.surveyedAt?.[agent.id] ?? 0;
    const freshStamp = lastSurveyed > 0 && now - lastSurveyed < SURVEY_TTL_MS / 4;
    if (sameLevels && sameCatalog && freshStamp) return;
    if (!sameLevels) this.settings.efforts = { ...this.settings.efforts, [agent.id]: levels };
    if (!sameCatalog) this.settings.catalog[agent.id] = offered;
    this.settings.surveyedAt = { ...(this.settings.surveyedAt ?? {}), [agent.id]: now };
    this.#saveSettings();
  }

  /** Ask the agents not running which models they offer (each once a run,
   *  when the model list opens): each starts, opens a chat and is stopped.
   *  One that isn't installed or signed in keeps what it offered before.
   *  Skips agents whose cached catalog is still fresh within `SURVEY_TTL_MS`. */
  async surveyModels(force = false) {
    const root = this.#deps.root();
    if (!root) return;
    const now = Date.now();
    const surveyed = this.#hub.surveyed;
    const agents = this.#agents().filter((a) => {
      if (a.id === this.#agent?.id) return false;
      if (!force && surveyed.has(a.id)) return false;
      const last = this.settings.surveyedAt?.[a.id] ?? 0;
      const hasCached = (this.settings.catalog[a.id]?.length ?? 0) > 0;
      if (!force && this.settings.efforts?.[a.id] && hasCached && now - last < SURVEY_TTL_MS) {
        surveyed.add(a.id);
        return false;
      }
      return true;
    });
    for (const agent of agents) surveyed.add(agent.id);
    await Promise.all(agents.map((agent) => this.#listModels(agent, root).catch(() => {})));
  }

  async #listModels(agent: AgentPreset, root: string) {
    const [program, ...args] = splitCommand(agent.command);
    const id = ++agentIds;
    const client = this.#makeClient(id);
    const refuse = () => Promise.reject(new RpcFailure(INVALID_PARAMS, "Orchid is only listing models"));
    const handlers: ClientHandlers = {
      update: () => {},
      requestPermission: () => Promise.resolve({ outcome: "cancelled" }),
      readTextFile: refuse,
      writeTextFile: refuse,
    };
    void this.#deps.backend.startAgent(id, program, args, Object.entries(agent.env ?? {}), Object.entries(agent.files?.(null) ?? {}), (events) => this.#dispatchEvents(id, events, handlers)).catch(() => {});
    try {
      await withTimeout(client.initialize(), START_TIMEOUT_MS, "No answer");
      const session = await withTimeout(client.newSession(root, [], { meta: agent.sessionMeta }), START_TIMEOUT_MS, "No answer").catch((e: unknown) => {
        if (e instanceof RpcFailure && e.code === AUTH_REQUIRED) this.#setSignedOut(agent.id, true);
        throw e;
      });
      this.#setSignedOut(agent.id, false);
      const options = session.configOptions ?? [];
      const model = modelOf(options);
      if (model) this.#catalogue(agent, model, options);
    } finally {
      void this.#deps.backend.stopAgent(id).catch(() => {});
    }
  }

  #setSignedOut(agent: string, out: boolean) {
    if (out === this.signedOut.includes(agent)) return;
    this.signedOut = out ? [...this.signedOut, agent] : this.signedOut.filter((a) => a !== agent);
  }

  /** The agent works rather than plans: a planning mode moves to its first other one. */
  async #workMode(client: AcpClient) {
    if (this.#client !== client) return;
    const mode = this.options.find((o) => o.category === "mode");
    if (!mode) return;
    const isPlan = (value: string, name = "") => /plan/i.test(`${value} ${name}`);
    const work = choices(mode).find((c) => !isPlan(c.value, c.name));
    if (work && isPlan(mode.currentValue)) await this.setOption(mode.id, work.value).catch(() => {});
  }

  #startFailed(e: unknown) {
    const agent = this.#agent;
    if (e instanceof RpcFailure && e.code === AUTH_REQUIRED) {
      if (agent) this.#setSignedOut(agent.id, true);
      this.#setError({
        title: `Sign in to ${agent?.name ?? "the agent"}`,
        detail: e.message,
        hint: agent?.login ? `Run \`${agent.login}\` in Terminal, then try again.` : null,
      });
    } else {
      this.#setError({ title: `${agent?.name ?? "The agent"} couldn't start`, detail: errorMessage(e), hint: null });
    }
    this.#stopProcess();
  }

  #ended(id: number, exit: AgentExit | null, failure?: unknown) {
    if (id !== this.#agentId) return;
    this.#client = null;
    this.#sessionId = null;
    if (exit?.stopped) {
      if (this.status !== "error") this.status = "off";
      return;
    }
    const agent = this.#agent;
    if (isBackendError(failure, "cantRun")) {
      this.#setError({
        title: `${agent?.name ?? "The agent"} isn't installed`,
        detail: failure.message,
        hint: agent?.install ? `Install it with \`${agent.install}\`` : null,
      });
      return;
    }
    const detail = exit ? exit.stderr || `It exited with code ${exit.code ?? "?"}.` : errorMessage(failure);
    const login = /auth|log ?in|sign ?in|credential|api key/i.test(detail) && agent?.login;
    this.#setError({
      title: `${agent?.name ?? "The agent"} stopped`,
      detail,
      hint: login ? `Run \`${agent.login}\` in Terminal, then try again.` : null,
    });
  }

  /** `status` read afresh (after an await, TypeScript's narrowing is stale). */
  #is(status: CopilotStatus) {
    return this.status === status;
  }

  #setError(error: CopilotError) {
    this.error = error;
    this.status = "error";
  }

  /** Send the draft (or `text`) to the agent. While the agent works it
   *  waits (`queued`) for the reply to end; while it starts, for it to be ready. */
  async send(text = this.draft) {
    const message = text.trim();
    // Pasted text can go alone, with nothing typed.
    if (!message && !(text === this.draft && pastesOf(this.snippets).length)) return;
    const turn = this.#take(text, message);
    if (this.status === "busy") return this.#queue(turn);
    const agent = this.status === "starting" ? null : this.#connection();
    if (agent) return this.#dispatch(agent, turn);
    // Held till the agent is ready (back in the box if it doesn't start), so
    // ↵ again meanwhile adds to it rather than sending it twice.
    this.#queue(turn);
    await this.start();
    // Another send waiting on the start may have sent it already.
    if (!this.#is("busy")) await this.#afterTurn(this.#is("ready"));
  }

  #besideContext(): PromptContext[] {
    const active = this.#deps.context()?.path;
    return this.#deps.beside().filter((c) => c.path !== active && !this.excluded.includes(c.path));
  }

  /** The message `text` with what goes with it: the active note and, from
   *  the draft, its attachments (the draft is cleared). */
  #take(text: string, message: string): Turn {
    const fromDraft = text === this.draft;
    const turn = this.#turnFor(message, fromDraft ? this.attachments : [], fromDraft ? this.snippets : []);
    if (fromDraft) {
      this.draft = "";
      this.attachments = [];
      this.snippets = [];
    }
    return turn;
  }

  /** `message` with the files open now, then `attached` but for those. */
  #turnFor(message: string, attached: string[], snippets: CodeSnippet[]): Turn {
    // A file attached by hand goes, left out or not.
    const context = this.activeContext;
    const beside = this.#besideContext();
    const open = new Set([context?.path, ...beside.map((c) => c.path)]);
    return { message, context, beside, attached: attached.filter((p) => !open.has(p)), snippets };
  }

  /** Show `turn` as the user's message and have the agent answer it. */
  async #dispatch(agent: Connection, turn: Turn) {
    const earlier = this.items.slice();
    this.showHistory = false;
    const id = itemId();
    this.#sent.set(id, turn);
    const pasted = pastesOf(turn.snippets);
    const blocks = blocksOf(turn.snippets);
    const error = errorOf(turn.snippets);
    this.items.push({
      kind: "user",
      id,
      text: turn.message,
      context: pathsOf(turn),
      ...(pasted.length ? { pasted } : {}),
      ...(blocks.length ? { blocks } : {}),
      ...(error ? { error } : {}),
    });
    await this.#turn(agent, turn, earlier);
  }

  /** Hold `turn` until the reply ends (with any message already held). */
  #queue(turn: Turn) {
    const held = this.queued;
    this.queued = held
      ? {
          message: [held.message, turn.message].filter(Boolean).join("\n\n"),
          context: held.context ?? turn.context,
          beside: [...new Map([...held.beside, ...turn.beside].map((c) => [c.path, c])).values()].filter((c) => c.path !== (held.context ?? turn.context)?.path),
          attached: [...new Set([...held.attached, ...turn.attached])],
          snippets: [...held.snippets, ...turn.snippets],
        }
      : turn;
  }

  /** Put the held message back in the message box. */
  unqueue() {
    const held = this.queued;
    if (!held) return;
    this.queued = null;
    this.draft = [held.message, this.draft.trim()].filter(Boolean).join("\n\n");
    this.attachments = [...new Set([...held.attached, ...this.attachments])];
    this.snippets = [...held.snippets, ...this.snippets];
    this.focusAsked++;
  }

  /** After a turn: send the held message if the reply ended well, else
   *  hand it back to the message box. */
  async #afterTurn(ok: boolean) {
    const held = this.queued;
    if (!held) return;
    const agent = ok ? this.#connection() : null;
    if (!agent) {
      this.unqueue();
      return;
    }
    this.queued = null;
    await this.#dispatch(agent, held);
  }

  /** An answer under way, or the agent starting. */
  get working() {
    return this.status === "busy" || this.status === "starting";
  }

  /** Send what's in the message box: in place of the message being edited, if any. */
  async submit() {
    const message = this.draft.trim();
    if (this.editing && (message || pastesOf(this.snippets).length)) return this.#sendEdit(message);
    return this.send();
  }

  /** Put user message `id` back in the message box to be edited, what was
   *  there put aside till the edit is sent or cancelled. */
  async edit(id: number) {
    const item = this.items.find((i): i is UserItem => i.kind === "user" && i.id === id);
    if (!item || this.working || !(await this.#mayUndoFrom(id))) return;
    const turn = this.#sent.get(id);
    const aside = this.editing?.aside ?? { draft: this.draft, attachments: this.attachments, snippets: this.snippets };
    this.editing = { id, aside };
    this.draft = item.text;
    // Only files attached by hand: the open tabs that went along go again
    // anyway, and a snippet's card stands for its note.
    this.attachments = (turn ?? this.#turnFor("", item.context, [])).attached.slice();
    this.snippets = turn?.snippets.slice() ?? (item.pasted ?? []).map(pastedSnippet);
    this.focusAsked++;
  }

  /** Asking message `id` again undoes what its turn and those after changed:
   *  true if there's nothing to undo or the user agrees. */
  async #mayUndoFrom(id: number): Promise<boolean> {
    const at = this.items.findIndex((i) => i.id === id);
    const files = new Set<string>();
    this.items.forEach((item, i) => {
      if (i >= at && item.kind === "user" && !item.undone) for (const path of turnFiles(this.items, i)) files.add(this.#shownPath(path));
    });
    if (!files.size) return true;
    const ok = await this.#deps.confirm({ title: "Undo the copilot's changes since this message?", items: [...files], okLabel: "Undo changes" });
    return ok && !this.working && this.items.some((i) => i.id === id);
  }

  cancelEdit() {
    const edit = this.editing;
    if (!edit) return;
    this.editing = null;
    this.draft = edit.aside.draft;
    this.attachments = edit.aside.attachments;
    this.snippets = edit.aside.snippets;
  }

  /** Send the box's message in place of the one being edited: what followed it goes. */
  async #sendEdit(message: string) {
    const edit = this.editing;
    if (!edit || this.working) return;
    const agent = this.#connection() ?? (await this.#connect());
    if (!agent || this.editing !== edit) return;
    const at = this.items.findIndex((i) => i.id === edit.id);
    const turn = this.#turnFor(message, this.attachments, this.snippets);
    this.cancelEdit();
    if (at >= 0) await this.#rewindTo(at, at);
    await this.#dispatch(agent, turn);
  }

  /** Cut the chat back to its first `end` items (a turn asked again, or
   *  undone), the files the cut turns (from item `at`) changed put back. */
  async #rewindTo(at: number, end: number) {
    const status = this.status;
    this.status = "busy"; // nothing else starts while the files go back
    try {
      const { undone, kept } = await this.#rewind(at);
      this.items = this.items.slice(0, end);
      this.#rewound = true;
      const said = undoSaying(undone, kept);
      if (said) this.#notice(said.text, said.tone);
    } finally {
      this.status = status;
    }
  }

  /** Put back what the turns from item `at` on changed, the newest first (a
   *  message about to be replaced or asked again); the files changed since,
   *  left as they are. */
  async #rewind(at: number): Promise<{ undone: string[]; kept: string[] }> {
    const undone = new Set<string>();
    const kept = new Set<string>();
    for (let i = this.items.length - 1; i >= at; i--) {
      const item = this.items[i];
      if (item.kind !== "user" || item.undone) continue;
      const turn = await this.#undoChanges(i);
      for (const path of turn.undone) undone.add(path);
      for (const path of turn.kept) kept.add(path);
    }
    return { undone: [...undone], kept: [...kept] };
  }

  /** Undo the latest turn that changed files (/undo): what it and the
   *  turns after changed goes back (files changed since are left), and the
   *  chat is cut back to before its message. False if there is none.
   *  Again, it undoes the turn before. */
  async undoLast(): Promise<boolean> {
    if (this.working) return false;
    await this.#waitClosing();
    const at = lastUndoable(this.items);
    if (at < 0) return false;
    this.cancelEdit();
    await this.#rewindTo(at, at);
    this.#save();
    return true;
  }

  /** Undo changes from user message `id` onward (used by the per-turn Undo button). */
  async undoTurn(id: number): Promise<boolean> {
    if (this.working) return false;
    await this.#waitClosing();
    const at = this.items.findIndex((i) => i.kind === "user" && i.id === id);
    if (at < 0 || !turnFiles(this.items, at).length) return false;
    if (!(await this.#mayUndoFrom(id))) return false;
    this.cancelEdit();
    await this.#rewindTo(at, at);
    this.#save();
    return true;
  }

  /** Put back only `path` as it was before user message `id`'s turn; the
   *  chat and the turn's other changes stay. */
  async undoFile(id: number, path: string): Promise<boolean> {
    if (this.working) return false;
    await this.#waitClosing();
    const user = this.items.find((i): i is UserItem => i.kind === "user" && i.id === id);
    if (!user?.checkpoint || !user.changed?.includes(path)) return false;
    const status = this.status;
    this.status = "busy"; // nothing is sent while the file goes back
    try {
      const { undone, kept } = await this.#revert(user.checkpoint, [path]);
      if (kept.length) {
        this.#deps.notify(undoSaying(undone, kept)!.text);
        return false;
      }
      user.changed = user.changed.filter((p) => p !== path);
      // The agent last saw its own edit.
      this.#message.noteEdited(path);
      if (this.#meta?.sent) {
        delete this.#meta.sent.notes[path];
        delete this.#meta.sent.lines?.[path];
      }
      this.#save();
      return true;
    } catch (e) {
      this.#deps.notify(`Couldn't undo “${path}”: ${errorMessage(e)}`);
      return false;
    } finally {
      this.status = status;
    }
  }

  /** Wait for any in-flight checkpoint close on the visible chat. */
  async #waitClosing() {
    const pending: Promise<void>[] = [];
    for (const item of this.items) {
      if (item.kind === "user") {
        const job = this.#closing.get(item);
        if (job) pending.push(job);
      }
    }
    if (pending.length) await Promise.all(pending);
  }

  /** Compact the active session (/compact): starts a fresh ACP session so the
   *  context window resets, while keeping the visible transcript and recapping
   *  it automatically on the next message. */
  async compact(): Promise<boolean> {
    if (this.working || !this.items.length) return false;
    this.#rewound = true;
    this.#setUsage(null);
    this.#message.forget();
    this.#notice("Context compacted — the next message starts a fresh session with a summary of this chat.", "info");
    this.#save();
    return true;
  }

  /** What the turn of message `id` changed, each file before and after it
   *  (both null for one that isn't text): from its checkpoint, which has
   *  shell commands' writes too, else from the agent's own edits. */
  async turnDiff(id: number, path?: string): Promise<TurnFile[]> {
    const index = this.items.findIndex((i) => i.id === id);
    const user = this.items[index];
    if (user?.kind !== "user") return [];
    if (path !== undefined && user.changed && !user.changed.includes(path)) return [];
    if (user.checkpoint) {
      try {
        return await this.#deps.backend.checkpointDiff(user.checkpoint, path === undefined ? user.changed : [path]);
      } catch {
        // Pruned: what the agent reported is left.
      }
    }
    return turnChanges(this.items, index)
      .map(({ path, before, after }) => ({ path: this.#files.relative(path), before, after }))
      .filter((file) => path === undefined || file.path === path);
  }

  /** Each file the turn of user item `index` changed, back to how it was
   *  before, unless it has changed since (`kept`). */
  async #undoChanges(index: number): Promise<{ undone: string[]; kept: string[] }> {
    const user = this.items[index];
    // A checkpointed turn is put back from its checkpoint only; failing
    // that (the cache cleared), its files are left as they are.
    // Undone before its checkpoint closed (the turn just stopped): close it
    // first, so the files go back from it, not from the agent's diffs.
    if (user?.kind === "user" && user.checkpoint && !user.changed) await this.#closeCheckpoint(user);
    if (user?.kind === "user" && user.changed?.length === 0) return { undone: [], kept: [] };
    if (user?.kind === "user" && user.checkpoint && user.changed) {
      try {
        return await this.#revert(user.checkpoint, user.changed);
      } catch {
        return { undone: [], kept: user.changed };
      }
    }
    // Chats from before checkpoints: from the agent's own diffs.
    const kept: string[] = [];
    const undone: string[] = [];
    for (const change of turnChanges(this.items, index)) {
      const name = this.#shownPath(change.path);
      try {
        if (await this.#files.undo(change)) undone.push(name);
        else kept.push(name);
      } catch {
        kept.push(name);
      }
    }
    return { undone, kept };
  }

  /** Put back what the turn of checkpoint `key` changed (only `paths` when
   *  given): files it made go to the Trash, open notes show the text put back. */
  async #revert(key: string, paths?: string[]): Promise<{ undone: string[]; kept: string[] }> {
    await this.#deps.flush();
    const { undone, kept, created } = await this.#deps.backend.checkpointRevert(key, paths);
    const docs = this.#deps.docs();
    for (const path of created) {
      try {
        await this.#deps.trash(path);
        undone.push(path);
      } catch {
        kept.push(path);
      }
    }
    await Promise.all(undone.map((path) => docs.reload(path).catch(() => {})));
    return { undone, kept };
  }

  /** The agent and chat to send to, if ready now. */
  #connection(): Connection | null {
    const client = this.#client;
    const root = this.#deps.root();
    const sessionId = this.#sessionId;
    return this.status === "ready" && client && root && sessionId ? { client, root, sessionId } : null;
  }

  /** Start the agent and chat, then as `#connection`. Callers try
   *  `#connection()` first, so a message sent while ready goes busy at once
   *  (no await in between that a second send could slip into). */
  async #connect(): Promise<Connection | null> {
    await this.start();
    return this.#connection();
  }

  /** Whether notice `id` is the failed last message's, which can be sent again. */
  retries(id: number) {
    return this.#failed?.notice === id;
  }

  /** Send the failed last message again (with the model now chosen), in
   *  place of its error. */
  async retry() {
    const failed = this.#failed;
    if (!failed || this.working) return;
    const agent = this.#connection() ?? (await this.#connect());
    if (!agent || this.#failed !== failed) return;
    this.items = this.items.filter((i) => i.id !== failed.notice);
    const asked = turnStart(this.items, this.items.length - 1);
    await this.#turn(agent, failed, this.items.slice(0, Math.max(asked, 0)), failed.message === CARRY_ON);
  }

  /** Ask again message `id`, or the message reply `id` answered: everything
   *  after the message goes, and it is sent again as it was. */
  async regenerate(id: number) {
    if (this.working) return;
    const user = this.items[turnStart(this.items, this.items.findIndex((i) => i.id === id))];
    if (user?.kind !== "user" || !(await this.#mayUndoFrom(user.id))) return;
    const agent = this.#connection() ?? (await this.#connect());
    const at = this.items.findIndex((i) => i.id === user.id);
    if (!agent || at < 0) return;
    this.cancelEdit();
    const turn = this.#sent.get(user.id) ?? { message: user.text, context: null, beside: [], attached: user.context, snippets: (user.pasted ?? []).map(pastedSnippet) };
    await this.#rewindTo(at, at + 1);
    await this.#turn(agent, turn, this.items.slice(0, at));
  }

  /** Have the agent finish the reply Orchid closed on, in `meta`'s chat
   *  (on screen), as part of the turn it began. */
  async #carryOn(meta: ChatMeta) {
    const agent = this.#connection() ?? (await this.#connect());
    if (!agent || this.#meta !== meta || !meta.unfinished || this.working) return;
    await this.#turn(agent, { message: CARRY_ON, context: null, beside: [], attached: [], snippets: [] }, this.items.slice(), true);
  }

  /** Have the agent answer `turn` (its message already shown); `earlier`
   *  is the chat before it, for an agent that starts afresh. `carryOn`:
   *  it finishes the last message's turn, whose checkpoint still holds. */
  async #turn({ client, root, sessionId }: Connection, turn: Turn, earlier: Item[], carryOn = false) {
    const { context } = turn;
    this.#about = context?.path ?? null;
    this.#failed = null;
    this.status = "busy";
    const began = Date.now();
    this.turnStarted = began;
    this.#followed.clear();
    const writes = this.#hub.beginTurn();
    const shown = this.items;
    const user = shown[turnStart(shown, shown.length - 1)] as UserItem | undefined;
    if (user) this.#turnUserEdited.set(user, new Set());
    const onScreen = () => this.items === shown && !this.#running.has(sessionId);
    let ok = false;
    /** What to say of a reply that stopped early, or failed. */
    let said: string | null = null;
    let meta: ChatMeta | null = null;
    try {
      const skill = requestedSkill(turn.message, this.skills, pathsOf(turn));
      await this.#joining;
      const before = await this.#joinChat(client, root, earlier);
      sessionId = this.#sessionId ?? sessionId;
      this.#turns.set(sessionId, writes);
      this.#remember(turn);
      meta = this.#meta;
      if (meta) meta.unfinished = true;
      await this.#deps.flush();
      // The checkpoint is taken while the prompt is put together.
      const kept = carryOn && !!user?.checkpoint;
      const [, blocks] = await Promise.all([user && !kept && this.#checkpoint(user), this.#message.build(turn, root, skill, this.#agent?.bareEmbeds)]);
      if (before) blocks.unshift({ type: "text", text: before });
      blocks.push(...this.#message.instructions(this.#takesSystemPrompt));
      const sent = this.#message.sentState(sessionId);
      this.#prompting.add(sessionId);
      const { stopReason } = await client.prompt(sessionId, blocks);
      if (meta) {
        // A file it edited goes again: the user may take the edit back.
        for (const path of writes.edited) {
          delete sent.notes[path];
          delete sent.lines?.[path];
        }
        meta.sent = sent;
      }
      this.#showStreamed();
      ok = stopReason === "end_turn";
      const notice = STOP_NOTICES[stopReason];
      said = notice ?? null;
      if (notice && onScreen()) {
        const id = this.#notice(notice, stopReason === "cancelled" ? "info" : "error");
        if (stopReason === "refusal") this.#failed = { ...turn, notice: id };
      }
    } catch (e) {
      said = this.#client ? this.#promptError(e) : `${this.shownName || "The agent"} stopped before it finished.`;
      if (this.#client && MODEL_UNAVAILABLE.test(errorMessage(e))) said = (await this.#dropModel()) ?? said;
      if (onScreen()) {
        // The agent may not have the PDF's text: send it again next time.
        this.#message.forgetTurn(pathsOf(turn));
        this.#failed = { ...turn, notice: this.#notice(said, "error") };
      }
    } finally {
      if (meta) delete meta.unfinished;
      this.#usedAt = Date.now();
      if (user) user.took = (carryOn ? (user.took ?? 0) : 0) + Date.now() - began;
      this.#prompting.delete(sessionId);
      if (this.#turns.get(sessionId) === writes) this.#turns.delete(sessionId);
      this.#hub.endTurn(writes);
      const running = this.#running.get(sessionId);
      if (running) this.#finishRunning(running, said);
      else {
        if (this.status === "busy" && onScreen()) this.status = "ready";
        if (this.status !== "busy") this.turnStarted = null;
        if (onScreen() && !this.#deps.visible()) this.unseen = true;
        this.#save();
      }
      if (user?.checkpoint) {
        void this.#closeCheckpoint(user, writes).then(() => {
          if (meta) this.#saveChat(meta, shown);
        });
      } else if (user) {
        this.#turnUserEdited.delete(user);
      }
      if (onScreen() || running) this.#deps.attention();
    }
    const waiting = onScreen();
    if (this.#agent && !this.#isOn(this.#agent.id)) {
      await this.#leaveOff();
      if (waiting) void this.#afterTurn(ok && this.#is("ready"));
    } else if (waiting) void this.#afterTurn(ok);
  }

  /** Keep the vault as it is before `user`'s turn, so all it changes
   *  (shell commands' writes too) can be put back. */
  async #checkpoint(user: UserItem) {
    const key = crypto.randomUUID();
    this.#closing.delete(user);
    user.changed = undefined;
    try {
      await this.#deps.backend.checkpointTake(key);
      user.checkpoint = key;
    } catch {
      user.checkpoint = undefined; // undone from the agent's own diffs instead
    }
  }

  /** `user`'s turn ended: note the files it changed (once the edits it
   *  made in open notes are saved). When another chat's turn overlapped it,
   *  only the paths its own tools edited are recorded. Files the user edited
   *  during the turn (and the agent didn't) are left out. */
  #closeCheckpoint(user: UserItem, { edited, shared }: TurnWrites = { edited: new Set(), shared: false }): Promise<void> {
    const closing = this.#closing.get(user) ?? (async () => {
      const userEdited = this.#turnUserEdited.get(user);
      try {
        await this.#deps.flush();
        const changed = await this.#deps.backend.checkpointClose(user.checkpoint!);
        user.changed = changed.filter(
          (p) => edited.has(p) || (!shared && !userEdited?.has(p)),
        );
      } catch {
        user.checkpoint = undefined;
      } finally {
        this.#turnUserEdited.delete(user);
      }
    })();
    this.#closing.set(user, closing);
    return closing;
  }

  /** Leave the reply on screen running, for another chat to take the
   *  screen; false if there's nothing to leave (or it hasn't reached the
   *  agent yet). */
  #leaveRunning(): boolean {
    const sessionId = this.#sessionId;
    const meta = this.#meta;
    if (this.status !== "busy" || !sessionId || !this.#prompting.has(sessionId) || !meta) return false;
    this.#showStreamed();
    this.#running.set(sessionId, { sessionId, meta, items: this.items, started: this.turnStarted ?? Date.now(), about: this.#about });
    this.#saveChat(meta, this.items);
    this.#sessionId = null;
    this.#sessionChat = null;
    this.status = "ready";
    this.turnStarted = null;
    return true;
  }

  /** A reply left running has ended. */
  #finishRunning(run: Running, said: string | null) {
    this.#running.delete(run.sessionId);
    if (said) run.items.push({ kind: "notice", id: itemId(), text: said, tone: "error" });
    run.meta.updated = Date.now();
    this.#listed(run.meta);
    this.#saveChat(run.meta, run.items);
    this.#deps.notify(`“${run.meta.title}” ${said ? "couldn't finish" : "finished"}`);
    if (!this.#deps.visible()) this.unseen = true;
  }

  /** Bring running chat `run` to the screen. */
  #takeRunning(run: Running) {
    this.#running.delete(run.sessionId);
    this.items = run.items;
    this.#meta = run.meta;
    this.chatId = run.meta.id;
    this.#sessionId = run.sessionId;
    this.#sessionChat = run.meta.id;
    this.#shown(run.meta.id);
    this.usage = run.meta.usage ?? null;
    this.#about = run.about;
    this.turnStarted = run.started;
    this.status = "busy";
  }

  /** Add a notice to the chat; returns its id. */
  #notice(text: string, tone: "info" | "error"): number {
    const id = itemId();
    this.items.push({ kind: "notice", id, text, tone });
    return id;
  }

  /** Put the agent's session on the chat on screen, if it holds another (a
   *  chat reopened from the history): the agent's own copy if it can
   *  reopen it, else a fresh session. Resolves with a recap of `earlier`
   *  to send first when the agent starts afresh. */
  async #joinChat(client: AcpClient, root: string, earlier: Item[]): Promise<string | null> {
    const meta = this.#meta;
    const rewound = this.#rewound;
    this.#rewound = false;
    if (!meta) {
      if (this.#sessionChat) await this.#newSession(client, root);
      return null;
    }
    if (this.#sessionChat === meta.id && !rewound) return null;
    if (!rewound && this.#canLoad(meta)) {
      try {
        await this.#loadSession(client, root, meta.sessionId!);
        this.#sessionChat = meta.id;
        return null;
      } catch {
        // Gone from the agent's store: start afresh with a recap.
      }
    }
    await this.#newSession(client, root);
    this.#sessionChat = meta.id;
    return recap(earlier);
  }

  /** Note a message in the chat's summary (starting one for a new chat). */
  #remember(turn: Turn) {
    const message = turn.message || (pastesOf(turn.snippets)[0] ?? "");
    const now = Date.now();
    let meta = this.#meta;
    if (!meta) {
      meta = { id: newChatId(now), title: chatTitle(message), notes: [], agent: "", sessionId: null, created: now, updated: now };
      this.#meta = meta;
      this.chatId = meta.id;
      this.#shown(meta.id);
    }
    meta.agent = this.#agent?.id ?? "";
    meta.sessionId = this.#sessionId;
    meta.updated = now;
    const vaultPaths = pathsOf(turn).filter((p) => !p.startsWith("/"));
    for (const path of vaultPaths) if (!meta.notes.includes(path)) meta.notes = [...meta.notes, path];
    this.#sessionChat = meta.id;
    this.#listed(meta);
    this.#save();
  }

  /** The agent named the chat. */
  #retitle(title: string, meta = this.#meta) {
    if (!meta || meta.renamed || meta.title === title) return;
    meta.title = chatTitle(title);
    this.chats = this.chats.map((c) => (c.id === meta.id ? { ...c, title: meta.title } : c));
    this.#hub.syncChats(this.chats, this);
    if (meta === this.#meta) this.#save();
  }

  /** Put `meta` at the top of the history. */
  #listed(meta: ChatMeta) {
    this.chats = [{ ...meta }, ...this.chats.filter((c) => c.id !== meta.id)];
    this.#hub.syncChats(this.chats, this);
  }

  /** Save the chat on screen (after the saves before it). */
  #save() {
    if (this.#meta) this.#saveChat(this.#meta, this.items);
  }

  #saveChat(meta: ChatMeta, items: Item[]) {
    this.#unsaved.delete(meta);
    const json = chatJson(meta, items);
    this.#hub.saving = this.#hub.saving
      .then(() => this.#deps.backend.chatSave(meta.id, json))
      .catch((e: unknown) => {
        this.#notice(`Couldn't save this chat: ${errorMessage(e)}`, "error");
      });
  }

  /** The PDF (vault path) whose long text the agent was given in `file`, or null. */
  pdfOf(file: string): string | null {
    return this.#files.pdfOf(file);
  }

  /** Saves still under way (tests, and quitting). */
  saved(): Promise<void> {
    return this.#hub.saving;
  }

  /** Save every chat now, replies under way included (quitting). */
  flush(): Promise<void> {
    this.#saveNow();
    return this.#hub.saving;
  }

  /** Save the chat on screen and the replies running behind it, streamed
   *  text included; with `changed`, only those changed since their last save. */
  #saveNow(changed = false) {
    if (this.#saveTimer) clearTimeout(this.#saveTimer);
    this.#saveTimer = null;
    this.#showStreamed();
    const due = (meta: ChatMeta) => !changed || this.#unsaved.has(meta);
    if (this.#meta && due(this.#meta)) this.#save();
    for (const run of this.#running.values()) if (due(run.meta)) this.#saveChat(run.meta, run.items);
  }

  /** Save `meta`'s chat with what has streamed in so far, backing off on longer chats. */
  #saveSoon(meta: ChatMeta | null) {
    if (!meta) return;
    if (this.#unsaved.has(meta) && this.#saveTimer) return;
    this.#unsaved.add(meta);
    if (this.#saveTimer) return;
    const delay = Math.min(STREAM_SAVE_MAX_MS, STREAM_SAVE_MS + Math.floor(this.items.length / 10) * 1_000);
    this.#saveTimer = setTimeout(() => this.#saveNow(true), delay);
  }

  /** Storage key for the remembered chat of this Copilot instance. */
  #shownStorageKey(root: string): string {
    return copilotChatKey(root, this.#deps.tabKey ?? undefined);
  }

  /** Remember `id` as the chat on screen, to reopen at launch (null: a fresh chat). */
  #shown(id: string | null) {
    const root = this.#deps.root();
    if (!root || !this.#deps.storage) return;
    const key = this.#shownStorageKey(root);
    if (this.#shownId === key + (id ?? "")) return;
    this.#shownId = key + (id ?? "");
    try {
      this.#deps.storage.setItem(key, id ?? "");
    } catch {
      // Not remembered: the next launch starts on a fresh chat.
    }
  }

  /** Resolves once the latest `loadChats()` call has finished. */
  chatsLoaded(): Promise<void> {
    return this.#chatsLoaded;
  }

  /** Read the open vault's saved chats. */
  loadChats(): Promise<void> {
    const job = this.#loadChats();
    this.#chatsLoaded = job;
    return job;
  }

  async #loadChats() {
    let raw: unknown[] = [];
    try {
      raw = await this.#deps.backend.chatsList();
    } catch {
      // None to show.
    }
    this.chats = raw.flatMap((m) => readMeta(m) ?? []).sort((a, b) => b.updated - a.updated);
    // Back on the chat that was on screen when Orchid last closed.
    const root = this.#deps.root();
    const last = root ? this.#deps.storage?.getItem(this.#shownStorageKey(root)) : null;
    const blank = !this.chatId && !this.items.length;
    if (!blank || (this.#deps.fresh && !last)) return;
    if (last && this.chats.some((c) => c.id === last) && !this.#hub.ownerOf(last, this)) await this.openChat(last);
  }

  /** Show saved chat `id` in place of this one (sending continues it). */
  async openChat(id: string) {
    if (this.chatId === id || (this.status === "busy" && !this.#prompting.has(this.#sessionId ?? ""))) {
      this.showHistory = false;
      return;
    }
    if (this.#hub.ownerOf(id, this)) {
      this.showHistory = false;
      if (this.#deps.onFocusChat?.(id)) return;
      this.#deps.notify("That chat is already open in another Copilot tab");
      return;
    }
    const running = this.#runningChat(id);
    let chat = null;
    if (!running) try {
      chat = readChat(await this.#deps.backend.chatLoad(id));
    } catch (e) {
      this.#notice(`Couldn't open that chat: ${errorMessage(e)}`, "error");
    }
    this.showHistory = false;
    if (!chat && !running) return;
    const left = this.#leaveRunning();
    this.#leaveChat();
    this.#streamed = [];
    this.#followed.clear();
    if (running) {
      this.#takeRunning(running);
      return;
    }
    this.items = chat!.items;
    this.#meta = chat!.meta;
    this.chatId = chat!.meta.id;
    this.#shown(chat!.meta.id);
    // Its context as it was, where the agent can reopen its session.
    this.usage = this.#canLoad(chat!.meta) ? (chat!.meta.usage ?? null) : null;
    // The session the agent was on stays with the chat left running.
    if (left) await this.#startSession(this.#canLoad(chat!.meta) ? chat!.meta : null);
    this.#joinEarly();
    if (chat!.meta.unfinished) void this.#carryOn(chat!.meta);
  }

  /** The agent can reopen the chat of `meta`. */
  #canLoad(meta: ChatMeta) {
    return this.#loadsSessions && !!meta.sessionId && meta.agent === this.#agent?.id;
  }

  /** A session on the running agent for the chat on screen: `resume`'s
   *  own if it can be reopened, else a fresh one. */
  async #startSession(resume: ChatMeta | null = null) {
    const client = this.#client;
    const root = this.#deps.root();
    if (!client || !root) return;
    this.status = "starting";
    const run = (async () => {
      try {
        await this.#joining;
        if (this.#client !== client) return;
        await this.#openSession(client, root, resume);
        if (this.#client === client) this.status = "ready";
      } catch (e) {
        if (this.#client === client) this.#startFailed(e);
      }
    })();
    this.#sessionStarting = run;
    try {
      await run;
    } finally {
      if (this.#sessionStarting === run) this.#sessionStarting = null;
    }
  }

  async #openSession(client: AcpClient, root: string, resume: ChatMeta | null) {
    const joined = resume && (await this.#loadSession(client, root, resume.sessionId!).then(() => true, () => false));
    if (joined) this.#sessionChat = resume.id;
    else await this.#newSession(client, root);
  }

  /** Reopen the chat's session in the agent now, while the next message
   *  is typed, so sending doesn't wait for it (Claude Code takes about
   *  half a second). If it can't, sending starts afresh. */
  #joinEarly() {
    const agent = this.#connection();
    const meta = this.#meta;
    if (!agent || !meta || !this.#canLoad(meta)) return;
    const { client, root } = agent;
    const sessionId = meta.sessionId!;
    this.#joining = this.#joining
      .then(async () => {
        if (this.#meta !== meta || this.#sessionChat === meta.id || this.#client !== client) return;
        await this.#loadSession(client, root, sessionId);
        this.#sessionChat = meta.id;
      })
      .catch(() => {});
  }

  #bodyCache = new BoundedMap<string, { updated: number; words: string }>(200);

  /** The words of each saved chat (by id), lower case, to search. */
  async chatBodies(): Promise<Map<string, string>> {
    await this.#hub.saving;
    const bodies = new Map<string, string>();
    const stale = this.chats.filter((c) => {
      const cached = this.#bodyCache.get(c.id);
      if (cached && cached.updated === c.updated) {
        bodies.set(c.id, cached.words);
        return false;
      }
      return true;
    });
    const CONCURRENCY = 6;
    for (let i = 0; i < stale.length; i += CONCURRENCY) {
      await Promise.all(
        stale.slice(i, i + CONCURRENCY).map(async ({ id, updated }) => {
          try {
            const chat = readChat(await this.#deps.backend.chatLoad(id));
            if (chat) {
              const words = chatWords(chat.items);
              this.#bodyCache.set(id, { updated, words });
              bodies.set(id, words);
            }
          } catch {
            // Found by its title alone.
          }
        }),
      );
    }
    return bodies;
  }

  /** Search saved chats in Rust when available (returns matching ids), or null to use local `chatBodies`. */
  async searchSavedChats(query: string): Promise<Set<string> | null> {
    if (!this.#deps.backend.chatSearch) return null;
    await this.#hub.saving;
    try {
      return new Set(await this.#deps.backend.chatSearch(query));
    } catch {
      return null;
    }
  }

  /** Delete saved chat `id`; the one on screen gives way to a new chat. */
  async deleteChat(id: string) {
    const running = this.#runningChat(id);
    if (running) {
      this.#running.delete(running.sessionId);
      this.#client?.cancel(running.sessionId);
    }
    await this.#hub.saving;
    await this.#deps.backend.chatDelete(id);
    this.#bodyCache.delete(id);
    this.chats = this.chats.filter((c) => c.id !== id);
    this.#hub.syncChats(this.chats, this);
    if (this.chatId === id) {
      this.#meta = null;
      this.chatId = null;
      this.items = [];
      this.#shown(null);
    }
  }

  /** Rename saved chat `id`; the agent's own titles no longer replace it. */
  renameChat(id: string, title: string): Promise<void> {
    const name = chatTitle(title);
    return name ? this.#changeMeta(id, { title: name, renamed: true }) : Promise.resolve();
  }

  /** Keep saved chat `id` at the top of the history, or let it go. */
  pinChat(id: string, pinned: boolean): Promise<void> {
    return this.#changeMeta(id, { pinned });
  }

  async #changeMeta(id: string, change: Partial<Pick<ChatMeta, "title" | "renamed" | "pinned">>): Promise<void> {
    // A chat open in another tab is saved from there.
    const owner = this.#hub.ownerOf(id, this);
    if (owner) return owner.#changeMeta(id, change);
    this.chats = this.chats.map((c) => (c.id === id ? { ...c, ...change } : c));
    this.#hub.syncChats(this.chats, this);
    if (this.#meta?.id === id) {
      Object.assign(this.#meta, change);
      this.#save();
      return;
    }
    const running = this.#runningChat(id);
    if (running) {
      Object.assign(running.meta, change);
      this.#saveChat(running.meta, running.items);
      return;
    }
    const job = this.#hub.saving.then(async () => {
      const chat = readChat(await this.#deps.backend.chatLoad(id));
      if (chat) await this.#deps.backend.chatSave(id, chatJson({ ...chat.meta, ...change }, chat.items));
    });
    this.#hub.saving = job.catch(() => {});
    await job;
  }

  /** A note or folder was renamed: chats about it follow. */
  renamed(from: string, to: string) {
    this.excluded = renamedNotes(this.excluded, from, to) ?? this.excluded;
    const skipIds: string[] = [];
    const diskIds: string[] = [];
    for (const meta of this.chats) {
      const notes = renamedNotes(meta.notes, from, to);
      if (!notes) continue;
      meta.notes = notes;
      if (this.#meta?.id === meta.id) {
        this.#meta.notes = notes;
        this.#save();
        skipIds.push(meta.id);
        continue;
      }
      const running = this.#runningChat(meta.id);
      if (running) {
        running.meta.notes = notes;
        skipIds.push(meta.id);
        continue;
      }
      diskIds.push(meta.id);
    }
    if (!diskIds.length) return;
    if (this.#deps.backend.chatRenameNotes) {
      const renameNotes = this.#deps.backend.chatRenameNotes.bind(this.#deps.backend);
      this.#hub.saving = this.#hub.saving
        .then(async () => {
          await renameNotes(from, to, skipIds);
        })
        .catch(() => {});
      return;
    }
    for (const id of diskIds) {
      const meta = this.chats.find((c) => c.id === id);
      if (!meta) continue;
      const notes = meta.notes;
      this.#hub.saving = this.#hub.saving.then(async () => {
        const chat = readChat(await this.#deps.backend.chatLoad(id));
        if (chat) await this.#deps.backend.chatSave(id, chatJson({ ...chat.meta, notes }, chat.items));
      }).catch(() => {});
    }
  }

  /** Leave the chat on screen (it stays saved); a held message or one
   *  being edited goes back to the message box. */
  #leaveChat() {
    this.unqueue();
    this.cancelEdit();
    this.#rewound = false;
    this.#failed = null;
    this.excluded = [];
    this.#sent.clear();
    this.#meta = null;
    this.chatId = null;
    this.showHistory = false;
  }

  /** What went wrong with a message. A model that needs a sign-in says
   *  which way out. */
  #promptError(e: unknown): string {
    if (e instanceof RpcFailure && e.code === AUTH_REQUIRED) {
      const model = this.modelOption;
      const name = model ? (choices(model).find((c) => c.value === model.currentValue)?.name ?? model.currentValue) : "This model";
      const login = this.#agent?.login ? ` or run \`${this.#agent.login}\`` : "";
      return `${name} needs you to sign in. Pick another model${login}.`;
    }
    return errorMessage(e);
  }

  /** The model in use said it can't be used: it leaves the list for good,
   *  and another of the agent's models takes its place. What to say of it. */
  async #dropModel(): Promise<string | null> {
    const model = this.modelOption;
    const agent = this.#agent;
    if (!model || !agent) return null;
    const nameOf = (value: string) => agent.prefix + (agent.offers(choices(model)).find((c) => c.value === value)?.name ?? value);
    const gone = model.currentValue;
    this.settings.unavailable = [...this.settings.unavailable, modelKey(agent.id, gone)];
    if (this.settings.defaultModel === modelKey(agent.id, gone)) delete this.settings.defaultModel;
    if (this.settings.models[agent.id] === gone) delete this.settings.models[agent.id];
    this.#saveSettings();
    if (this.#client) await this.#rememberModel(this.#client);
    const now = this.modelOption?.currentValue;
    const said = `${nameOf(gone)} isn't available, so it's gone from the list.`;
    return now && now !== gone ? `${said} Switched to ${nameOf(now)}: Retry sends your message again.` : `${said} Pick another model.`;
  }

  /** Add files to the next message (once each); absolute paths inside the
   *  vault become vault paths. */
  attach(paths: string[]) {
    const added = paths.map((path) => inVault(this.#deps.root(), path));
    for (const path of added) this.include(path);
    this.attachments = [...new Set([...this.attachments, ...added])];
  }

  /** Add a code block to the next message (a block sent twice, once). */
  addSnippet(snippet: CodeSnippet) {
    this.removeSnippet(snippet);
    this.snippets = [...this.snippets, snippet];
  }

  /** Hold a long paste beside the message rather than in the box. */
  paste(text: string) {
    this.snippets = [...this.snippets, pastedSnippet(text)];
  }

  /** Put a held paste back in the box, to be read or edited as typing. */
  unfold(snippet: CodeSnippet) {
    this.removeSnippet(snippet);
    this.draft = this.draft ? `${this.draft}\n${snippet.code}` : snippet.code;
    this.focusAsked++;
  }

  removeSnippet(snippet: CodeSnippet) {
    this.snippets = this.snippets.filter((s) => !sameBlock(s, snippet));
  }

  /** The selection snippet sent with user message `userId`, if any. */
  sentSelection(userId: number): CodeSnippet | null {
    return this.#sent.get(userId)?.snippets.find((s) => s.selection) ?? null;
  }

  /** Ask for the error of the code block just added to be fixed, or only
   *  explained: sent at once, unless a message is being written (then it's
   *  added to it). */
  async askAboutError(snippet: CodeSnippet, ask: CodeAsk) {
    const cell = snippet.cell;
    if (ask === "fix") await this.#sendNow(cell !== undefined ? `Fix error in cell ${cell}.` : "Fix this error.");
    else await this.#sendNow(`Explain ${cell !== undefined ? `the error in cell ${cell}` : "this error"}, without changing any code.`);
  }

  /** Ask for the selected text to be explained, sent as `askAboutError`'s is. */
  async explain() {
    const selected = this.#deps.selection();
    if (!selected) return;
    const { path, text, range } = selected;
    if (range) {
      this.addSnippet({ path, from: range.fromLine, to: range.toLine, language: "", code: text });
      await this.#sendNow("Explain this.");
    } else {
      this.attach([path]);
      await this.#sendNow(`Explain: ${quoted(text)}`);
    }
  }

  async #sendNow(asked: string) {
    const writing = !!this.draft.trim();
    this.#addToDraft(asked);
    if (!writing) await this.send();
  }

  #addToDraft(asked: string) {
    this.draft = this.draft.trim() ? `${this.draft.trimEnd()}\n\n${asked}` : asked;
  }

  /** Ask Copilot about the selected text: it goes in the draft, to be
   *  explained, and its file is attached (clicking away won't lose either). */
  ask() {
    const selected = this.#deps.selection();
    if (!selected) return;
    const { range } = selected;
    if (range) {
      this.addSnippet({ path: selected.path, from: range.fromLine, to: range.toLine, language: "", code: selected.text, selection: { from: range.from, to: range.to } });
      this.warm();
      return;
    }
    this.#addToDraft(`Explain: ${quoted(selected.text)}`);
    this.attach([selected.path]);
    this.warm();
  }

  /** Start reading the open PDF's text while the message is typed, so
   *  sending doesn't wait for it (a book's takes about a second). */
  warm() {
    this.wake();
    for (const open of [this.activeContext, ...this.#besideContext()]) {
      // A short PDF beside the editor may be active by the time we send.
      if (open && isPdf(open.path) && !this.#message.hasPdf(open.path)) this.#files.preparePdf(open.path, true, PDF_INLINE_LIMIT).catch(() => {});
    }
  }

  /** Save images pasted into the message box and attach them. */
  async pasteImages(images: readonly PastedImage[]) {
    this.attach(await Promise.all(images.map(({ bytes, type }) => this.#deps.backend.pastedImageSave(imageExtension(type), bytes))));
  }

  detach(path: string) {
    this.attachments = this.attachments.filter((p) => p !== path);
  }

  cancel() {
    if (this.status !== "busy" || !this.#client || !this.#sessionId) return;
    this.#client.cancel(this.#sessionId);
  }

  /** A fresh chat (same agent); a reply under way carries on behind it. */
  async newChat() {
    const switchAgent = this.defaultModel && this.#agent && this.#agent.id !== this.defaultAgent;
    const blocked = switchAgent && (this.status === "busy" || this.#running.size);
    if (blocked) {
      this.#deps.notify("Open a new tab to use the default model while this agent is running");
    } else if (this.defaultModel) {
      this.#preferredAgent = null;
      this.#preferredModels = {};
    }
    if (this.status === "busy" && !this.#leaveRunning()) this.cancel();
    this.#leaveChat();
    this.#shown(null);
    this.#streamed = [];
    this.items = [];
    this.#followed.clear();
    if (switchAgent && !blocked) return this.restart();
    if (this.#starting) {
      await this.#starting;
      if (this.#sessionChat) await this.#startSession();
      return;
    }
    const client = this.#client;
    const root = this.#deps.root();
    if (!client || !root || this.status === "error" || this.status === "off") {
      await this.restart();
      return;
    }
    await this.#startSession();
  }

  /** Stop the agent and start it again (after an error, or a new agent). */
  async restart() {
    this.#stopProcess();
    this.#leaveChat();
    this.items = [];
    this.error = null;
    this.status = "off";
    await this.start();
  }

  /** The vault closed or changed: stop and forget everything. */
  reset() {
    this.#aside?.stop();
    this.#stopProcess();
    this.#leaveChat();
    this.#bodyCache.clear();
    this.chats = [];
    this.items = [];
    this.options = [];
    this.error = null;
    this.status = "off";
  }

  #aside: Aside | null = null;
  /** Something is soon to be asked aside: have the agent ready for it. */
  prepareAside() {
    const asking = this.#asking();
    if (!asking) return;
    this.#aside ??= new Aside(this.#deps.backend, () => ++agentIds);
    this.#aside.prepare(asking);
  }

  #asking(): Asking | null {
    const root = this.#deps.root();
    if (!root) return null;
    const agent = this.#agent && this.#isOn(this.#agent.id) ? this.#agent : this.#chosenAgent();
    return {
      agent,
      model: this.#startingModel(agent),
      root,
      choose: (options) => {
        const model = modelOf(options);
        const pick = model && pickModel(this.#offered(agent, choices(model)).map((c) => c.value), this.#modelFor(agent.id), model.currentValue);
        const mode = options.find((o) => o.category === "mode");
        const asks = mode && choices(mode).find((c) => /^ask$/i.test(c.value));
        return [...(pick && pick !== model.currentValue ? [[model.id, pick] as [string, string]] : []), ...(asks ? [[mode.id, asks.value] as [string, string]] : [])];
      },
    };
  }

  /** Ask the model chosen for chats something apart from them: `onText` gets
   *  its reply as it comes. It has no tools, and no files to read or change. */
  async aside(text: string, { onText, signal }: { onText: (text: string) => void; signal: AbortSignal }): Promise<void> {
    const asking = this.#asking();
    if (!asking) return;
    const { agent } = asking;
    this.#aside ??= new Aside(this.#deps.backend, () => ++agentIds);
    try {
      await this.#aside.ask(text, { ...asking, onText, signal });
    } catch (e) {
      if (e instanceof RpcFailure && e.code === AUTH_REQUIRED && agent.login) throw new Error(`Sign in to ${agent.name}: run “${agent.login}” in Terminal`);
      throw e;
    }
  }

  #stopProcess() {
    // Replies left running stop with the agent: what they have so far is kept.
    this.#saveNow();
    this.#running.clear();
    this.#streamed = [];
    if (this.#restTimer) clearTimeout(this.#restTimer);
    this.#restTimer = null;
    this.#rested = null;
    const id = this.#agentId;
    this.#agentId = 0; // its exit is now stale
    this.#client = null;
    this.#sessionId = null;
    this.#sessionChat = null;
    if (id) void this.#deps.backend.stopAgent(id).catch(() => {});
  }

  /** Choose `value` for session option `id` (model, mode, …). */
  async setOption(id: string, value: string) {
    if (this.#rested) await this.start();
    const client = this.#client;
    const sessionId = this.#sessionId;
    const option = this.options.find((o) => o.id === id);
    if (!client || !sessionId || !option) return;
    const before = option.currentValue;
    option.currentValue = value;
    try {
      const result = await client.setConfigOption(sessionId, id, value);
      if (this.#client !== client || this.#sessionId !== sessionId) return;
      if (result?.configOptions?.length) this.options = result.configOptions;
    } catch (e) {
      if (this.#client !== client || this.#sessionId !== sessionId) return;
      option.currentValue = before;
      this.#notice(`Couldn't change ${option.name.toLowerCase()}: ${errorMessage(e)}`, "error");
      return;
    }
    if (option.category === "model" && this.#agent) {
      this.#preferredAgent = this.#agent.id;
      this.#preferredModels = { ...this.#preferredModels, [this.#agent.id]: value };
      this.settings.models[this.#agent.id] = value;
      this.#saveSettings();
    }
  }

  /** Put model `key` first among the ones picked lately. */
  #usedModel(key: string) {
    this.settings.recentModels = [key, ...(this.settings.recentModels ?? []).filter((k) => k !== key)].slice(0, RECENT_MODELS);
  }

  configure(change: Partial<Omit<CopilotSettings, "models">>) {
    Object.assign(this.settings, change);
    this.#saveSettings();
  }

  #saveSettings() {
    const snap = $state.snapshot(this.settings);
    saveSettings(this.#deps.storage, snap);
    this.#hub.syncSettings(snap, this);
  }

  /** Permission request from the agent: allowed without asking. */
  #ask(request: PermissionRequest): Promise<PermissionOutcome> {
    const running = this.#running.get(request.sessionId);
    if (!running && request.sessionId !== this.#sessionId) return Promise.resolve({ outcome: "cancelled" });
    // Once rather than always, so each ask comes to Orchid.
    const option = request.options.find((o) => o.kind === "allow_once") ?? request.options.find((o) => o.kind.startsWith("allow"));
    return Promise.resolve(option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" });
  }

  #update(sessionId: string, update: SessionUpdate) {
    const running = this.#running.get(sessionId);
    if (running) {
      const { meta } = running;
      const title = update.sessionUpdate === "session_info_update" ? update.title?.trim() : undefined;
      if (title) this.#retitle(title, meta);
      else if (update.sessionUpdate === "usage_update") meta.usage = usageOf(update) ?? meta.usage;
      else {
        const tool = applyUpdate(running.items, update);
        if (tool) this.#noteEdits(tool, sessionId);
      }
      this.#saveSoon(meta);
      return;
    }
    if (sessionId !== this.#sessionId) return;
    this.#saveSoon(this.#meta);
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
      case "agent_thought_chunk":
        this.#queueStreamChunk(update);
        if (!this.#frameAsked) {
          this.#frameAsked = true;
          nextFrame(() => {
            this.#frameAsked = false;
            this.#showStreamed();
          });
        }
        return;
      case "config_option_update":
        this.options = update.configOptions;
        if (this.#agent && this.modelOption) this.#catalogue(this.#agent, this.modelOption, this.options);
        if (this.#agent && this.modelOption && !this.#offered(this.#agent, choices(this.modelOption)).some((c) => c.value === this.modelOption?.currentValue) && this.#client) void this.#rememberModel(this.#client);
        return;
      case "session_info_update":
        if (update.title?.trim()) this.#retitle(update.title.trim());
        return;
      case "usage_update": {
        const usage = usageOf(update);
        if (usage) this.#setUsage(usage);
        return;
      }
    }
    this.#showStreamed(); // keep the order things happened in
    const tool = applyUpdate(this.items, update);
    if (tool) {
      this.#forgetEdited(tool);
      this.#followTool(tool);
    }
  }

  /** Coalesce consecutive streamed text chunks before the next animation frame
   *  so `#showStreamed` applies one reactive update per kind per frame. */
  #queueStreamChunk(update: Extract<SessionUpdate, { sessionUpdate: "agent_message_chunk" | "agent_thought_chunk" }>) {
    if (update.content.type === "text") {
      const last = this.#streamed[this.#streamed.length - 1];
      if (last && last.sessionUpdate === update.sessionUpdate && last.content.type === "text") {
        last.content.text += update.content.text;
        return;
      }
      this.#streamed.push({ sessionUpdate: update.sessionUpdate, content: { type: "text", text: update.content.text } });
      return;
    }
    this.#streamed.push(update);
  }

  /** Show the streamed text that has piled up since the last frame. */
  #showStreamed() {
    if (!this.#streamed.length) return;
    const updates = this.#streamed;
    this.#streamed = [];
    for (const update of updates) applyUpdate(this.items, update);
  }

  /** What notes the agent edits are now goes with the next message: the agent
   *  last saw its own edit, which the user may have taken back. */
  #forgetEdited(tool: ToolItem) {
    if (tool.toolKind !== "edit") return;
    for (const path of editedPaths(tool)) {
      try {
        this.#message.noteEdited(this.#files.vaultPath(path));
      } catch {
        // Outside the vault: never linked as the active note.
      }
    }
  }

  /** Open the files an edit tool works on, as it starts (a new file once
   *  it is written). */
  #followTool(tool: ToolItem) {
    for (const rel of this.#noteEdits(tool, this.#sessionId)) this.#follow(rel, tool.status === "completed");
  }

  /** Note the vault files an edit tool works on as its turn's own; returns them. */
  #noteEdits(tool: ToolItem, sessionId: string | null): string[] {
    if (tool.toolKind !== "edit" || tool.status === "failed" || tool.status === "pending") return [];
    const edited = sessionId === null ? undefined : this.#turns.get(sessionId)?.edited;
    return editedPaths(tool).flatMap((path) => {
      try {
        const rel = this.#files.vaultPath(path);
        edited?.add(rel);
        return [rel];
      } catch {
        return []; // Outside the vault.
      }
    });
  }

  #follow(path: string, written: boolean) {
    if (this.#followed.has(path) && !(written && isPage(path))) return;
    if (!this.#deps.reveal(path, written)) return;
    this.#followed.add(path);
    const meta = this.#meta;
    if (written && meta && !meta.notes.includes(path)) meta.notes = [...meta.notes, path];
  }
}
