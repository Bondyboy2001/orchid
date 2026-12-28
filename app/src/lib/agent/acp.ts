// The part of the Agent Client Protocol (agentclientprotocol.com) Orchid
// speaks, as types, and a client over an `RpcConnection`. Fields Orchid
// doesn't use are left out; agents send more.
import { errorMessage } from "../primitives/errorMessage";
import { INTERNAL_ERROR, METHOD_NOT_FOUND, RpcConnection, RpcFailure } from "./rpc";

const PROTOCOL_VERSION = 1;

// ---- Content ----

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "resource_link"; uri: string; name: string; mimeType?: string }
  | { type: "resource"; resource: { uri: string; text?: string; mimeType?: string } }
  | { type: "image"; data: string; mimeType: string };

export type ToolKind = "read" | "edit" | "delete" | "move" | "search" | "execute" | "think" | "fetch" | "switch_mode" | "other";
export type ToolStatus = "pending" | "in_progress" | "completed" | "failed";

export type ToolCallContent =
  | { type: "content"; content: ContentBlock }
  | {
      type: "diff";
      path: string;
      oldText?: string | null;
      newText: string;
      /** Precomputed in Rust by `orchid-run/src/agent.rs` off the WebView thread. */
      precomputedDiff?: {
        path: string;
        hunks: ({ op: " " | "+" | "-"; text: string }[] | { skipped: number })[];
        added: number;
        removed: number;
      };
    }
  | { type: "terminal"; terminalId: string };

export interface ToolCallFields {
  toolCallId: string;
  title?: string;
  kind?: ToolKind;
  status?: ToolStatus;
  content?: ToolCallContent[];
  locations?: { path: string; line?: number }[];
  rawInput?: unknown;
  rawOutput?: unknown;
}

export interface PlanEntry {
  content: string;
  priority?: "high" | "medium" | "low";
  status: "pending" | "in_progress" | "completed";
}

// ---- Session config (model, mode, …) ----

export interface ConfigChoice {
  value: string;
  name: string;
  description?: string;
}

export interface ConfigOption {
  id: string;
  name: string;
  /** "model", "mode", "thought_level", … */
  category?: string;
  type: "select";
  currentValue: string;
  /** Flat, or in named groups. */
  options: ConfigChoice[] | { group: string; name: string; options: ConfigChoice[] }[];
}

/** Every choice of an option, groups flattened, "Default" first. */
export function choices(option: ConfigOption): ConfigChoice[] {
  const all = option.options.flatMap((o) => ("options" in o ? o.options : [o]));
  const isDefault = (c: ConfigChoice) => c.value.toLowerCase() === "default" || c.name.toLowerCase() === "default";
  return [...all.filter(isDefault), ...all.filter((c) => !isDefault(c))];
}

// ---- Updates ----

export type SessionUpdate =
  | { sessionUpdate: "user_message_chunk"; content: ContentBlock }
  | { sessionUpdate: "agent_message_chunk"; content: ContentBlock }
  | { sessionUpdate: "agent_thought_chunk"; content: ContentBlock }
  | ({ sessionUpdate: "tool_call" } & ToolCallFields)
  | ({ sessionUpdate: "tool_call_update" } & ToolCallFields)
  | { sessionUpdate: "plan"; entries: PlanEntry[] }
  | { sessionUpdate: "config_option_update"; configOptions: ConfigOption[] }
  | { sessionUpdate: "available_commands_update"; availableCommands: { name: string; description?: string }[] }
  /** `used` of the model's `size` tokens of context. */
  | { sessionUpdate: "usage_update"; used?: number; size?: number; [key: string]: unknown }
  | { sessionUpdate: "session_info_update"; title?: string | null };

// ---- Requests ----

interface AuthMethod {
  id: string;
  name: string;
  description?: string | null;
}

interface InitializeResult {
  protocolVersion: number;
  agentInfo?: { name: string; title?: string; version?: string };
  agentCapabilities?: {
    loadSession?: boolean;
    promptCapabilities?: { image?: boolean; embeddedContext?: boolean };
    /** `systemPrompt` set: the agent takes one on `session/new` and `session/load`. */
    sessionCapabilities?: { systemPrompt?: object | null } | null;
  };
  authMethods?: AuthMethod[];
}

interface NewSessionResult {
  sessionId: string;
  configOptions?: ConfigOption[] | null;
}

export type StopReason = "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled";

interface PermissionOption {
  optionId: string;
  name: string;
  kind: "allow_once" | "allow_always" | "reject_once" | "reject_always";
}

export interface PermissionRequest {
  sessionId: string;
  toolCall: ToolCallFields;
  options: PermissionOption[];
}

/** An MCP server the agent starts for a session (ACP's stdio form). */
export interface McpServer {
  name: string;
  command: string;
  args: string[];
  env: { name: string; value: string }[];
}

export type PermissionOutcome = { outcome: "cancelled" } | { outcome: "selected"; optionId: string };

export interface ReadTextFile {
  sessionId: string;
  path: string;
  /** 1-based first line. */
  line?: number | null;
  limit?: number | null;
}

export interface WriteTextFile {
  sessionId: string;
  path: string;
  content: string;
}

/** What a session starts with beyond its folder and tools. */
export interface SessionSetup {
  /** Added to the agent's own system prompt (agents that take one). */
  systemPrompt?: string;
  /** The agent's own `_meta` (Claude Code's `claudeCode.options`). */
  meta?: Record<string, unknown>;
}

function sessionExtras({ systemPrompt, meta }: SessionSetup) {
  return {
    ...(systemPrompt ? { systemPrompt: { mode: "append", content: [{ type: "text", text: systemPrompt }] } } : {}),
    ...(meta ? { _meta: meta } : {}),
  };
}

export interface AcpRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export type AcpResponse =
  | { kind: "ok"; result: unknown }
  | { kind: "err"; error: AcpRpcError };

export type AgentEvent =
  | { kind: "update"; sessionId: string; update: SessionUpdate }
  | { kind: "request"; id: number | string; method: string; params: unknown };

interface AcpTransport {
  request<T>(method: string, params: unknown): Promise<T>;
  notify(method: string, params: unknown): void;
}

/** What the client does for the agent. */
export interface ClientHandlers {
  update(sessionId: string, update: SessionUpdate): void;
  requestPermission(request: PermissionRequest): Promise<PermissionOutcome>;
  readTextFile(request: ReadTextFile): Promise<{ content: string }>;
  writeTextFile(request: WriteTextFile): Promise<null>;
}

async function handleClientRequest(handlers: ClientHandlers, method: string, params: unknown) {
  switch (method) {
    case "session/request_permission":
      return { outcome: await handlers.requestPermission(params as PermissionRequest) };
    case "fs/read_text_file":
      return handlers.readTextFile(params as ReadTextFile);
    case "fs/write_text_file":
      return handlers.writeTextFile(params as WriteTextFile);
    default:
      throw new RpcFailure(METHOD_NOT_FOUND, `Orchid doesn't support ${method}`);
  }
}

export function dispatchAgentEvents(
  events: AgentEvent[],
  handlers: ClientHandlers,
  reply: (id: number | string, result: unknown, error?: AcpRpcError) => void | Promise<void>,
) {
  for (const event of events) {
    if (event.kind === "update") {
      handlers.update(event.sessionId, event.update);
      continue;
    }
    const { id, method, params } = event;
    void handleClientRequest(handlers, method, params).then(
      (result) => void Promise.resolve(reply(id, result)).catch(() => {}),
      (e: unknown) => {
        const err: AcpRpcError =
          e instanceof RpcFailure
            ? { code: e.code, message: e.message, data: e.data }
            : { code: INTERNAL_ERROR, message: errorMessage(e) };
        void Promise.resolve(reply(id, null, err)).catch(() => {});
      },
    );
  }
}

/** Orchid's side of an ACP connection. */
export class AcpClient {
  readonly rpc: AcpTransport;

  constructor(rpc: AcpTransport, handlers?: ClientHandlers) {
    this.rpc = rpc;
    if (handlers && rpc instanceof RpcConnection) {
      rpc.onNotification = (method, params) => {
        if (method === "session/update") {
          const p = params as { sessionId: string; update: SessionUpdate };
          handlers.update(p.sessionId, p.update);
        }
      };
      rpc.onRequest = (method, params) => handleClientRequest(handlers, method, params);
    }
  }

  initialize() {
    return this.rpc.request<InitializeResult>("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false },
      clientInfo: { name: "orchid", title: "Orchid", version: "0.1.0" },
    });
  }

  newSession(cwd: string, mcpServers: McpServer[] = [], setup: SessionSetup = {}) {
    return this.rpc.request<NewSessionResult>("session/new", { cwd, mcpServers, ...sessionExtras(setup) });
  }

  /** Reopen an earlier chat (agents with `loadSession`). The agent replays
   *  it as updates before answering. */
  loadSession(sessionId: string, cwd: string, mcpServers: McpServer[] = [], setup: SessionSetup = {}) {
    return this.rpc.request<Omit<NewSessionResult, "sessionId"> | null>("session/load", { sessionId, cwd, mcpServers, ...sessionExtras(setup) });
  }

  prompt(sessionId: string, prompt: ContentBlock[]) {
    return this.rpc.request<{ stopReason: StopReason }>("session/prompt", { sessionId, prompt });
  }

  cancel(sessionId: string) {
    this.rpc.notify("session/cancel", { sessionId });
  }

  setConfigOption(sessionId: string, configId: string, value: string) {
    return this.rpc.request<{ configOptions?: ConfigOption[] }>("session/set_config_option", { sessionId, configId, value });
  }
}
