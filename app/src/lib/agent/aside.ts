// A question asked of the copilot's agent apart from any chat: a session of
// its own, with no tools and no way to change a file. Its program is kept a
// few minutes for the next one.
import type { Backend } from "../ipc/backend";
import { START_TIMEOUT_MS, withTimeout } from "../state/copilotHelpers";
import { AcpClient, type ClientHandlers, type ConfigOption, dispatchAgentEvents } from "./acp";
import { type AgentPreset, splitCommand } from "./agents";
import { INVALID_PARAMS, RpcFailure } from "./rpc";

/** Who is asked, and how its session is set. */
export interface Asking {
  agent: AgentPreset;
  /** The model it will be switched to, if known. */
  model: string | null;
  root: string;
  /** The options to change in its session, as [id, value]. */
  choose(options: ConfigOption[]): [string, string][];
}

interface Asked extends Asking {
  /** Its reply as it comes, a piece at a time. */
  onText(text: string): void;
  /** Aborted, the reply is left where it is. */
  signal: AbortSignal;
}

interface Live {
  id: number;
  agent: AgentPreset;
  client: AcpClient;
  ready: Promise<unknown>;
  /** Rejects once its program ends. */
  died: Promise<never>;
  heard: Map<string, (text: string) => void>;
  /** A session opened ahead for the next question, for `model`. */
  spare: { model: string | null; session: Promise<string> } | null;
}

const REST_AFTER_MS = 5 * 60_000;

export class Aside {
  readonly #backend: Backend;
  readonly #nextId: () => number;
  #live: Live | null = null;
  #rest: ReturnType<typeof setTimeout> | undefined;
  #asking = 0;

  constructor(backend: Backend, nextId: () => number) {
    this.#backend = backend;
    this.#nextId = nextId;
  }

  /** Have its program and a session ready: a question is soon to be asked. */
  prepare(asking: Asking) {
    const live = this.#start(asking.agent, asking.model);
    if (live.spare?.model !== asking.model) {
      const session = this.#open(live, asking);
      const spare = (live.spare = { model: asking.model, session });
      session.catch(() => {
        if (live.spare === spare) live.spare = null;
      });
    }
    this.#restLater();
  }

  async #open({ client, ready }: Live, { agent, root, choose }: Asking): Promise<string> {
    await ready;
    const { sessionId, configOptions } = await withTimeout(client.newSession(root, [], { meta: agent.sessionMeta }), START_TIMEOUT_MS, `${agent.name} didn't answer`);
    for (const [id, value] of choose(configOptions ?? [])) await client.setConfigOption(sessionId, id, value).catch(() => {});
    return sessionId;
  }

  #restLater() {
    clearTimeout(this.#rest);
    if (!this.#asking) this.#rest = setTimeout(() => this.stop(), REST_AFTER_MS);
  }

  /** Ask `text`; resolves once it's answered, or aborted. */
  async ask(text: string, { onText, signal, ...asking }: Asked): Promise<void> {
    clearTimeout(this.#rest);
    this.#asking++;
    const live = this.#start(asking.agent, asking.model);
    const { client, died, heard } = live;
    let session: string | undefined;
    let stop = () => {};
    const aborted = new Promise<void>((resolve) => (stop = resolve));
    signal.addEventListener("abort", stop);
    const answer = async () => {
      const spare = live.spare?.model === asking.model ? live.spare.session : null;
      live.spare = null;
      session = await (spare?.catch(() => this.#open(live, asking)) ?? this.#open(live, asking));
      if (signal.aborted) return;
      heard.set(session, onText);
      await client.prompt(session, [{ type: "text", text }]);
    };
    try {
      const answered = answer();
      answered.catch(() => {}); // it may fail after its program's end was told of
      await Promise.race([answered, died, aborted]);
    } catch (e) {
      // Started afresh next time: signed in to meanwhile, it only then knows.
      if (this.#live === live) this.stop();
      throw e;
    } finally {
      signal.removeEventListener("abort", stop);
      if (session) {
        heard.delete(session);
        if (signal.aborted) client.cancel(session);
      }
      this.#asking--;
      this.#restLater();
    }
  }

  #start(agent: AgentPreset, model: string | null): Live {
    if (this.#live?.agent.id === agent.id) return this.#live;
    this.stop();
    const id = this.#nextId();
    const client = new AcpClient({
      request: (method, params) => this.#backend.agentRequest(id, method, params),
      notify: (method, params) => void this.#backend.agentNotify(id, method, params).catch(() => {}),
    });
    const heard: Live["heard"] = new Map();
    const refuse = () => Promise.reject(new RpcFailure(INVALID_PARAMS, "No files can be used here"));
    const handlers: ClientHandlers = {
      update: (session, update) => {
        if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") heard.get(session)?.(update.content.text);
      },
      requestPermission: () => Promise.resolve({ outcome: "cancelled" }),
      readTextFile: refuse,
      writeTextFile: refuse,
    };
    const [program, ...args] = splitCommand(agent.command);
    const ended = this.#backend.startAgent(id, program!, args, Object.entries(agent.env ?? {}), Object.entries(agent.files?.(model) ?? {}), (events) =>
      dispatchAgentEvents(events, handlers, (reqId, result, error) => this.#backend.agentReply(id, reqId, result, error).catch(() => {})),
    );
    const died = ended.then(() => {
      throw new Error(`${agent.name} stopped`);
    });
    died.catch(() => {
      if (this.#live?.id === id) this.#live = null;
    });
    const ready = withTimeout(client.initialize(), START_TIMEOUT_MS, `${agent.name} didn't answer`);
    ready.catch(() => {
      if (this.#live?.id === id) this.stop();
    });
    return (this.#live = { id, agent, client, ready, died, heard, spare: null });
  }

  stop() {
    clearTimeout(this.#rest);
    const id = this.#live?.id;
    this.#live = null;
    if (id !== undefined) void this.#backend.stopAgent(id).catch(() => {});
  }
}
