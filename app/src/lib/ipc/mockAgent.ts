// A scripted ACP agent for the browser mock (development and UI tests): it
// streams a reply, and depending on the message runs a shell command (after
// asking), edits a note through the client (`fs/*`), or writes a file itself
// (as opencode does); it reports context use after each reply, and names the
// chat when asked to. Not shipped in the app.

interface MockAgentHost {
  /** The vault folder (absolute). */
  root: string;
  /** Write a vault file as another program would. */
  writeFile(path: string, text: string): void;
  /** A vault file's text on disk, or null. */
  readFile(path: string): string | null;
  /** A line from the agent to Orchid. */
  send(line: string): void;
  /** The models it offers, if not Devin's. */
  models?: { value: string; name: string }[];
  /** The model its chats start on, if it offers it (Devin's `agent.model`). */
  startModel?: string;
  systemPrompts?: boolean;
  /** Not signed in: it won't start a chat. */
  signedOut?: boolean;
}

interface Request {
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string };
}

const MODELS = [
  { value: "adaptive", name: "Adaptive" },
  { value: "swe-2-1-medium", name: "SWE-2.1" },
  { value: "swe-2-flash-medium", name: "SWE-2 Flash" },
  { value: "swe-2-1-lightning", name: "SWE-2.1 Lightning" },
];

/** What the agent corrects in someone's Spanish: the words, what they should be, and why. */
const MISTAKES: [string, string, string][] = [
  ["una pan", "un pan", "“Pan” is masculine, so it takes “un”."],
  ["es muy cerca", "está muy cerca", "Use “estar” to say where something is."],
  ["visitar mi", "visitar a mi", "Put “a” before a person."],
];

/** The next turn of the event loop: a 1 ms timer takes several on a busy Mac. */
export const nextTurn = () =>
  new Promise<void>((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      resolve();
    };
    port2.postMessage(0);
  });

export class MockAgent {
  /** Every message the client sent (UI tests read this). */
  readonly received: Request[] = [];
  /** What `chunkMs` is for agents started from now on (tests set it). */
  static chunkMs = 15;
  /** Delay between streamed chunks, ms (0: the next turn of the event loop). */
  chunkMs = MockAgent.chunkMs;
  /** The next message fails (as a model that's down would), then this resets. */
  failNext = false;
  #host: MockAgentHost;
  #nextId = 1;
  #waiting = new Map<number | string, (r: Request) => void>();
  /** Sessions told to stop. */
  #cancelled = new Set<string>();
  /** How long a "slow" message waits, ms. */
  slowMs = 5000;
  /** The chat in use; each `session/new` starts the next. */
  #session = "mock-session";
  #sessions = 0;
  /** `session/load` fails, as if the agent lost its chats. */
  forgets = false;
  /** Context tokens the chat uses (grows with each message). */
  #used = 0;
  /** Messages per chat, so `session/load` can pick one up again. */
  #history = new Map<string, string[]>();
  #options = [
    { id: "model", name: "Model", category: "model", type: "select", currentValue: MODELS[0].value, options: MODELS },
    {
      id: "effort",
      name: "Effort",
      category: "thought_level",
      type: "select",
      currentValue: "medium",
      options: [
        { value: "default", name: "Default" },
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ],
    },
    {
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: "build",
      options: [
        { value: "build", name: "Build" },
        { value: "plan", name: "Plan" },
      ],
    },
  ];

  constructor(host: MockAgentHost) {
    this.#host = host;
    if (host.models?.length) Object.assign(this.#options[0], { options: host.models, currentValue: host.models[0].value });
    const model = this.#options[0];
    if (model.options.some((c) => c.value === host.startModel)) model.currentValue = host.startModel!;
  }

  receive(line: string) {
    const msg = JSON.parse(line) as Request;
    this.received.push(msg);
    if (msg.method === undefined) {
      const resolve = msg.id !== undefined ? this.#waiting.get(msg.id) : undefined;
      if (resolve && msg.id !== undefined) {
        this.#waiting.delete(msg.id);
        resolve(msg);
      }
      return;
    }
    if (msg.method === "session/cancel") {
      this.#cancelled.add(String(msg.params?.sessionId));
      return;
    }
    void this.#handle(msg).then(
      (result) => this.#reply(msg.id!, { result }),
      (e: Error & { code?: number }) => this.#reply(msg.id!, { error: { code: e.code ?? -32603, message: e.message } }),
    );
  }

  /** Ask the client something, as the agent does mid-reply (tests). */
  ask(method: string, params: unknown) {
    return this.#request(method, params);
  }

  async #handle(msg: Request): Promise<unknown> {
    const p = msg.params ?? {};
    switch (msg.method) {
      case "initialize":
        return {
          protocolVersion: 1,
          agentInfo: { name: "mock", title: "Mock agent" },
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: { embeddedContext: true, image: true },
            ...(this.#host.systemPrompts ? { sessionCapabilities: { systemPrompt: {} } } : {}),
          },
          authMethods: [],
        };
      case "session/new":
        if (this.#host.signedOut) throw Object.assign(new Error("Not authenticated. Run `login` in a terminal first."), { code: -32000 });
        this.#session = this.#sessions++ ? `mock-session-${this.#sessions}` : "mock-session";
        this.#history.set(this.#session, []);
        this.#used = 0;
        this.#commands();
        return { sessionId: this.#session, configOptions: this.#options };
      case "session/load": {
        const id = String(p.sessionId);
        const said = this.#history.get(id);
        if (!said || this.forgets) throw Object.assign(new Error(`No chat ${id}`), { code: -32002 });
        this.#session = id;
        // Replays the chat, as agents do.
        for (const text of said) this.#update({ sessionUpdate: "user_message_chunk", content: { type: "text", text } });
        this.#commands();
        return { configOptions: this.#options };
      }
      case "session/set_config_option": {
        const option = this.#options.find((o) => o.id === p.configId);
        if (option) option.currentValue = String(p.value);
        return { configOptions: this.#options };
      }
      case "session/prompt":
        return this.#prompt(String(p.sessionId), p.prompt as { type: string; text?: string; uri?: string }[]);
      default:
        throw new Error(`mock agent: no ${msg.method}`);
    }
  }

  async #prompt(session: string, blocks: { type: string; text?: string; uri?: string; resource?: { uri: string } }[]) {
    this.#cancelled.delete(session);
    const stopped = () => this.#cancelled.has(session);
    const text = blocks.find((b) => b.type === "text")?.text ?? "";
    this.#history.get(session)?.push(text);
    // The note sent: linked, or its text sent whole (a PDF's or a site's text isn't it).
    const link = blocks.find((b) => b.type === "resource_link")?.uri
      ?? blocks.find((b) => b.type === "resource" && !/\.pdf$/i.test(b.resource!.uri))?.resource!.uri;
    // One it already has is only named.
    const named = blocks.map((b) => /^\(I'm looking at “([^”]+)” in the vault/.exec(b.text ?? "")?.[1]).find(Boolean);
    const note = link ? decodeURI(link.replace(/^file:\/\//, "")) : named ? `${this.#host.root.replace(/\/$/, "")}/${named}` : null;
    if (/\bsign-in\b/i.test(text)) throw Object.assign(new Error("Authentication required"), { code: -32000 });
    // A model the provider no longer serves.
    if (/\bunsupported model\b/i.test(text)) throw Object.assign(new Error("Internal error: model not supported (Request ID: abc)"), { code: -32603 });
    // Correcting someone's writing: one line of JSON for each numbered sentence.
    if (text.includes("someone learning it")) {
      const lines = [...text.matchAll(/^(\d+): (.*)$/gm)].map(([, n, sentence]) => {
        const why: [string, string][] = [];
        let right = sentence!;
        for (const [wrong, put, reason] of MISTAKES) {
          if (!right.includes(wrong)) continue;
          right = right.replace(wrong, put);
          why.push([wrong, reason]);
        }
        return JSON.stringify({ n: Number(n), right, why });
      });
      await this.#stream(session, "agent_message_chunk", lines.join("\n"));
      return { stopReason: "end_turn" };
    }
    if (this.failNext) {
      this.failNext = false;
      throw Object.assign(new Error("Provider returned error: 429 rate limited"), { code: -32603 });
    }
    await this.#stream(session, "agent_thought_chunk", "Thinking about it.");
    if (/\bslow\b/i.test(text)) await this.#sleep(this.slowMs, session);
    if (stopped()) return { stopReason: "cancelled" };
    if (/\brun\b/i.test(text)) await this.#runCommand(session);
    if (/\bedit\b/i.test(text) && note) await this.#editThroughClient(session, note);
    if (/\bdisk\b/i.test(text) && note) await this.#editOnDisk(session, note);
    if (/\bshell\b/i.test(text) && note) await this.#shellWrite(session, note);
    if (/\bnew note\b/i.test(text) && note) await this.#writeBeside(session, note);
    if (stopped()) return { stopReason: "cancelled" };
    if (/\bname me\b/i.test(text)) this.#update({ sessionUpdate: "session_info_update", title: "A chat the agent named" }, session);
    if (/\bsteps\b/i.test(text)) await this.#lookAround(session);
    const cited = /\bcite\b/i.test(text) ? "\n\nSee [p. 2](three.pdf#page=2)." : "";
    const reply = /\bshowcase\b/i.test(text) ? SHOWCASE : `Done. Here is **bold**, \`code\` and a list:\n\n- one\n- two\n\nYou said: ${text}${cited}`;
    await this.#stream(session, "agent_message_chunk", reply);
    this.#used += 12_000;
    this.#update({ sessionUpdate: "usage_update", used: this.#used, size: 128_000, cost: { amount: 0, currency: "USD" } }, session);
    return { stopReason: stopped() ? "cancelled" : "end_turn" };
  }

  /** The agent's own slash commands, sent once the chat has started (after
   *  the reply to `session/new`). */
  #commands() {
    setTimeout(() =>
      this.#update({
        sessionUpdate: "available_commands_update",
        availableCommands: [
          { name: "compact", description: "Summarise the chat so far" },
          { name: "review", description: "Review the changes" },
        ],
      }),
    0);
  }

  /** Six reads in a row, as an agent finding its way round. */
  async #lookAround(session: string) {
    for (let i = 0; i < 6; i++) {
      this.#update({ sessionUpdate: "tool_call", toolCallId: `look-${i}`, title: `read ${i}`, kind: "read", status: "completed" }, session);
      await this.#sleep(this.chunkMs, session);
    }
  }

  /** Ask before `toolCall` (opencode's three choices); true if allowed. */
  async #allowed(session: string, toolCall: Record<string, unknown>) {
    const answer = await this.#request("session/request_permission", {
      sessionId: session,
      toolCall,
      options: [
        { optionId: "once", name: "Allow once", kind: "allow_once" },
        { optionId: "always", name: "Always allow", kind: "allow_always" },
        { optionId: "reject", name: "Reject", kind: "reject_once" },
      ],
    });
    const outcome = (answer.result as { outcome: { outcome: string; optionId?: string } }).outcome;
    return outcome.outcome === "selected" && outcome.optionId !== "reject";
  }

  #rejected(session: string, toolCallId: string) {
    this.#update({ sessionUpdate: "tool_call_update", toolCallId, status: "failed", content: [{ type: "content", content: { type: "text", text: "Rejected" } }] }, session);
  }

  async #runCommand(session: string) {
    const toolCallId = `run-${this.#nextId}`;
    this.#update({ sessionUpdate: "tool_call", toolCallId, title: "ls", kind: "execute", status: "pending", rawInput: { command: "ls" } }, session);
    const allowed = await this.#allowed(session, { toolCallId, title: "ls", kind: "execute", rawInput: { command: "ls" } });
    this.#update({
      sessionUpdate: "tool_call_update",
      toolCallId,
      status: allowed ? "completed" : "failed",
      content: [{ type: "content", content: { type: "text", text: allowed ? "Start here.md\nWelcome.md" : "Rejected" } }],
    }, session);
  }

  async #editThroughClient(session: string, path: string) {
    const toolCallId = `edit-${this.#nextId}`;
    this.#update({ sessionUpdate: "tool_call", toolCallId, title: "edit", kind: "edit", status: "pending" }, session);
    const read = await this.#request("fs/read_text_file", { sessionId: session, path });
    if (read.error) throw new Error(read.error.message);
    const oldText = (read.result as { content: string }).content;
    const newText = `${oldText.replace(/\n?$/, "\n")}Added by the agent.\n`;
    if (!(await this.#allowed(session, { toolCallId, title: "edit", kind: "edit", locations: [{ path }] }))) return this.#rejected(session, toolCallId);
    this.#update({ sessionUpdate: "tool_call_update", toolCallId, status: "in_progress", locations: [{ path }] }, session);
    await this.#sleep(this.chunkMs, session);
    const write = await this.#request("fs/write_text_file", { sessionId: session, path, content: newText });
    if (write.error) throw new Error(write.error.message);
    this.#update({ sessionUpdate: "tool_call_update", toolCallId, status: "completed", content: [{ type: "diff", path, oldText, newText }] }, session);
  }

  /** Write a new, named note in the folder of `note`. */
  async #writeBeside(session: string, note: string) {
    const toolCallId = `new-${this.#nextId}`;
    const path = `${note.slice(0, note.lastIndexOf("/"))}/Pork Belly.md`;
    const newText = "# Pork Belly\n\n- 500 g pork belly\n";
    this.#update({ sessionUpdate: "tool_call", toolCallId, title: "write", kind: "edit", status: "pending", locations: [{ path }] }, session);
    if (!(await this.#allowed(session, { toolCallId, title: "write", kind: "edit", locations: [{ path }] }))) return this.#rejected(session, toolCallId);
    const write = await this.#request("fs/write_text_file", { sessionId: session, path, content: newText });
    if (write.error) throw new Error(write.error.message);
    this.#update({ sessionUpdate: "tool_call_update", toolCallId, status: "completed", content: [{ type: "diff", path, oldText: null, newText }] }, session);
  }

  async #editOnDisk(session: string, path: string) {
    const toolCallId = `disk-${this.#nextId}`;
    const rel = path.slice(this.#host.root.replace(/\/$/, "").length + 1);
    this.#update({ sessionUpdate: "tool_call", toolCallId, title: "write", kind: "edit", status: "pending", locations: [{ path }] }, session);
    if (!(await this.#allowed(session, { toolCallId, title: "write", kind: "edit", locations: [{ path }] }))) return this.#rejected(session, toolCallId);
    this.#update({ sessionUpdate: "tool_call_update", toolCallId, status: "in_progress" }, session);
    await this.#sleep(this.chunkMs, session);
    const newText = "# Rewritten\n\nThe agent wrote this on disk.\n";
    const oldText = this.#host.readFile(rel);
    this.#host.writeFile(rel, newText);
    this.#update({ sessionUpdate: "tool_call_update", toolCallId, status: "completed", content: [{ type: "diff", path, oldText, newText }] }, session);
  }

  /** A command that rewrites the note and makes a file: no diff reported. */
  async #shellWrite(session: string, path: string) {
    const toolCallId = `shell-${this.#nextId}`;
    const rel = path.slice(this.#host.root.replace(/\/$/, "").length + 1);
    this.#update({ sessionUpdate: "tool_call", toolCallId, title: "python fix.py", kind: "execute", status: "in_progress" }, session);
    this.#host.writeFile(rel, `${this.#host.readFile(rel)}\nAdded by a script.\n`);
    this.#host.writeFile("made by script.md", "# Made\n");
    this.#update({ sessionUpdate: "tool_call_update", toolCallId, status: "completed" }, session);
  }

  async #stream(session: string, kind: string, text: string) {
    for (const piece of text.match(/[\s\S]{1,12}/g) ?? []) {
      if (this.#cancelled.has(session)) return;
      this.#update({ sessionUpdate: kind, content: { type: "text", text: piece } }, session);
      await this.#sleep(this.chunkMs, session);
    }
  }

  #update(update: Record<string, unknown>, session = this.#session) {
    this.#host.send(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: session, update } }));
  }

  #request(method: string, params: unknown): Promise<Request> {
    const id = `agent-${this.#nextId++}`;
    return new Promise((resolve) => {
      this.#waiting.set(id, resolve);
      this.#host.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  #reply(id: number | string, body: { result?: unknown; error?: unknown }) {
    this.#host.send(JSON.stringify({ jsonrpc: "2.0", id, ...body }));
  }

  /** Wait `ms`, or less if the turn is cancelled. */
  #sleep(ms: number, session: string) {
    if (!ms) return nextTurn();
    const end = Date.now() + ms;
    return new Promise<void>((resolve) => {
      const tick = () => (this.#cancelled.has(session) || Date.now() >= end ? resolve() : setTimeout(tick, Math.min(50, end - Date.now())));
      setTimeout(tick, Math.min(ms, 50));
    });
  }
}

/** A reply using every kind of Markdown the chat renders (for trying the look). */
const SHOWCASE = `## The residue theorem

Let $f$ be holomorphic inside and on a positively oriented simple closed contour $\\gamma$, except at isolated singularities $a_1, \\dots, a_n$ inside $\\gamma$. Then

$$\\oint_\\gamma f(z)\\,dz = 2\\pi i \\sum_{k=1}^{n} \\operatorname{Res}(f, a_k)$$

**Computing residues**

| Singularity | Residue |
|---|---|
| Simple pole | $\\lim_{z\\to a}(z-a)f(z)$ |
| Pole of order $m$ | $\\frac{1}{(m-1)!}\\lim_{z\\to a}\\frac{d^{m-1}}{dz^{m-1}}\\big[(z-a)^m f(z)\\big]$ |
| Essential | coefficient $c_{-1}$ of the Laurent series |

### Worked example

Close the real line with a large upper semicircle; the only pole inside is $z = i$:

$$\\int_{-\\infty}^{\\infty} \\frac{dx}{1+x^2} = 2\\pi i \\cdot \\operatorname{Res}\\!\\left(\\frac{1}{1+z^2},\\, i\\right) = 2\\pi i \\cdot \\frac{1}{2i} = \\pi$$

> The arc's contribution vanishes because $|f(z)| \\le 1/(R^2-1)$ on it, so the integral over it is $O(1/R)$.

> [!tip] Jordan's lemma
> For $\\int \\frac{\\cos x}{1+x^2}\\,dx$ take the real part of $e^{iz}$ instead.

A quick numerical check, with ==mpmath==:

\`\`\`python
import mpmath as mp

f = lambda z: 1 / (1 + z**2)
# circle of radius 2 around 0 encloses both poles ±i
circle = lambda t: 2 * mp.exp(1j * t)
dz = lambda t: 2j * mp.exp(1j * t)

total = mp.quad(lambda t: f(circle(t)) * dz(t), [0, 2 * mp.pi])
print(total)  # residues at ±i cancel: 0

real_line = mp.quad(f, [-mp.inf, mp.inf])
print(real_line, mp.pi)
\`\`\`

The contour, as a diagram:

\`\`\`mermaid
flowchart LR
  A[Real line] --> B[Upper semicircle] --> C((Residue at i))
\`\`\`

Next steps:

1. Read the *statement* again
2. Try **one more** example
   - a pole of order $2$
   - an essential singularity

- [x] Statement and simple-pole formula
- [ ] Add the worked example to \`Math.md\`

See [[Math]] for your Cauchy integral formula notes, or [[Missing note]].

---

#### Small heading
~~Old idea~~, and a [web link](https://example.com).
`;
