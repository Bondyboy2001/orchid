import { describe, expect, test, vi } from "vitest";
import { choices } from "./acp";
import { MockBackend } from "../ipc/mock";
import { Documents } from "../state/documents.svelte";
import {
  agentsOn, CATALOG_VERSION, CLAUDE, DEFAULT_MODELS, freshSettings, DEVIN, loadSettings, OPENCODE, modelKey, parseModelKey, pickModel, saveSettings, splitCommand,
} from "./agents";
import { compactDiff, unifiedDiff } from "./diff";
import { AgentFiles } from "./files";
import { highlightNow, loadLanguage } from "./highlight";
import { type Inline, MarkdownStream, parseMarkdown } from "./markdown";
import { RpcConnection, RpcFailure } from "./rpc";
import { applyUpdate, editedPaths, foldSteps, type Item, lastReplies, stepsLabel, type ToolItem, toolShown, lastUndoable, turnChanges, turnStart } from "./transcript";
import { fileLink } from "../paths";
import { memoryStorage } from "../test-utils";
import { type ChatMeta, chatJson, chatTitle, readChat, searchChats } from "./history";

/** Two connections wired to each other (lines delivered on a later task). */
function pair() {
  let a!: RpcConnection;
  let b!: RpcConnection;
  a = new RpcConnection((line) => void Promise.resolve().then(() => b.receive(line)));
  b = new RpcConnection((line) => void Promise.resolve().then(() => a.receive(line)));
  return { a, b };
}

describe("RpcConnection", () => {
  test("requests get their results, and errors as RpcFailure", async () => {
    const { a, b } = pair();
    b.onRequest = async (method, params) => {
      if (method === "add") return (params as number[]).reduce((x, y) => x + y, 0);
      throw new RpcFailure(-32000, "nope", { why: "auth" });
    };
    await expect(a.request("add", [1, 2, 3])).resolves.toBe(6);
    const error = await a.request("other", {}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RpcFailure);
    expect(error).toMatchObject({ code: -32000, message: "nope", data: { why: "auth" } });
  });

  test("an unknown method is 'method not found'; a plain throw is an internal error", async () => {
    const { a, b } = pair();
    await expect(a.request("missing", {})).rejects.toMatchObject({ code: -32601 });
    b.onRequest = async () => {
      throw new Error("boom");
    };
    await expect(a.request("x", {})).rejects.toMatchObject({ code: -32603, message: "boom" });
  });

  test("notifications arrive; junk lines are ignored", async () => {
    const { a, b } = pair();
    const got: unknown[] = [];
    b.onNotification = (method, params) => got.push([method, params]);
    b.receive("not json");
    b.receive("[1]");
    a.notify("session/update", { n: 1 });
    await Promise.resolve();
    await Promise.resolve();
    expect(got).toEqual([["session/update", { n: 1 }]]);
  });

  test("closing fails the calls still waiting", async () => {
    const sent: string[] = [];
    const rpc = new RpcConnection((line) => void sent.push(line));
    const call = rpc.request("slow", {});
    rpc.close(new Error("gone"));
    await expect(call).rejects.toThrow("gone");
    await expect(rpc.request("later", {})).rejects.toThrow("gone");
    expect(sent).toHaveLength(1);
  });

  test("a transport that rejects doesn't throw out of send", async () => {
    const rpc = new RpcConnection(() => Promise.reject(new Error("pipe closed")));
    rpc.notify("x", {});
    await Promise.resolve();
  });
});

describe("transcript", () => {
  test("chunks join into one message; a tool call starts a new one", () => {
    const items: Item[] = [];
    applyUpdate(items, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Hmm " } });
    applyUpdate(items, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "ok" } });
    applyUpdate(items, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hel" } });
    applyUpdate(items, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "lo" } });
    applyUpdate(items, { sessionUpdate: "tool_call", toolCallId: "t1", title: "read", kind: "read", status: "pending" });
    applyUpdate(items, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "More" } });
    expect(items.map((i) => [i.kind, "text" in i ? i.text : null])).toEqual([
      ["thought", "Hmm ok"],
      ["agent", "Hello"],
      ["tool", null],
      ["agent", "More"],
    ]);
  });

  test("tool updates merge into their call, as opencode sends them", () => {
    const items: Item[] = [];
    applyUpdate(items, { sessionUpdate: "tool_call", toolCallId: "e", title: "edit", kind: "edit", status: "pending", locations: [], rawInput: {} });
    const tool = applyUpdate(items, {
      sessionUpdate: "tool_call_update",
      toolCallId: "e",
      status: "in_progress",
      locations: [{ path: "/v/a.md" }],
      rawInput: { path: "a.md", oldString: "x", newString: "y" },
    }) as ToolItem;
    expect(tool.status).toBe("in_progress");
    expect(editedPaths(tool)).toEqual(["/v/a.md"]);
    applyUpdate(items, {
      sessionUpdate: "tool_call_update",
      toolCallId: "e",
      status: "completed",
      content: [{ type: "diff", path: "/v/a.md", oldText: "x\n", newText: "y\n" }],
    });
    expect(items).toHaveLength(1);
    expect(tool).toMatchObject({ status: "completed", title: "edit", toolKind: "edit", content: [] });
    expect(tool.diffs).toEqual([{ path: "/v/a.md", hunks: [[{ op: "-", text: "x" }, { op: "+", text: "y" }]], added: 1, removed: 1 }]);
    expect(editedPaths(tool)).toEqual(["/v/a.md"]);
    applyUpdate(items, { sessionUpdate: "tool_call", toolCallId: "s", title: "shell", kind: "execute", rawInput: { command: ["ls", "-la"] } });
    expect((items[1] as ToolItem).command).toBe("ls -la");
    // An update for a call we never saw is dropped.
    expect(applyUpdate(items, { sessionUpdate: "tool_call_update", toolCallId: "nope", status: "completed" })).toBeNull();
  });

  test("a tool's long output is kept cut short and its images dropped, here and in a reopened chat", () => {
    const book = "word ".repeat(100_000);
    const image = { type: "content" as const, content: { type: "image" as const, mimeType: "image/png", data: "A".repeat(300_000) } };
    const items: Item[] = [];
    applyUpdate(items, {
      sessionUpdate: "tool_call",
      toolCallId: "r",
      title: "read",
      kind: "read",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: book } }, image, { type: "content", content: { type: "text", text: "short" } }],
    });
    expect((items[0] as ToolItem).content).toHaveLength(2);
    const [long, short] = (items[0] as ToolItem).content as { type: "content"; content: { type: "text"; text: string } }[];
    expect(long.content.text.length).toBeLessThanOrEqual(4_000);
    expect(long.content.text.endsWith("…")).toBe(true);
    expect(short.content.text).toBe("short");
    const meta: ChatMeta = { id: "c", title: "t", notes: [], agent: "opencode", sessionId: null, created: 1, updated: 1 };
    const saved = JSON.stringify({ meta, items: [{ ...items[0], content: [{ type: "content", content: { type: "text", text: book } }, image] }] });
    const reopened = readChat(saved)!.items[0] as ToolItem;
    expect(chatJson(meta, [reopened]).length).toBeLessThan(5_000);
  });

  test("a plan is replaced within a turn, new in the next", () => {
    const items: Item[] = [];
    const plan = (n: number) => ({ sessionUpdate: "plan" as const, entries: [{ content: `step ${n}`, status: "pending" as const }] });
    applyUpdate(items, plan(1));
    applyUpdate(items, plan(2));
    expect(items).toHaveLength(1);
    items.push({ kind: "user", id: 99, text: "next", context: [] });
    applyUpdate(items, plan(3));
    expect(items.filter((i) => i.kind === "plan")).toHaveLength(2);
  });

  test("a turn's changes run from each file's first text before to its last after", () => {
    const items: Item[] = [{ kind: "user", id: 1, text: "edit", context: [] }];
    const edit = (id: string, path: string, oldText: string | null, newText: string) => {
      applyUpdate(items, { sessionUpdate: "tool_call", toolCallId: id, title: "edit", kind: "edit", status: "pending" });
      applyUpdate(items, { sessionUpdate: "tool_call_update", toolCallId: id, status: "completed", content: [{ type: "diff", path, oldText, newText }] });
    };
    edit("1", "/v/a.md", "a0", "a1");
    edit("2", "/v/new.md", null, "n1");
    edit("3", "/v/a.md", "a1", "a2");
    edit("4", "/v/same.md", "s", "s");
    expect(turnChanges(items, 0)).toEqual([
      { path: "/v/a.md", before: "a0", after: "a2" },
      { path: "/v/new.md", before: null, after: "n1" },
    ]);
    // A later turn that changed nothing isn't the one undone.
    items.push({ kind: "user", id: 2, text: "next", context: [] }, { kind: "agent", id: 3, text: "no edits" });
    expect(lastUndoable(items)).toBe(0);
    (items[0] as Extract<Item, { kind: "user" }>).undone = true;
    expect(lastUndoable(items)).toBe(-1);
  });
});

describe("parseMarkdown", () => {
  test("blocks and inline marks become a tree", () => {
    const blocks = parseMarkdown("# Title *x*\n\nSome `code`, **bold** and [a link](https://a.b).\nSecond line.\n\n- one\n- [x] done\n\n```py\nprint(1)\n```");
    expect(blocks[0]).toEqual({ t: "h", level: 1, c: [{ t: "text", v: "Title " }, { t: "em", c: [{ t: "text", v: "x" }] }] });
    expect(blocks[1]).toEqual({
      t: "p",
      c: [
        { t: "text", v: "Some " },
        { t: "code", v: "code" },
        { t: "text", v: ", " },
        { t: "strong", c: [{ t: "text", v: "bold" }] },
        { t: "text", v: " and " },
        { t: "link", href: "https://a.b", c: [{ t: "text", v: "a link" }] },
        { t: "text", v: ". Second line." },
      ],
    });
    expect(blocks[2]).toEqual({
      t: "list",
      ordered: false,
      start: 1,
      items: [[{ t: "p", c: [{ t: "text", v: "one" }] }], [{ t: "task", state: "done", c: [{ t: "text", v: "done" }] }]],
    });
    expect(blocks[3]).toEqual({ t: "code", lang: "py", v: "print(1)" });
  });

  test("brackets with no link address stay as written", () => {
    expect(parseMarkdown("⌘[ and ⌘] back")).toEqual([{ t: "p", c: [{ t: "text", v: "⌘[ and ⌘] back" }] }]);
  });

  test("tasks keep Obsidian's in-progress and cancelled states", () => {
    const tasks = parseMarkdown("- [ ] a\n- [/] b\n- [-] c\n- [X] d").flatMap((b) => (b.t === "list" ? b.items.flat() : []));
    expect(tasks.map((b) => (b.t === "task" ? b.state : b.t))).toEqual(["open", "partial", "cancelled", "done"]);
  });

  test("HTML stays text; tables and numbered lists come through", () => {
    const blocks = parseMarkdown('<img src=x onerror="alert(1)">\n\n3. a\n4. b\n\n| h |\n|---|\n| c |');
    expect(blocks[0]).toEqual({ t: "p", c: [{ t: "text", v: '<img src=x onerror="alert(1)">' }] });
    expect(blocks[1]).toMatchObject({ t: "list", ordered: true, start: 3 });
    expect(blocks[2]).toEqual({ t: "table", align: [null], head: [[{ t: "text", v: "h" }]], rows: [[[{ t: "text", v: "c" }]]] });
  });

  test("a table's columns keep the alignment their delimiter row names", () => {
    expect(parseMarkdown("| a | b | c | d |\n| :-- | :-: | --: | --- |\n| 1 | 2 | 3 | 4 |")[0]).toMatchObject({ align: ["left", "center", "right", null] });
  });

  test("keeps a table's empty cells in their columns, and every row as wide as the header", () => {
    const table = (src: string) => {
      const [block] = parseMarkdown(src);
      if (block.t !== "table") throw new Error(block.t);
      const text = (row: Inline[][]) => row.map((cell) => cell.map((c) => ("v" in c ? c.v : "")).join(""));
      return [text(block.head), ...block.rows.map(text)];
    };
    expect(table("| | Python `dict` | Rust |\n|---|---|---|\n| Order | kept | none |\n| a | | c |\n| | | c |\n| a |\n| a | b | c | d |")).toEqual([
      ["", "Python dict", "Rust"],
      ["Order", "kept", "none"],
      ["a", "", "c"],
      ["", "", "c"],
      ["a", "", ""],
      ["a", "b", "c"],
    ]);
    expect(table("a | b\n---|---\n1 | 2\n1 |")).toEqual([["a", "b"], ["1", "2"], ["1", ""]]);
  });

  test("the vault's syntax: maths, [[links]], ==highlights== and %%comments%%", () => {
    const [p, block] = parseMarkdown("Let $f$ be ==bright==, see [[Math|my notes]]%%hidden%%; it costs $5 and $6. Also $$x^2$$.\n\n$$\n\\oint f = 0\n$$");
    expect(p).toEqual({
      t: "p",
      c: [
        { t: "text", v: "Let " },
        { t: "math", tex: "f", display: false },
        { t: "text", v: " be " },
        { t: "mark", c: [{ t: "text", v: "bright" }] },
        { t: "text", v: ", see " },
        { t: "wikilink", target: "Math", label: "my notes" },
        { t: "text", v: "; it costs $5 and $6. Also " },
        { t: "math", tex: "x^2", display: true },
        { t: "text", v: "." },
      ],
    });
    expect(block).toEqual({ t: "math", tex: "\\oint f = 0" });
  });

  test("a callout keeps its type and title; a plain quote stays a quote", () => {
    const [callout, quote] = parseMarkdown("> [!warning] Careful now\n> body *here*\n\n> [!tip]\n\n> plain");
    expect(callout).toEqual({
      t: "quote",
      callout: { type: "warning", title: "Careful now", hue: "orange", icon: expect.any(Array), folded: false },
      c: [{ t: "p", c: [{ t: "text", v: "body " }, { t: "em", c: [{ t: "text", v: "here" }] }] }],
    });
    expect(quote).toEqual({ t: "quote", callout: { type: "tip", title: "Tip", hue: "teal", icon: expect.any(Array), folded: false }, c: [] });
    expect(parseMarkdown("> [!faq]- Folded\n> body")[0]).toMatchObject({ callout: { type: "faq", hue: "orange", folded: true } });
    expect(parseMarkdown("> [!theorem] **Main**\n> Statement.\n>\n> > [!proof]-\n> > - Done.")[0]).toMatchObject({
      t: "quote",
      callout: { type: "theorem", hue: "purple", folded: false },
      c: [
        { t: "p", c: [{ t: "text", v: "Statement." }] },
        {
          t: "quote",
          callout: { type: "proof", title: "Proof", hue: "grey", folded: true },
          c: [{ t: "list", ordered: false, items: [[{ t: "p", c: [{ t: "text", v: "Done." }] }]] }],
        },
      ],
    });
    expect(parseMarkdown("> [!note] Footnote 2 — shrinking $\\alpha$ restores convergence\n> body")[0]).toMatchObject({
      t: "quote",
      callout: {
        type: "note",
        hue: "blue",
        c: [
          { t: "text", v: "Footnote 2 — shrinking " },
          { t: "math", tex: "\\alpha", display: false },
          { t: "text", v: " restores convergence" },
        ],
      },
    });
    expect(parseMarkdown("> plain")[0]).toEqual({ t: "quote", c: [{ t: "p", c: [{ t: "text", v: "plain" }] }] });
  });

  test("a link written in <angle brackets> (to allow spaces) drops them", () => {
    expect(parseMarkdown("[a](<My Note.md>)")[0]).toEqual({ t: "p", c: [{ t: "link", href: "My Note.md", c: [{ t: "text", v: "a" }] }] });
  });

  test("a code block whose closing fence hasn't come yet is open, as unclosed maths is", () => {
    expect(parseMarkdown("```mermaid\nflowchart LR")[0]).toEqual({ t: "code", lang: "mermaid", v: "flowchart LR", open: true });
    expect(parseMarkdown("```mermaid\nflowchart LR\n```")[0]).toEqual({ t: "code", lang: "mermaid", v: "flowchart LR" });
  });

  test("blockquotes and callouts strip > prefixes from block maths and code without eating math >", () => {
    expect(parseMarkdown("> $$\n> \\tau(x) \\neq x \\qquad \\text{for every } x \\in B.\n> $$")).toEqual([
      { t: "quote", c: [{ t: "math", tex: "\\tau(x) \\neq x \\qquad \\text{for every } x \\in B." }] },
    ]);
    expect(parseMarkdown("> [!note] Theorem\n> $$\n> F : A \\longrightarrow (A \\to B).\n> $$")[0]).toMatchObject({
      t: "quote",
      callout: { type: "note", title: "Theorem" },
      c: [{ t: "math", tex: "F : A \\longrightarrow (A \\to B)." }],
    });
    expect(parseMarkdown("> > $$\n> > a\n> > > b\n> > $$")).toEqual([
      { t: "quote", c: [{ t: "quote", c: [{ t: "math", tex: "a\n> b" }] }] },
    ]);
    expect(parseMarkdown("$$\na\n> b\n$$")).toEqual([{ t: "math", tex: "a\n> b" }]);
    expect(parseMarkdown("> ```js\n> const x = 1;\n> const y = 2;\n> ```")).toEqual([
      { t: "quote", c: [{ t: "code", lang: "js", v: "const x = 1;\nconst y = 2;" }] },
    ]);
    expect(parseMarkdown(">     const x = 1;\n>     const y = 2;")).toEqual([
      { t: "quote", c: [{ t: "code", lang: "", v: "const x = 1;\nconst y = 2;" }] },
    ]);
    expect(parseMarkdown("> `foo\n> bar`")).toEqual([
      { t: "quote", c: [{ t: "p", c: [{ t: "code", v: "foo bar" }] }] },
    ]);
  });
});

describe("MarkdownStream", () => {
  const REPLY = [
    "# Plan\n\nFirst *we* read `a.md`, then:\n\n1. one\n2. two\n\n   more of two\n3. three\n\n",
    "Title\n=====\n\n> quoted\nlazy line\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n",
    "```ts\nconst x = 1;\n\nconst y = 2;\n```\n\n    indented\n\n    code\n\nEnd with **bold** and [a](https://a.b).\n",
  ].join("");

  test("streamed in pieces of any size, it parses the same as all at once", () => {
    const whole = parseMarkdown(REPLY);
    for (const size of [1, 3, 7, 16, 64]) {
      const stream = new MarkdownStream();
      for (let end = size; end < REPLY.length + size; end += size) {
        const text = REPLY.slice(0, end);
        expect(stream.parse(text), `${size} at ${end}`).toEqual(parseMarkdown(text));
      }
      expect(stream.parse(REPLY)).toEqual(whole);
    }
  });

  test("finished blocks are the same objects as text is added", () => {
    const stream = new MarkdownStream();
    const before = stream.parse("One.\n\nTwo.\n\nThr");
    const after = stream.parse("One.\n\nTwo.\n\nThree and more");
    expect(after[0]).toBe(before[0]);
    expect(after[1]).toBe(before[1]);
    expect(after[2]).not.toBe(before[2]);
    expect(after[2]).toEqual({ t: "p", c: [{ t: "text", v: "Three and more" }] });
  });

  test("text that isn't a continuation is parsed afresh", () => {
    const stream = new MarkdownStream();
    stream.parse("# A\n\nold");
    expect(stream.parse("new *text*")).toEqual(parseMarkdown("new *text*"));
  });

  test("a finished reply shown again isn't parsed again", () => {
    const first = new MarkdownStream();
    const blocks = first.parse("Done **here**.");
    first.keep();
    const again = new MarkdownStream();
    expect(again.parse("Done **here**.")).toBe(blocks);
    // and it streams on from there
    expect(again.parse("Done **here**. More.")).toEqual(parseMarkdown("Done **here**. More."));
    expect(again.parse("Other")).toEqual(parseMarkdown("Other"));
  });
});

describe("compactDiff", () => {
  const line = (s: string) => ({ op: s[0], text: s.slice(1) });
  const base = Array.from({ length: 30 }, (_, i) => `l${i}`);

  test("marks changed lines and keeps the rest", () => {
    expect(compactDiff("a\nb\nc\nd\n", "a\nB\nc\nd\ne\n")).toEqual({
      hunks: [[" a", "-b", "+B", " c", " d", "+e"].map(line)], added: 2, removed: 1,
    });
  });

  test("a new file is all additions, an emptied one all removals; no change is one fold", () => {
    expect(compactDiff("", "x\ny\n")).toEqual({ hunks: [["+x", "+y"].map(line)], added: 2, removed: 0 });
    expect(compactDiff("x\ny\n", "")).toEqual({ hunks: [["-x", "-y"].map(line)], added: 0, removed: 2 });
    expect(compactDiff("", "")).toEqual({ hunks: [], added: 0, removed: 0 });
    expect(compactDiff(base.join("\n"), base.join("\n"))).toEqual({ hunks: [{ skipped: 30 }], added: 0, removed: 0 });
  });

  test("near changes share a hunk, far context folds", () => {
    const changed = base.map((l, i) => (i === 0 ? "A" : i === 3 ? "B" : i === 20 ? "C" : l));
    expect(compactDiff(base.join("\n"), changed.join("\n"), 2)).toEqual({
      hunks: [
        ["-l0", "+A", " l1", " l2", "-l3", "+B", " l4", " l5"].map(line),
        { skipped: 12 },
        [" l18", " l19", "-l20", "+C", " l21", " l22"].map(line),
        { skipped: 7 },
      ],
      added: 3, removed: 3,
    });
    const replaced = [...base.slice(0, 10), "inserted", ...base.slice(12)];
    expect(compactDiff(base.join("\n"), replaced.join("\n"), 2)).toEqual({
      hunks: [{ skipped: 8 }, [" l8", " l9", "-l10", "-l11", "+inserted", " l12", " l13"].map(line), { skipped: 16 }],
      added: 1, removed: 2,
    });
  });

  test("sparse edits in a large file stay exact", () => {
    const a = Array.from({ length: 3000 }, (_, i) => `line ${i}`);
    const b = a.map((l, i) => (i === 500 || i === 2500 ? `edited ${i}` : l));
    expect(compactDiff(a.join("\n"), b.join("\n"))).toMatchObject({ added: 2, removed: 2 });
  });
});

describe("agents", () => {
  test("command lines split like a shell's", () => {
    expect(splitCommand("opencode acp")).toEqual(["opencode", "acp"]);
    expect(splitCommand(`npx -y "@scope/my agent" --flag='a b' x\\ y`)).toEqual(["npx", "-y", "@scope/my agent", "--flag=a b", "x y"]);
    expect(splitCommand("  ")).toEqual([]);
    expect(splitCommand('""')).toEqual([""]);
  });

  test("Devin offers only its free models", () => {
    const m = (value: string, name: string) => ({ value, name });
    const devin = [
      m("adaptive", "Adaptive"), m("swe-2-1-medium", "SWE-2.1"), m("swe-2-high", "SWE-2"), m("swe-2-flash-medium", "SWE-2 Flash"),
      m("swe-2-1-lightning", "SWE-2.1 Lightning"), m("swe-1-7-medium", "SWE-1.7"), m("claude-opus-5-5-medium", "Claude Opus 5.5"),
      m("fusion-claude-opus-5-5-medium-sidekick-swe-2-medium", "Fusion"),
    ];
    expect(DEVIN.offers(devin).map((c) => c.value)).toEqual(["swe-2-1-medium", "swe-2-flash-medium"]);
    // After a model switch Devin names each model with its default effort;
    // the effort is its own option, so the names stay plain.
    const renamed = [m("swe-2-1-medium", "SWE-2.1 Medium"), m("swe-2-high", "SWE-2 High"), m("swe-2-flash-medium", "SWE-2 Flash Medium"), m("swe-2-medium-lightning", "SWE-2 Medium Ultrafast")];
    expect(DEVIN.offers(renamed)).toEqual([m("swe-2-1-medium", "SWE-2.1"), m("swe-2-flash-medium", "SWE-2 Flash")]);
    // Its own config: none of the user's other tools' instructions, rules or hooks.
    expect(DEVIN.command).toBe("devin --config {files}/devin.json acp --process-model in-process");
    const config = JSON.parse(DEVIN.files!(null)["devin.json"]) as { read_config_from: Record<string, boolean>; agent?: unknown };
    expect(config.read_config_from).toMatchObject({ claude: false, windsurf: false, agents_standard: false });
    expect(Object.values(config.read_config_from).every((on) => !on)).toBe(true);
    expect(config.agent).toBeUndefined();
    // Its chats start on the model Orchid would switch them to.
    expect(JSON.parse(DEVIN.files!("swe-2-flash-medium")["devin.json"])).toMatchObject({ agent: { model: "swe-2-flash-medium" } });
  });

  test("Claude offers the newest version of each family", () => {
    const m = (value: string, name: string) => ({ value, name });
    const offered = CLAUDE.offers([
      m("default", "Default (recommended)"), m("claude-opus-5-5", "Opus 5.5"), m("opus", "Opus 5.6"), m("claude-opus-5", "Opus 5"),
      m("sonnet", "Sonnet 5.10"), m("claude-sonnet-5-9", "Sonnet 5.9"), m("haiku", "Haiku 5.5"), m("claude-haiku-4-5", "Haiku 4.5"),
    ]);
    expect(offered.map((c) => c.name)).toEqual(["Opus 5.6", "Sonnet 5.10", "Haiku 5.5"]);
    expect(CLAUDE.offers(offered)).toEqual(offered);
  });

  test("agents turned off are remembered, and never all of them", () => {
    const storage = memoryStorage();
    saveSettings(storage, { ...freshSettings(), off: ["claude"] });
    const settings = loadSettings(storage);
    expect(settings.off).toEqual(["claude"]);
    const all = agentsOn({});
    expect(agentsOn(settings)).toEqual(all.filter((a) => a.id !== "claude"));
    expect(agentsOn({ off: all.map((a) => a.id) })).toEqual(all);
  });

  test("opencode offers both free catalogs except Ember 1.1", () => {
    const free = [
      { value: "opencode/big-pickle", name: "OpenCode / Big Pickle" },
      { value: "opencode/flint-v1.1-free", name: "OpenCode / Flint" },
      { value: "openrouter/recursive/flint-v1.1:free", name: "OpenRouter / Flint" },
      { value: "openrouter/openrouter/free", name: "OpenRouter / Free" },
    ];
    const hidden = [
      "opencode/muse-ember-1.1-free", "openrouter/meta/muse-ember-1.1:free",
      "opencode/flint-v1.1", "openrouter/recursive/flint-v1.1", "other/model:free",
    ].map((value) => ({ value, name: "Free" }));
    const offered = OPENCODE.offers([...free, ...hidden]);
    expect(offered).toEqual(free);
    expect(OPENCODE.offers(offered)).toEqual(offered);
  });

  test("opencode trims tools and sets up no model of its own", () => {
    const config = JSON.parse(OPENCODE.env!.OPENCODE_CONFIG_CONTENT) as { permission: Record<string, string> };
    expect(config.permission).toMatchObject({ edit: "allow", skill: "deny", question: "deny", task: "deny", execute: "deny" });
    expect(Object.keys(config)).toEqual(["permission"]);
  });

  test("the model chosen last wins, then the default, then the agent's own, then the first offered", () => {
    const [ultra, minimax] = DEFAULT_MODELS;
    expect(ultra).toBe("swe-2-1-medium");
    expect(pickModel(["a", ultra, "b"], "b", "a")).toBe("b");
    expect(pickModel(["a", ultra, "b"], undefined, "a")).toBe(ultra);
    expect(pickModel(["a", minimax], "gone", "a")).toBe(minimax);
    expect(pickModel(["a", "b"], undefined, "b")).toBeNull();
    expect(pickModel(["a", "b"], undefined, "x")).toBe("a");
    expect(pickModel([], undefined, "x")).toBeNull();
  });

  test("settings round-trip; damaged ones fall back to defaults", () => {
    const storage = memoryStorage();
    expect(loadSettings(storage)).toEqual(freshSettings());
    const catalog = { claude: [{ value: "opus", name: "Opus" }] };
    const unavailable = [modelKey("cline", "x:free")];
    saveSettings(storage, { ...freshSettings(), agent: "devin", models: { devin: "m" }, catalog, unavailable });
    expect(loadSettings(storage)).toEqual({ agent: "devin", models: { devin: "m" }, catalog, catalogVersion: CATALOG_VERSION, unavailable });
    storage.setItem("orchid:copilot", JSON.stringify({ agent: "gone" }));
    expect(loadSettings(storage).agent).toBe("devin");
    storage.setItem("orchid:copilot", "{broken");
    expect(loadSettings(storage)).toEqual(freshSettings());
  });

  test("a catalog saved by an older version is dropped and re-surveyed, the rest kept", () => {
    const storage = memoryStorage();
    storage.setItem(
      "orchid:copilot",
      JSON.stringify({
        agent: "devin",
        catalogVersion: 2,
        models: { opencode: "opencode/old-free" },
        catalog: { opencode: [{ value: "opencode/old-free", name: "OpenCode / Old" }] },
        surveyedAt: { opencode: 1796912471984 },
        unavailable: ["opencode/gone"],
      }),
    );
    expect(loadSettings(storage)).toEqual({
      agent: "devin",
      models: { opencode: "opencode/old-free" },
      catalog: {},
      catalogVersion: CATALOG_VERSION,
      unavailable: ["opencode/gone"],
    });
    // A catalog saved at the current version is kept as-is.
    const current = {
      ...loadSettings(storage),
      catalog: { opencode: [{ value: "opencode/big-pickle", name: "OpenCode / Big Pickle" }] },
      surveyedAt: { opencode: 1796912471984 },
    };
    saveSettings(storage, current);
    expect(loadSettings(storage)).toEqual(current);
  });

  test("a picked model names its agent", () => {
    for (const [agent, value] of [["claude", "opus"], ["opencode", "openrouter/x:free"], ["cline", ""]]) {
      expect(parseModelKey(modelKey(agent, value))).toEqual({ agent, value });
    }
  });

});

describe("AgentFiles", () => {
  async function setup() {
    const backend = new MockBackend({ "a.md": "one\ntwo\nthree\n", "Notes/b.md": "bee" });
    await backend.openVault("/v");
    const docs = new Documents(backend, { autosaveMs: 5 });
    const edited: string[] = [];
    const trashed: string[] = [];
    const renamed: [string, string][] = [];
    const vault = { files: ["Books/prob.pdf", "Notes/a.md"], version: 0, about: null as string | null, renameFails: false };
    const files = new AgentFiles({
      backend,
      root: () => "/v",
      docs: () => docs,
      edited: (p) => edited.push(p),
      pdfText: async (p) => `[Page 1]\ntext of ${p}\n\n[Page 2]\nmore`,
      trash: async (p) => {
        trashed.push(p);
        await backend.deletePath(p);
      },
      rename: async (from, to) => {
        if (vault.renameFails) throw new Error("can't be named that");
        renamed.push([from, to]);
        await docs.flush();
        await backend.renamePath(from, to, true);
        docs.apply({ type: "renamed", from, to });
      },
      about: () => vault.about,
      files: () => vault.files,
      filesVersion: () => vault.version,
    });
    return { backend, docs, files, edited, trashed, renamed, vault };
  }

  test("paths must be in the vault", async () => {
    const { files } = await setup();
    expect(files.vaultPath("/v/Notes/b.md")).toBe("Notes/b.md");
    expect(files.vaultPath("Notes/./x/../b.md")).toBe("Notes/b.md");
    for (const bad of ["/etc/passwd", "/vault2/a.md", "../a.md", "/v/../x", "/v", "/v/"]) expect(() => files.vaultPath(bad), bad).toThrow(RpcFailure);
  });

  test("reads come from the editor's text when the note is open, with line and limit", async () => {
    const { files, docs } = await setup();
    expect(await files.read({ sessionId: "s", path: "/v/a.md", line: 2, limit: 1 })).toEqual({ content: "two" });
    const doc = docs.get("a.md");
    await doc.load();
    docs.attach("a.md", { getText: () => "unsaved\ntext", replace: () => {} });
    expect(await files.read({ sessionId: "s", path: "/v/a.md" })).toEqual({ content: "unsaved\ntext" });
    await expect(files.read({ sessionId: "s", path: "/v/none.md" })).rejects.toMatchObject({ code: -32002 });
  });

  test("native ranges only read closed vault notes", async () => {
    const { backend, files, docs } = await setup();
    const readNoteLines = vi.fn(async () => "disk");
    Object.assign(backend, { readNoteLines });
    const req = { sessionId: "s", path: "/v/a.md", line: 2, limit: 1 };
    expect(await files.read(req)).toEqual({ content: "disk" });
    expect(readNoteLines).toHaveBeenCalledWith("a.md", 2, 1);
    await docs.get("a.md").load();
    docs.attach("a.md", { getText: () => "one\nunsaved", replace: () => {} });
    expect(await files.read(req)).toEqual({ content: "unsaved" });
    await files.read({ ...req, path: "/v/Books/prob.pdf" });
    expect(readNoteLines).toHaveBeenCalledTimes(1);
  });

  test("a PDF reads as its text", async () => {
    const { files } = await setup();
    expect(await files.read({ sessionId: "s", path: "/v/Books/prob.pdf" })).toEqual({ content: "[Page 1]\ntext of Books/prob.pdf\n\n[Page 2]\nmore" });
    expect(await files.read({ sessionId: "s", path: "/v/Books/prob.pdf", line: 4, limit: 2 })).toEqual({ content: "[Page 2]\nmore" });
  });

  test("a long PDF's saved text file reads too, and its text is extracted once", async () => {
    const { files } = await setup();
    files.pdfTextFile("/cache/pdf-text/prob.txt", "Books/prob.pdf", "[Page 1]\nkept\n\n[Page 2]\nwhole");
    expect(await files.read({ sessionId: "s", path: "/cache/pdf-text/prob.txt", line: 4, limit: 2 })).toEqual({ content: "[Page 2]\nwhole" });
    expect(await files.read({ sessionId: "s", path: "/v/Books/prob.pdf", limit: 2 })).toEqual({ content: "[Page 1]\nkept" });
    files.forgetPdfs();
    await expect(files.read({ sessionId: "s", path: "/cache/pdf-text/prob.txt" })).rejects.toThrow(RpcFailure);
    expect(await files.read({ sessionId: "s", path: "/v/Books/prob.pdf", limit: 2 })).toEqual({ content: "[Page 1]\ntext of Books/prob.pdf" });
  });

  test("a long PDF's text file saved in an earlier session reads as that PDF's text, for this vault only", async () => {
    const { files } = await setup();
    // As the shell names it: this vault's key, then the PDF path's.
    const saved = "/cache/pdf-text/07d65007b49cb218/8ec0bf23-prob.txt";
    expect(await files.read({ sessionId: "s", path: saved, limit: 2 })).toEqual({ content: "[Page 1]\ntext of Books/prob.pdf" });
    await expect(files.read({ sessionId: "s", path: "/cache/pdf-text/0000000000000000/8ec0bf23-prob.txt" })).rejects.toThrow(RpcFailure);
  });

  test("which PDF a saved text file stands for is looked up again only once the vault's files change", async () => {
    const { files, vault } = await setup();
    const saved = "/cache/pdf-text/07d65007b49cb218/8ec0bf23-prob.txt";
    expect(files.pdfOf(saved)).toBe("Books/prob.pdf");
    vault.files = ["Notes/a.md"];
    expect(files.pdfOf(saved)).toBe("Books/prob.pdf");
    vault.version++;
    expect(files.pdfOf(saved)).toBeNull();
    vault.files = ["Books/prob.pdf"];
    vault.version++;
    expect(files.pdfOf(saved)).toBe("Books/prob.pdf");
  });

  test("a write to an open note goes through its editor (highlighted), then to disk", async () => {
    const { files, docs, backend, edited } = await setup();
    await docs.get("a.md").load();
    let text = "one\ntwo\nthree\n";
    const replaced: { text: string; flash?: boolean }[] = [];
    docs.attach("a.md", { getText: () => text, replace: (t, o) => (replaced.push({ text: t, flash: o?.flash }), (text = t)) });
    await files.write({ sessionId: "s", path: "/v/a.md", content: "new text\n" });
    expect(replaced).toEqual([{ text: "new text\n", flash: true }]);
    expect((await backend.readNote("a.md")).text).toBe("new text\n");
    expect(edited).toEqual(["a.md"]);
  });

  test("a write to a closed or new file goes to the vault", async () => {
    const { files, backend } = await setup();
    await files.write({ sessionId: "s", path: "/v/Notes/b.md", content: "changed" });
    await files.write({ sessionId: "s", path: "/v/New/c.md", content: "created" });
    expect((await backend.readNote("Notes/b.md")).text).toBe("changed");
    expect((await backend.readNote("New/c.md")).text).toBe("created");
  });

  test("a new note beside an open, empty Untitled one names and fills that one", async () => {
    const { files, docs, backend, edited, renamed, vault } = await setup();
    await backend.createNote("Food/Untitled.md", "");
    await backend.createNote("Food/Untitled 1.md", "kept\n");
    for (const p of ["Food/Untitled.md", "Food/Untitled 1.md"]) await docs.get(p).load();
    vault.about = "Food/Untitled.md";
    await files.write({ sessionId: "s", path: "/v/Food/Pork Belly.md", content: "---\nservings: 2\n---\n" });
    expect(renamed).toEqual([["Food/Untitled.md", "Food/Pork Belly.md"]]);
    expect((await backend.readNote("Food/Pork Belly.md")).text).toBe("---\nservings: 2\n---\n");
    expect(edited).toEqual(["Food/Pork Belly.md"]);
    // Only an empty one, only in its folder, only for a note that's new.
    vault.about = "Food/Untitled 1.md";
    await files.write({ sessionId: "s", path: "/v/Food/Other.md", content: "x" });
    await files.write({ sessionId: "s", path: "/v/Elsewhere.md", content: "y" });
    expect(renamed).toHaveLength(1);
    expect((await backend.readNote("Food/Untitled 1.md")).text).toBe("kept\n");
  });

  test("an Untitled note the message didn't go with isn't taken", async () => {
    const { files, docs, backend, renamed, vault } = await setup();
    await backend.createNote("Food/Untitled.md", "");
    await docs.get("Food/Untitled.md").load();
    vault.about = "Notes/a.md";
    await files.write({ sessionId: "s", path: "/v/Food/Pork Belly.md", content: "x" });
    expect(renamed).toEqual([]);
    expect((await backend.readNote("Food/Pork Belly.md")).text).toBe("x");
    expect((await backend.readNote("Food/Untitled.md")).text).toBe("");
  });

  test("a rename that can't be done still writes the note, as its own", async () => {
    const { files, docs, backend, vault } = await setup();
    await backend.createNote("Food/Untitled.md", "");
    await docs.get("Food/Untitled.md").load();
    vault.about = "Food/Untitled.md";
    vault.renameFails = true;
    await files.write({ sessionId: "s", path: "/v/Food/Pad Thai #2.md", content: "x" });
    expect((await backend.readNote("Food/Pad Thai #2.md")).text).toBe("x");
    expect((await backend.readNote("Food/Untitled.md")).text).toBe("");
  });

  test("two notes written at once don't both take the one Untitled note", async () => {
    const { files, docs, backend, renamed, vault } = await setup();
    await backend.createNote("Food/Untitled.md", "");
    await docs.get("Food/Untitled.md").load();
    vault.about = "Food/Untitled.md";
    await Promise.all([
      files.write({ sessionId: "s", path: "/v/Food/A.md", content: "a" }),
      files.write({ sessionId: "s", path: "/v/Food/B.md", content: "b" }),
    ]);
    expect(renamed).toEqual([["Food/Untitled.md", "Food/A.md"]]);
    expect((await backend.readNote("Food/A.md")).text).toBe("a");
    expect((await backend.readNote("Food/B.md")).text).toBe("b");
  });

  test("undoing a note that filled the Untitled one gives the Untitled note back", async () => {
    const { files, docs, backend, trashed, vault } = await setup();
    await backend.createNote("Food/Untitled.md", "");
    await docs.get("Food/Untitled.md").load();
    vault.about = "Food/Untitled.md";
    await files.write({ sessionId: "s", path: "/v/Food/Pork Belly.md", content: "pork" });
    expect(await files.undo({ path: "/v/Food/Pork Belly.md", before: null, after: "pork" })).toBe(true);
    expect(trashed).toEqual([]);
    expect((await backend.readNote("Food/Untitled.md")).text).toBe("");
    await expect(backend.readNote("Food/Pork Belly.md")).rejects.toBeTruthy();
  });

  test("undo puts a file back only if it is as the change left it; a created file goes to the Trash", async () => {
    const { files, backend, trashed } = await setup();
    expect(await files.undo({ path: "/v/a.md", before: "old\n", after: "one\ntwo\nthree\n" })).toBe(true);
    expect((await backend.readNote("a.md")).text).toBe("old\n");
    expect(await files.undo({ path: "/v/Notes/b.md", before: "older", after: "not what it is now" })).toBe(false);
    expect((await backend.readNote("Notes/b.md")).text).toBe("bee");
    expect(await files.undo({ path: "/v/Notes/b.md", before: null, after: "bee" })).toBe(true);
    expect(trashed).toEqual(["Notes/b.md"]);
    // Deleted by the change: written again.
    expect(await files.undo({ path: "/v/gone.md", before: "back", after: "" })).toBe(true);
    expect((await backend.readNote("gone.md")).text).toBe("back");
  });

  test("undo on an open note goes through its editor", async () => {
    const { files, docs } = await setup();
    await docs.get("a.md").load();
    let text = "one\ntwo\nthree\n";
    docs.attach("a.md", { getText: () => text, replace: (t) => (text = t) });
    expect(await files.undo({ path: "/v/a.md", before: "before\n", after: "one\ntwo\nthree\n" })).toBe(true);
    expect(text).toBe("before\n");
  });
});

describe("choices", () => {
  test("Default comes first; the rest keep the agent's order", () => {
    const option = (names: string[]) => ({ id: "effort", name: "Effort", type: "select" as const, currentValue: "default", options: names.map((name) => ({ value: name.toLowerCase(), name })) });
    expect(choices(option(["Minimal", "Low", "Medium", "High", "Xhigh", "Default"])).map((c) => c.name)).toEqual(["Default", "Minimal", "Low", "Medium", "High", "Xhigh"]);
    expect(choices(option(["Low", "High"])).map((c) => c.name)).toEqual(["Low", "High"]);
  });
});

describe("code colours", () => {
  const highlightCode = async (code: string, lang: string) => ((await loadLanguage(lang)) ? (highlightNow(code, lang) ?? null) : null);

  test("colours code as the editor does, line by line; unknown languages stay plain", async () => {
    const lines = await highlightCode("import os\n\nx = 42  # note", "python");
    expect(lines).toHaveLength(3);
    expect(lines![0].map((s) => s.text).join("")).toBe("import os");
    expect(lines![0][0]).toMatchObject({ text: "import", cls: expect.stringMatching(/\S/) });
    expect(lines![1]).toEqual([]);
    expect(lines![2].find((s) => s.text === "42")?.cls).toMatch(/\S/);
    expect(await highlightCode("x", "no-such-language")).toBeNull();
    expect(await highlightCode("x", "")).toBeNull();
    // Not LaTeX, whose alias `tex` is in the word.
    for (const plain of ["text", "txt", "plaintext"]) expect(await highlightCode("$ cargo run 3", plain), plain).toBeNull();
  });

  test("Python's built-in names are marked, as in a note", async () => {
    const lines = await highlightCode("print(len(x))\nprintx = 1", "py");
    expect(lines![0].find((s) => s.text === "print")?.cls).toContain("cm-builtin");
    expect(lines![0].find((s) => s.text === "len")?.cls).toContain("cm-builtin");
    expect(lines![1].find((s) => s.text.includes("printx"))?.cls ?? "").not.toContain("cm-builtin");
  });

  test("matches editor rules for manim, Quarto chunks, cell magics, and scoped/extended tokens", async () => {
    const { codeHighlightsFor } = await import("../editor/theme");
    const colourOf = (langName: string, cls: string) => {
      const rules = new Map<string, string>();
      for (const style of codeHighlightsFor(langName)) {
        for (const rule of style.module?.getRules().split("\n") ?? []) {
          const m = /^\.(\S+) \{[^}]*color: ([^;]+)/.exec(rule);
          if (m) rules.set(m[1], m[2]);
        }
      }
      // Last matching class in cascade order wins when styles are mounted in order.
      let found = "";
      for (const c of cls.split(/\s+/)) if (rules.has(c)) found = rules.get(c)!;
      return found;
    };
    const spanFor = async (code: string, lang: string, text: string) =>
      (await highlightCode(code, lang))!.flat().find((s) => s.text === text);

    expect((await spanFor("print(1)", "manim", "print"))?.cls).toContain("cm-builtin");
    expect((await spanFor("print(1)", "{python, echo=FALSE}", "print"))?.cls).toContain("cm-builtin");
    expect((await spanFor("return(1)", "{r}", "return"))?.cls).toMatch(/\S/);
    expect((await spanFor("%%error\nfn main() {}", "rust", "%%error"))?.cls).toContain("cm-magic");
    const pack = (await highlightCode("%%package p\n-- lib.rs --\nfn main() {}\n-- a.txt --\nfn", "rust"))!;
    expect(pack[1]).toEqual([{ text: "-- lib.rs --", cls: "cm-magic" }]);
    expect(pack[2][0].cls).toMatch(/\S/);
    expect(pack[4]).toEqual([{ text: "fn", cls: "" }]);
    const foreign = (await highlightCode("%%writefile foo.rs\nfn main() {}", "python"))!.flat();
    expect(foreign.find((s) => s.text === "%%writefile")?.cls).toContain("cm-magic");
    expect(foreign.find((s) => s.text.includes("fn"))?.cls ?? "").toBe("");

    expect(colourOf("CSS", (await spanFor(".box { color: #ff0000; font-size: 14px; }", "css", "box"))!.cls)).toBe("var(--code-type, var(--code-property))");
    expect(colourOf("CSS", (await spanFor(".box { color: #ff0000; font-size: 14px; }", "css", "#ff0000"))!.cls)).toBe("var(--code-number)");
    expect(colourOf("CSS", (await spanFor(".box { color: #ff0000; font-size: 14px; }", "css", "14px"))!.cls)).toBe("var(--code-number)");

    const diff = (await highlightCode("--- a\n+++ b\n-old\n+new", "diff"))!.flat();
    expect(colourOf("diff", diff.find((s) => s.text === "-old")!.cls)).toBe("var(--danger)");
    expect(colourOf("diff", diff.find((s) => s.text === "+new")!.cls)).toBe("var(--success)");

    expect(colourOf("Shell", (await spanFor("echo hi", "sh", "echo"))!.cls)).toBe("var(--code-function)");
    expect(colourOf("Zig", (await spanFor('const s = @import("std");', "zig", "@import"))!.cls)).toBe("var(--code-function)");
    expect(colourOf("Stan", (await spanFor("model { y ~ normal(0, 1); }", "stan", "normal"))!.cls)).toBe("var(--code-function)");

    expect(colourOf("Lean", (await spanFor("theorem add_zero (n : Nat) := n", "lean", "add_zero"))!.cls)).toBe("var(--code-function)");
    expect(colourOf("Typst", (await spanFor("= Title\n#let total = 3", "typst", "= Title"))!.cls)).toBe("var(--h1)");
    expect(colourOf("Typst", (await spanFor("= Title\n#let total = 3", "typst", "total"))!.cls)).toBe("var(--code-function)");
    expect(colourOf("Ruby", (await spanFor("def greet(name)\nend", "ruby", "greet"))!.cls)).toBe("var(--code-function)");
    expect(colourOf("Julia", (await spanFor("function f(x)\nend", "julia", "f"))!.cls)).toBe("var(--code-function)");
    expect(colourOf("C#", (await spanFor("class Foo {}", "csharp", "Foo"))!.cls)).toBe("var(--code-type, var(--code-property))");
    expect(colourOf("CMake", (await spanFor("project(foo)", "cmake", "project"))!.cls)).toBe("var(--code-keyword)");
    expect(colourOf("Markdown", (await spanFor("# H1\n**bold** `code`", "markdown", " H1"))!.cls)).toBe("var(--h1)");
    expect(colourOf("Markdown", (await spanFor("# H1\n**bold** `code`", "markdown", "bold"))!.cls)).toBe("var(--md-bold)");
    expect(colourOf("Markdown", (await spanFor("# H1\n**bold** `code`", "markdown", "code"))!.cls)).toBe("var(--code-string)");
  });
});

describe("searchChats", () => {
  test("every word must be in the title or a note's path, as typed", () => {
    const chat = (id: string, title: string, notes: string[] = []): ChatMeta => ({ id, title, notes, agent: "", sessionId: null, created: 0, updated: 0 });
    const chats = [chat("a", "Summarise this", ["Books/Jellyfin setup.md"]), chat("b", "Flashcards on probability")];
    expect(searchChats(chats, "").map((c) => c.id)).toEqual(["a", "b"]);
    expect(searchChats(chats, "summ jelly").map((c) => c.id)).toEqual(["a"]);
    expect(searchChats(chats, "PROB").map((c) => c.id)).toEqual(["b"]);
    expect(searchChats(chats, "jellyin").map((c) => c.id)).toEqual([]);
  });

  test("finds a chat by words in its messages", () => {
    const chat = (id: string, title: string): ChatMeta => ({ id, title, notes: [], agent: "", sessionId: null, created: 1, updated: 1 });
    const chats = [chat("a", "first"), chat("b", "second")];
    expect(searchChats(chats, "residue", new Map([["b", "the residue theorem"]])).map((c) => c.id)).toEqual(["b"]);
  });

  test("a turn starts at its user message and offers Retry on its last reply", () => {
    const items: Item[] = [
      { kind: "agent", id: 1, text: "before any message" },
      { kind: "user", id: 2, text: "one", context: [] },
      { kind: "agent", id: 3, text: "first part" },
      { kind: "thought", id: 4, text: "hm" },
      { kind: "agent", id: 5, text: "second part" },
      { kind: "user", id: 6, text: "two", context: [] },
      { kind: "notice", id: 7, text: "Stopped.", tone: "info" },
    ];
    expect(turnStart(items, 4)).toBe(1);
    expect(turnStart(items, 1)).toBe(1);
    expect(turnStart(items, 0)).toBe(-1);
    expect([...lastReplies(items)].sort()).toEqual([5]);
  });
});

describe("folding finished steps", () => {
  const tool = (id: number, toolKind: ToolItem["toolKind"], status: ToolItem["status"] = "completed"): ToolItem => ({
    kind: "tool", id, toolCallId: `t${id}`, title: "t", toolKind, status, locations: [], content: [], diffs: [], command: null,
  });
  const user = { kind: "user", id: 100, text: "q", context: [] } as Item;
  const reply = { kind: "agent", id: 200, text: "a" } as Item;
  const shape = (rows: ReturnType<typeof foldSteps>) => rows.map((r) => (r.kind === "steps" ? `steps:${r.items.length}` : r.kind));

  const thought = (id: number) => ({ kind: "thought", id, text: "t" }) as Item;

  test("a run of thoughts, reads, commands and edits shows as one line", () => {
    const items = [user, thought(9), tool(1, "read"), tool(2, "execute"), tool(3, "edit"), reply];
    expect(shape(foldSteps(items))).toEqual(["user", "steps:4", "agent"]);
  });

  test("a thought and a command together are one line; a single step stays its own", () => {
    expect(shape(foldSteps([user, thought(9), tool(1, "execute"), reply]))).toEqual(["user", "steps:2", "agent"]);
    expect(shape(foldSteps([user, tool(1, "execute"), reply]))).toEqual(["user", "tool", "agent"]);
    expect(shape(foldSteps([user, thought(9), reply]))).toEqual(["user", "thought", "agent"]);
  });

  test("a reply in between splits the runs; the run still going folds too", () => {
    expect(shape(foldSteps([thought(9), tool(1, "read"), reply, tool(2, "read"), tool(3, "execute", "in_progress")]))).toEqual(["steps:2", "agent", "steps:2"]);
  });

  test("a run says what it did", () => {
    expect(stepsLabel([thought(9), tool(1, "execute")] as never)).toBe("Thought, ran 1 command");
    expect(stepsLabel([tool(1, "read"), tool(2, "read"), tool(3, "search"), tool(4, "execute"), tool(5, "fetch"), tool(6, "edit"), tool(7, "other")] as never))
      .toBe("Read 2 files, searched 1, ran 1 command, fetched 1, edited 1 file, 1 more");
    const at = (id: number, kind: string, path: string) => ({ ...tool(id, kind as never), locations: [path] });
    expect(stepsLabel([at(1, "read", "/v/A.md"), at(2, "read", "/v/A.md"), at(3, "edit", "/v/A.md"), at(4, "edit", "/v/A.md"), at(5, "read", "/v/B.md")] as never))
      .toBe("Read 2 files, edited 1 file");
    expect(stepsLabel([tool(1, "other"), tool(2, "other")] as never)).toBe("2 steps");
  });
});

describe("links in replies", () => {
  test("a PDF link's page", () => {
    expect(fileLink("books/Crash%20Course%20%2811%29.pdf#page=12")).toEqual({ file: "books/Crash Course (11).pdf", page: 12 });
  });
  test("a file's line, as 0-based for the editor", () => {
    expect(fileLink("notes/a.md:12")).toEqual({ file: "notes/a.md", line: 11 });
    expect(fileLink("notes/a.md:12:4")).toEqual({ file: "notes/a.md", line: 11 });
    expect(fileLink("file:///x/a.md#L5")).toEqual({ file: "/x/a.md", line: 4 });
  });
  test("a plain link, and a fragment that isn't a place", () => {
    expect(fileLink("a.md")).toEqual({ file: "a.md" });
    expect(fileLink("a.md#Heading")).toEqual({ file: "a.md" });
  });
});

describe("Orchid's own tools in the chat", () => {
  test.each([
    ["mcp__orchid__run_block", { title: "Run code block", kind: "execute" }],
    ["orchid_run_block", { title: "Run code block", kind: "execute" }],
    ["orchid.run_block", { title: "Run code block", kind: "execute" }],
  ])("%s reads as what it does", (title, shown) => {
    const items: Item[] = [];
    applyUpdate(items, { sessionUpdate: "tool_call", toolCallId: "1", title, kind: "other", status: "completed" });
    expect(toolShown(items[0] as ToolItem)).toEqual(shown);
  });

  test("an edit that only mentions one stays an edit", () => {
    const items: Item[] = [];
    applyUpdate(items, { sessionUpdate: "tool_call", toolCallId: "1", title: "Edit orchid_run_block.md", kind: "edit", status: "completed" });
    expect(items[0]).toMatchObject({ toolKind: "edit" });
    expect(toolShown(items[0] as ToolItem)).toEqual({ title: "Edit orchid_run_block.md", kind: "edit" });
  });

  test("Claude Code's ToolSearch isn't shown", () => {
    const items: Item[] = [{ kind: "user", id: 1, text: "hi", context: [] }];
    applyUpdate(items, { sessionUpdate: "tool_call", toolCallId: "t", title: "ToolSearch", kind: "other", status: "completed" });
    applyUpdate(items, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } });
    expect(foldSteps(items).map((i) => i.kind)).toEqual(["user", "agent"]);
  });

  test("Codex's connection warning at the start of a reply becomes a notice", () => {
    const items: Item[] = [];
    for (const text of ["Warning: Falling back from WebSockets to HTTPS transport. stream disc", "onnected before completion\n\n", "The fix is"]) {
      applyUpdate(items, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
    }
    expect(items).toMatchObject([
      { kind: "notice", tone: "info", text: "Falling back from WebSockets to HTTPS transport. stream disconnected before completion" },
      { kind: "agent", text: "The fix is" },
    ]);
  });

  test("a reply about a compiler warning is left as it is", () => {
    const items: Item[] = [];
    applyUpdate(items, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Warning: unused variable `x`\n\nRemove it." } });
    expect(items).toMatchObject([{ kind: "agent", text: "Warning: unused variable `x`\n\nRemove it." }]);
  });
});

describe("unifiedDiff", () => {
  test("hunks with line numbers and context", () => {
    const a = Array.from({ length: 20 }, (_, i) => `l${i + 1}`).join("\n");
    const b = a.replace("l10", "ten").replace("l20", "l20\nl21");
    expect(unifiedDiff(a, b, 1)).toBe("@@ -9,3 +9,3 @@\n l9\n-l10\n+ten\n l11\n@@ -20,1 +20,2 @@\n l20\n+l21");
  });
  test("nothing when the same; a new file's lines", () => {
    expect(unifiedDiff("a\nb", "a\nb")).toBe("");
    expect(unifiedDiff("", "x")).toBe("@@ -0,0 +1,1 @@\n+x");
  });
});

describe("chat titles", () => {
  test("the first message's first line, with no file name", () => {
    expect(chatTitle("fix")).toBe("fix");
    expect(chatTitle("  explain chapter 2\nand more")).toBe("explain chapter 2");
  });
});
