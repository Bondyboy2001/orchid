// The agent programs the copilot runs (Devin, opencode for the model
// served on the Omarchy PC, Command Code, Antigravity, Codex and Claude, over
// the Agent Client Protocol on stdio), the
// models each may use, and its settings (the same for every vault).
import type { ConfigChoice } from "./acp";
import type { KeyValueStore } from "../storage";

export interface AgentPreset {
  id: string;
  name: string;
  /** Program and arguments, as typed in a terminal. */
  command: string;
  env?: Record<string, string>;
  /** Files written to Orchid's cache before it starts, by name; `{files}`
   *  in `command` is their folder. Given the model it will be switched to,
   *  if known. */
  files?: (model: string | null) => Record<string, string>;
  /** Its own `_meta` for each session it starts. */
  sessionMeta?: Record<string, unknown>;
  /** It passes the model an embedded file's text with no name or edges, so
   *  Orchid writes them round it. */
  bareEmbeds?: boolean;
  /** It leaves MCP tools' schemas in files, which the model reads (a step)
   *  before its first call of each: Orchid's instructions give them instead. */
  toolsInFiles?: boolean;
  /** How to install it (shown when it isn't found). */
  install: string;
  /** How to sign in (shown when it says it needs to). */
  login: string;
  /** Put before its models' names in the picker ("" if they name it already). */
  prefix: string;
  /** Those of its models that are offered, in its order. */
  offers(models: ConfigChoice[]): ConfigChoice[];
}

/** Devin's free models: its own SWE-2.1 and SWE-2 Flash (`devin models`
 *  lists them as Free; the Lightning ones are billed). Plain SWE-2 is
 *  free too but left out: SWE-2.1 replaces it. */
const DEVIN_FREE = /^swe-2(?:-1|-flash)(?:-(?:low|medium|high|xhigh|max))?$/;

/** The effort Devin adds to its models' names once one is switched to
 *  ("SWE-2.1 Medium"): it's chosen in its own effort option, so it's left out. */
const DEVIN_EFFORT = / (?:Low|Medium|High|XHigh|Max)$/;

/** Devin without the instructions, rules and hooks it would take from the
 *  user's other tools (Claude Code's CLAUDE.md and hooks, Windsurf's rules):
 *  they're about writing code, not notes. Its own skills stay. A config of
 *  its own, so the user's terminal Devin keeps reading them; run in this
 *  process (`in-process`), as the shared background daemon has the user's. */
const devinConfig = (model: string | null) =>
  JSON.stringify({
    version: 1,
    read_config_from: { claude: false, windsurf: false, cursor: false, agents_standard: false, opencode: false, zed: false, copilot: false, codex: false, kiro: false },
    // Its chats start on the model Orchid would switch them to, which saves
    // the switch (an unknown one gets Devin's default, switched as before).
    ...(model ? { agent: { model } } : {}),
  });

export const DEVIN: AgentPreset = {
  id: "devin",
  name: "Devin",
  command: "devin --config {files}/devin.json acp --process-model in-process",
  files: (model) => ({ "devin.json": devinConfig(model) }),
  bareEmbeds: true,
  install: "curl -fsSL https://cli.devin.ai/install.sh | bash",
  login: "devin auth login",
  prefix: "devin/",
  offers: (models) => models.filter((c) => DEVIN_FREE.test(c.value)).map((c) => ({ ...c, name: c.name.replace(DEVIN_EFFORT, "") })),
};

function freeModel(id: string): boolean {
  if (id === "opencode/muse-ember-1.1-free" || id === "openrouter/meta/muse-ember-1.1:free") return false;
  return id === "opencode/big-pickle" || id === "openrouter/openrouter/free"
    || (id.startsWith("opencode/") && id.endsWith("-free"))
    || (id.startsWith("openrouter/") && id.endsWith(":free"));
}

/** opencode: edits go ahead; commands and fetches ask, and Orchid allows
 *  them. Merged over the user's own opencode config. Tools of no use here
 *  are off, as each is described in every request: skills, questions (not
 *  askable over ACP), subagents, code search and intelligence, Code Mode
 *  (`execute`), opencode's own tools (`opencode_*`) and image making. */
const OPENCODE_CONFIG = JSON.stringify({
  permission: { edit: "allow", bash: "ask", webfetch: "ask", skill: "deny", question: "deny", task: "deny", lsp: "deny", codesearch: "deny", execute: "deny", "opencode_*": "deny", experimental_image_generate: "deny" },
});

/** Skip project instructions intended for code when working with notes.
 *  OpenRouter is built in, and signed in from opencode's stored credentials. */
export const OPENCODE: AgentPreset = {
  id: "opencode",
  name: "opencode",
  command: "opencode acp",
  env: { OPENCODE_CONFIG_CONTENT: OPENCODE_CONFIG, OPENCODE_DISABLE_PROJECT_CONFIG: "1", OPENCODE_DISABLE_CLAUDE_CODE: "1" },
  install: "curl -fsSL https://opencode.ai/install | bash",
  login: "opencode auth login",
  prefix: "",
  offers: (models) => models.filter((c) => freeModel(c.value)),
};

/** Command Code (`cmd acp`): signed in with `cmd login` (or
 *  `COMMAND_CODE_API_KEY`), and every model its account lists is offered,
 *  with its effort levels. Run as `command-code`, as `cmd` is too common a
 *  name to trust on the app's PATH. */
const COMMAND_CODE: AgentPreset = {
  id: "command-code",
  name: "Command Code",
  command: "command-code acp",
  install: "npm install -g command-code",
  login: "cmd login",
  prefix: "cmd/",
  offers: (models) => models,
};

/** Antigravity CLI (`agy acp`): signed in with `agy login`, and every model
 *  its account lists is offered, with its thinking levels. */
const ANTIGRAVITY: AgentPreset = {
  id: "antigravity",
  name: "Antigravity",
  command: "agy acp",
  toolsInFiles: true,
  install: "brew install --cask antigravity-cli",
  login: "agy login",
  prefix: "agy/",
  offers: (models) => models,
};

/** Codex (`codex-acp`): signed in with `codex login`, and every model its
 *  account lists is offered, with its reasoning effort levels. */
const CODEX: AgentPreset = {
  id: "codex",
  name: "Codex",
  command: "codex-acp",
  install: "npm install -g @agentclientprotocol/codex-acp",
  login: "codex login",
  prefix: "codex/",
  offers: (models) => models,
};

/** The newest version of each family ("Opus 5.6", not "Opus 5.5"), and no
 *  "Default", which is one of them again. */
function newestVersions(models: ConfigChoice[]): ConfigChoice[] {
  const newest = new Map<string, { model: ConfigChoice; version: number[] }>();
  for (const model of models) {
    if (model.value === "default") continue;
    const digits = /\d+(?:\.\d+)*/.exec(model.name)?.[0] ?? "";
    const family = model.name.replace(digits, "");
    const version = digits.split(".").map(Number);
    const other = newest.get(family)?.version;
    const [major, minor = 0] = version;
    if (!other || major > other[0] || (major === other[0] && minor > (other[1] ?? 0))) newest.set(family, { model, version });
  }
  return [...newest.values()].map(({ model }) => model);
}

/** Claude Code (`claude-agent-acp`): signed in with `claude auth login`. It
 *  runs the installed `claude`, whose models are current, not the adapter's
 *  own copy. The user's settings (CLAUDE.md, hooks, plugins) and their
 *  account's connectors stay out, and of its tools it keeps those of use
 *  here: every request describes them all (41k tokens, not 8k), and Orchid
 *  allows whatever is asked. */
export const CLAUDE: AgentPreset = {
  id: "claude",
  name: "Claude",
  command: "claude-agent-acp",
  env: { CLAUDE_CODE_EXECUTABLE: "claude", ENABLE_TOOL_SEARCH: "false", ENABLE_CLAUDEAI_MCP_SERVERS: "false" },
  sessionMeta: { claudeCode: { options: { settingSources: [], tools: ["Bash", "Read", "Edit", "Write", "WebFetch", "WebSearch"] } } },
  install: "npm install -g @anthropic-ai/claude-code @agentclientprotocol/claude-agent-acp",
  login: "claude auth login",
  prefix: "claude/",
  offers: newestVersions,
};

/** In the order their models are listed. */
export const AGENTS: AgentPreset[] = [DEVIN, OPENCODE, COMMAND_CODE, ANTIGRAVITY, CODEX, CLAUDE];

/** A model in the picker: its agent's id and the agent's own value. */
export function modelKey(agent: string, value: string): string {
  return `${agent}\u0000${value}`;
}

export function parseModelKey(key: string): { agent: string; value: string } {
  const at = key.indexOf("\u0000");
  return at < 0 ? { agent: "", value: key } : { agent: key.slice(0, at), value: key.slice(at + 1) };
}

interface CustomAgentConfig {
  id: string;
  name: string;
  command: string;
  prefix?: string;
}

export interface CopilotSettings {
  defaultModel?: string;
  defaultEffort?: string;
  efforts?: Record<string, ConfigChoice[]>;
  /** The model chosen last: its agent, and each agent's own. */
  agent: string;
  models: Record<string, string>;
  /** The models picked lately (`modelKey`s), newest first. */
  recentModels?: string[];
  /** The models each agent offered when last seen, so all can be listed
   *  while one runs. */
  catalog: Record<string, ConfigChoice[]>;
  /** When each agent's catalog was last surveyed (epoch ms), for TTL caching. */
  surveyedAt?: Record<string, number>;
  /** Version of the model lists `offers` builds. A catalog saved by an
   *  older version is dropped on load and re-surveyed, so models added or
   *  renamed in code show at once instead of after the survey TTL. */
  catalogVersion?: number;
  /** Models that answered "model not supported" (`modelKey`s): never listed again. */
  unavailable: string[];
  /** User-configured ACP agents (e.g. Claude Code, Codex, Gemini CLI, local endpoints). */
  customAgents?: CustomAgentConfig[];
  /** Agents turned off in Settings (ids): never started, their models not listed. */
  off?: string[];
}

/** Built-in presets plus any user-configured custom ACP agents. */
export function allAgents(settings?: Pick<CopilotSettings, "customAgents">): AgentPreset[] {
  const custom = (settings?.customAgents ?? [])
    .filter((c) => c.id && c.name && c.command && !AGENTS.some((a) => a.id === c.id))
    .map((c): AgentPreset => ({
      id: c.id,
      name: c.name,
      command: c.command,
      install: "",
      login: "",
      prefix: c.prefix ?? `${c.id}/`,
      offers: (models) => models,
    }));
  return [...AGENTS, ...custom];
}

/** The agents not turned off (all of them, should none be left). */
export function agentsOn(settings: Pick<CopilotSettings, "customAgents" | "off">): AgentPreset[] {
  const all = allAgents(settings);
  const on = all.filter((a) => !settings.off?.includes(a.id));
  return on.length ? on : all;
}

/** Bump when the models `offers` builds change (added, renamed, filtered
 *  differently): saved catalogs from older versions are then re-surveyed
 *  instead of hiding the change behind the survey TTL. */
export const CATALOG_VERSION = 5;

export const freshSettings = (): CopilotSettings => ({ agent: DEVIN.id, models: {}, catalog: {}, catalogVersion: CATALOG_VERSION, unavailable: [] });

/** An agent's error saying the model itself can't be used (gone, renamed,
 *  not served), not that one request failed. */
export const MODEL_UNAVAILABLE = /model (?:is )?not (?:supported|found|available)|not a valid model|invalid model|unknown model|no such model|model[^.]* does not exist/i;

const KEY = "orchid:copilot";

export function loadSettings(storage: KeyValueStore | null): CopilotSettings {
  try {
    const saved = JSON.parse(storage?.getItem(KEY) ?? "{}") as Partial<CopilotSettings>;
    const record = <T>(v: unknown) => (typeof v === "object" && v !== null ? { ...(v as Record<string, T>) } : {});
    const strings = (v: unknown) => (Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : []);
    const customAgents = Array.isArray(saved.customAgents)
      ? saved.customAgents.filter((c): c is CustomAgentConfig => !!c && typeof c === "object" && typeof c.id === "string" && typeof c.name === "string" && typeof c.command === "string")
      : undefined;
    const pool = allAgents({ customAgents });
    const agent = pool.find((a) => a.id === saved.agent)?.id ?? DEVIN.id;
    const surveyedAt = record<number>(saved.surveyedAt);
    const staleCatalog = saved.catalogVersion !== CATALOG_VERSION;
    const recentModels = strings(saved.recentModels);
    const off = strings(saved.off);
    const efforts = staleCatalog ? {} : record<ConfigChoice[]>(saved.efforts);
    return {
      agent,
      models: record<string>(saved.models),
      defaultModel: typeof saved.defaultModel === "string" && pool.some((a) => a.id === parseModelKey(saved.defaultModel!).agent) ? saved.defaultModel : undefined,
      defaultEffort: typeof saved.defaultEffort === "string" ? saved.defaultEffort : undefined,
      ...(Object.keys(efforts).length ? { efforts } : {}),
      catalog: staleCatalog ? {} : record<ConfigChoice[]>(saved.catalog),
      ...(!staleCatalog && Object.keys(surveyedAt).length ? { surveyedAt } : {}),
      catalogVersion: CATALOG_VERSION,
      unavailable: strings(saved.unavailable),
      ...(recentModels.length ? { recentModels } : {}),
      ...(customAgents?.length ? { customAgents } : {}),
      ...(off.length ? { off } : {}),
    };
  } catch {
    return freshSettings();
  }
}

export function saveSettings(storage: KeyValueStore | null, settings: CopilotSettings) {
  try {
    storage?.setItem(KEY, JSON.stringify(settings));
  } catch {
    // Not remembered; still applied.
  }
}

/** Split a command line into words, honouring '…' and "…" quotes and \ escapes. */
export function splitCommand(line: string): string[] {
  const words: string[] = [];
  let word = "";
  let inWord = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === "\\" && quote === '"' && i + 1 < line.length) word += line[++i];
      else word += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      inWord = true;
    } else if (ch === "\\" && i + 1 < line.length) {
      word += line[++i];
      inWord = true;
    } else if (/\s/.test(ch)) {
      if (inWord) words.push(word);
      word = "";
      inWord = false;
    } else {
      word += ch;
      inWord = true;
    }
  }
  if (inWord) words.push(word);
  return words;
}

/** The model to start with until one is chosen: Devin's free SWE-2.1. */
export const DEFAULT_MODELS = ["swe-2-1-medium", "swe-2-flash-medium"];

/** The model to switch to: the one chosen last time, else a default, else
 *  the agent's own if it is offered, else the first offered. Null to keep
 *  the agent's own. */
export function pickModel(offered: string[], remembered: string | undefined, current: string): string | null {
  const pick = [remembered, ...DEFAULT_MODELS].find((v) => v !== undefined && offered.includes(v));
  if (pick) return pick;
  return offered.includes(current) ? null : (offered[0] ?? null);
}
