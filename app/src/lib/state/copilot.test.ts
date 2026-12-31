import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import type { ToolItem } from "../agent/transcript";
import { AGENTS, type AgentPreset, loadSettings, modelKey } from "../agent/agents";
import { answerConfirm, memoryStorage, openApp, showBeside } from "../test-utils";
import { trackPdf } from "./pdfPanes";
import type { PdfHandle } from "../pdf/host";
import { MockBackend } from "../ipc/mock";
import { MockAgent, nextTurn } from "../ipc/mockAgent";
import { Orchid } from "../app.svelte";

async function until(check: () => boolean, what = "condition") {
  const giveUp = Date.now() + 5000;
  while (Date.now() < giveUp) {
    if (check()) return;
    await nextTurn();
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function started(files: Record<string, string> = { "Start here.md": "# Start\n", "Other.md": "other" }) {
  const env = await openApp(files);
  const { app } = env;
  await app.copilot.start();
  return env;
}

const agentOf = (backend: Awaited<ReturnType<typeof openApp>>["backend"]) => [...backend.agents.values()].at(-1)!;

/** Whether the agent is ready again with a reply shown. */
const replied = (app: Orchid) =>
  app.copilot?.status === "ready" && app.copilot.items.some((i) => i.kind === "agent");

/** A second agent, for switching between agents (Devin is the only real one). */
const OTHER: AgentPreset = { id: "other", name: "Other", command: "other-acp", install: "", login: "", prefix: "other/", offers: (models) => models };

// Restarted and reopened agents too.
const usualChunkMs = MockAgent.chunkMs;
beforeAll(() => void (MockAgent.chunkMs = 0));
afterAll(() => void (MockAgent.chunkMs = usualChunkMs));

describe("Copilot", () => {
  beforeAll(() => void AGENTS.push(OTHER));
  afterAll(() => void AGENTS.splice(AGENTS.indexOf(OTHER), 1));

  test("starts Devin in the vault and offers its free models and modes", async () => {
    const { app, backend } = await started();
    expect(backend.agentCommands).toEqual([["devin", "--config", "{files}/devin.json", "acp", "--process-model", "in-process"]]);
    expect(app.copilot.status).toBe("ready");
    expect(app.copilot.agentName).toBe("Mock agent");
    // Only Devin's free models; SWE-2.1 is chosen.
    expect(app.copilot.modelOption?.currentValue).toBe("swe-2-1-medium");
    expect(app.copilot.modelChoices().map((c) => c.name)).toEqual(["devin/SWE-2 Flash", "devin/SWE-2.1"]);
    expect(app.copilot.otherOptions.map((o) => o.name)).toEqual(["Effort"]);
    // Without the agent's "Default" effort.
    expect(app.copilot.otherOptions[0].options.map((c) => ("value" in c ? c.value : ""))).toEqual(["low", "medium", "high"]);
    const init = agentOf(backend).received.find((m) => m.method === "initialize")!;
    expect(init.params).toMatchObject({ clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } } });
    const session = agentOf(backend).received.find((m) => m.method === "session/new")!;
    expect(session.params).toMatchObject({ cwd: "/mock/V" });
  });

  test("Devin starts on the model chosen last time, so its chats need no switch", async () => {
    const { app, backend } = await started();
    const flash = app.copilot.modelChoices().find((c) => c.name === "devin/SWE-2 Flash")!;
    await app.copilot.chooseModel(flash.value);
    await app.copilot.restart();
    await until(() => app.copilot.status === "ready", "restart");
    expect(app.copilot.modelOption?.currentValue).toBe("swe-2-flash-medium");
    expect(agentOf(backend).received.filter((m) => m.method === "session/set_config_option" && m.params?.configId === "model")).toEqual([]);
  });

  test("a message streams back a reply, with the active note attached", async () => {
    const { app, backend } = await started();
    app.open("Start here.md");
    app.copilot.draft = "hello there";
    const sent = app.copilot.send();
    expect(app.copilot.draft).toBe("");
    expect(app.copilot.status).toBe("busy");
    await sent;
    expect(app.copilot.status).toBe("ready");
    const kinds = app.copilot.items.map((i) => i.kind);
    expect(kinds).toEqual(["user", "thought", "agent"]);
    expect(app.copilot.items[0]).toMatchObject({ text: "hello there", context: ["Start here.md"] });
    expect(app.copilot.items[2]).toMatchObject({ text: expect.stringContaining("You said: hello there") });
    const prompt = agentOf(backend).received.find((m) => m.method === "session/prompt")!.params!.prompt as { type: string; resource?: { uri: string; text: string } }[];
    // Its text goes too, so the agent needn't read the file to answer.
    expect(prompt.find((b) => b.type === "resource")?.resource).toMatchObject({ uri: "file:///mock/V/Start%20here.md", text: "# Start\n" });
  });

  test("the active note goes with a message once, and again only when it has changed or in a new chat", async () => {
    const { app, backend } = await started();
    app.open("Start here.md");
    type Block = { type: string; text?: string; uri?: string };
    const prompts = () => agentOf(backend).received.filter((m) => m.method === "session/prompt").map((m) => m.params!.prompt as Block[]);
    const linked = (blocks: Block[]) => blocks.some((b) => b.type === "resource");
    await app.copilot.send("one");
    expect(linked(prompts()[0])).toBe(true);
    await app.copilot.send("two");
    expect(linked(prompts()[1])).toBe(false);
    expect(prompts()[1].at(-1)!.text).toContain("“Start here.md”");
    backend.externalWrite("Start here.md", "# Start\nMore.\n");
    await until(() => app.docs.openText("Start here.md") !== "# Start\n", "the change to load");
    await app.copilot.send("three");
    expect(linked(prompts()[2])).toBe(true);
    await app.copilot.newChat();
    await app.copilot.send("four");
    expect(linked(prompts()[3])).toBe(true);
  });

  test("with a PDF open, its text goes with the first message of a chat, then just its page", async () => {
    const { app, backend } = await started({ "Home.md": "", "books/prob.pdf": "%PDF" });
    app.open("books/prob.pdf");
    type Block = { type: string; text?: string; uri?: string; mimeType?: string; resource?: { text?: string; mimeType?: string } };
    const prompts = () => agentOf(backend).received.filter((m) => m.method === "session/prompt").map((m) => m.params!.prompt as Block[]);
    await app.copilot.send("what is chapter 1 about?");
    expect(app.copilot.items[0]).toMatchObject({ context: ["books/prob.pdf"] });
    const [first] = prompts();
    // The text alone: opencode would read a linked PDF whole into the message.
    expect(first.some((b) => b.type === "resource_link")).toBe(false);
    expect(first.find((b) => b.type === "resource")?.resource).toEqual({
      uri: "file:///mock/V/books/prob.pdf",
      mimeType: "text/plain",
      text: "[Page 1]\nThe text of books/prob.pdf.",
    });
    expect(first.at(-2)!.text).toContain("the PDF “books/prob.pdf”");
    await app.copilot.send("and chapter 2?");
    const second = prompts()[1];
    expect(second.some((b) => b.type === "resource")).toBe(false);
    expect(second.at(-1)!.text).toContain("sent earlier in this chat");
    await app.copilot.newChat();
    await app.copilot.send("again");
    expect(prompts().at(-1)!.some((b) => b.type === "resource")).toBe(true);
  });

  test("with a Web Viewer tab open, its address and live text go with the first message of a chat", async () => {
    const { app, backend } = await started({ "Home.md": "" });
    const path = app.openWeb("https://example.com/demo");
    backend.webTexts.set(path, { url: "https://example.com/demo", title: "Demo", text: "A demo page" });
    type Block = { type: string; text?: string; resource?: { text?: string } };
    const prompts = () => agentOf(backend).received.filter((m) => m.method === "session/prompt").map((m) => m.params!.prompt as Block[]);
    await app.copilot.send("what is this page?");
    expect(app.copilot.items[0]).toMatchObject({ context: [path] });
    const [first] = prompts();
    expect(first.some((b) => b.type === "resource_link")).toBe(false);
    expect(first.find((b) => b.type === "resource")?.resource?.text).toBe("A demo page");
    expect(first.at(-2)!.text).toContain("https://example.com/demo");
    await app.copilot.send("and?");
    expect(prompts()[1].some((b) => b.type === "resource")).toBe(false);
    expect(prompts()[1].at(-1)!.text).toContain("sent earlier in this chat");
  });

  test("a long Web Viewer page goes as one searchable text, read once per chat", async () => {
    const { app, backend } = await started({ "Home.md": "" });
    const pages = Array.from({ length: 120 }, (_, i) => `[Page https://example.com/book/ch${i}.html]\n\n${"word ".repeat(120)}`);
    const path = app.openWeb("https://example.com/book/");
    backend.webTexts.set(path, { url: "https://example.com/book/", title: "Book", text: pages.join("\n\n") });
    let reads = 0;
    const read = backend.websiteText.bind(backend);
    backend.websiteText = (p: string) => (reads++, read(p));
    type Block = { type: string; text?: string };
    const prompts = () => agentOf(backend).received.filter((m) => m.method === "session/prompt").map((m) => m.params!.prompt as Block[]);
    await app.copilot.send("what does chapter 4 say?");
    expect(prompts()[0].at(-2)!.text).toMatch(/whole text is in “.+”: search it/);
    await app.copilot.send("and chapter 5?");
    expect(prompts()[1].at(-1)!.text).toMatch(/whole text is in “.+”: search it/);
    expect(reads).toBe(1);
  });

  test("a long PDF's whole text is saved to a file the agent reads, named with every message", async () => {
    const pages = Array.from({ length: 400 }, (_, i) => `[Page ${i + 1}]\n${"word ".repeat(60)}`);
    const book = pages.join("\n\n");
    const env = await openApp({ "book.pdf": "%PDF" }, { pdfText: async () => book });
    const { app, backend } = env;
    await app.copilot.start();
    app.open("book.pdf");
    type Block = { type: string; text?: string; uri?: string; mimeType?: string };
    const prompts = () => agentOf(backend).received.filter((m) => m.method === "session/prompt").map((m) => m.params!.prompt as Block[]);
    await app.copilot.send("summarise every chapter");
    const [first] = prompts();
    // Nothing is cut: the file holds all of it, and none goes in the message.
    expect(backend.pdfTexts.get("/mock/cache/pdf-text/book.txt")).toBe(book);
    expect(first.some((b) => b.type === "resource" || b.text?.includes("word word"))).toBe(false);
    // Not linked either: opencode would read a linked file whole into the message.
    expect(first.some((b) => b.type === "resource_link")).toBe(false);
    expect(first.at(-2)!.text).toContain("400 pages with text");
    expect(first.at(-2)!.text).toContain("“/mock/cache/pdf-text/book.txt”");
    await app.copilot.send("and the last one?");
    expect(prompts()[1].at(-1)!.text).toContain("“/mock/cache/pdf-text/book.txt”");
  });

  type Sent = { type: string; text?: string; resource?: { uri: string; text: string } };
  const sentBy = (backend: Awaited<ReturnType<typeof openApp>>["backend"]) => agentOf(backend).received.filter((m) => m.method === "session/prompt").map((m) => m.params!.prompt as Sent[]);
  const said = (blocks: Sent[]) => blocks.map((b) => b.text ?? "").join("\n");

  test("a closed book stays native across warm-up, prompts and agent line reads", async () => {
    const backend = new MockBackend({ "book.pdf": "%PDF" });
    backend.pdfText.set("book.pdf", ["First\nSecond", "", "chapter ".repeat(9000)]);
    const app = new Orchid(backend, { storage: memoryStorage() });
    await app.openVault("/mock/V");
    await app.loadCopilot();
    const copilot = app.copilot!;
    await copilot.start();
    app.open("book.pdf");
    const prepare = vi.spyOn(backend, "pdfContext");
    const read = vi.spyOn(backend, "pdfContextRead");
    copilot.warm();
    copilot.warm();
    await copilot.send("summarise");
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(said(sentBy(backend)[0])).toContain("2 pages with text");
    expect(said(sentBy(backend)[0])).not.toContain("chapter chapter");
    for (const path of ["/mock/cache/pdf-text/book.txt", "/mock/V/book.pdf"]) {
      const result = await agentOf(backend).ask("fs/read_text_file", { sessionId: "mock-session", path, line: 2, limit: 2 });
      expect(result).toMatchObject({ result: { content: "First\nSecond" } });
      expect(read).toHaveBeenCalledWith("book.pdf", { line: 2, limit: 2 });
    }
    const untrack = trackPdf("book.pdf", { page: () => 3, selection: () => null, flush: async () => {} } as unknown as PdfHandle);
    try {
      await copilot.send("this page?");
      expect(read).toHaveBeenCalledWith("book.pdf", { page: 3, limit: 12000 });
      expect(said(sentBy(backend)[1])).toContain("[Page 3]");
      expect(said(sentBy(backend)[1])).not.toContain("[Page 1]");
    } finally {
      untrack();
    }
  });

  test("an open PDF keeps the viewer's current text and outline", async () => {
    const backend = new MockBackend({ "view.pdf": "%PDF" });
    const app = new Orchid(backend, { storage: memoryStorage() });
    await app.openVault("/mock/V");
    await app.loadCopilot();
    await app.copilot!.start();
    app.open("view.pdf");
    const prepare = vi.spyOn(backend, "pdfContext");
    const live = "[Contents]\nIntro — p. 1\n\n[Page 1]\nViewer text";
    const untrack = trackPdf("view.pdf", { text: async () => live, page: () => 1, selection: () => null, flush: async () => {} } as unknown as PdfHandle);
    try {
      await app.copilot!.send("what's here?");
      expect(prepare).not.toHaveBeenCalled();
      expect(sentBy(backend)[0].find(b => b.type === "resource")?.resource?.text).toBe(live);
    } finally {
      untrack();
    }
  });

  test("an embedded file goes between lines naming it: Devin drops the name", async () => {
    const { app, backend } = await started({ "My notes/Start here.md": "# Start\n" });
    app.open("My notes/Start here.md");
    await app.copilot.send("hello");
    const [first] = sentBy(backend);
    const at = first.findIndex((b) => b.type === "resource");
    expect(first[at - 1]).toEqual({ type: "text", text: '\n<file path="My notes/Start here.md">\n' });
    expect(first[at + 1]).toEqual({ type: "text", text: "\n</file>\n" });
  });

  test("a long PDF beside the note sends the page it's on, again only once turned", async () => {
    const book = Array.from({ length: 400 }, (_, i) => `[Page ${i + 1}]\nwords of page ${i + 1} ${"word ".repeat(60)}`).join("\n\n");
    const { app, backend } = await openApp({ "book.pdf": "%PDF", "Home.md": "" }, { pdfText: async () => book });
    await app.copilot.start();
    app.open("book.pdf");
    showBeside(app.workspace);
    app.open("Home.md");
    let page = 5;
    const untrack = trackPdf("book.pdf", { page: () => page, selection: () => null, flush: async () => {} } as unknown as PdfHandle);
    await app.copilot.send("check this exercise");
    expect(said(sentBy(backend)[0])).toContain("words of page 5");
    await app.copilot.send("and why?");
    expect(said(sentBy(backend)[1])).not.toContain("words of page 5");
    page = 9;
    await app.copilot.send("this one?");
    expect(said(sentBy(backend)[2])).toContain("words of page 9");
    untrack();
  });

  test("a long PDF looked at sends each page once, and names those sent", async () => {
    const book = Array.from({ length: 400 }, (_, i) => `[Page ${i + 1}]\nwords of page ${i + 1} ${"word ".repeat(60)}`).join("\n\n");
    const { app, backend } = await openApp({ "book.pdf": "%PDF" }, { pdfText: async () => book });
    await app.copilot.start();
    app.open("book.pdf");
    let page = 5;
    const untrack = trackPdf("book.pdf", { page: () => page, selection: () => null, flush: async () => {} } as unknown as PdfHandle);
    const ask = async () => (await app.copilot.send("why?"), said(sentBy(backend).at(-1)!));
    expect(await ask()).toContain("words of page 5");
    const same = await ask();
    expect(same).not.toContain("words of page");
    expect(same).toContain("I sent the text of pages 4, 5, 6 earlier in this chat.");
    page = 6;
    const turned = await ask();
    expect(turned).toContain("words of page 7");
    expect(turned).not.toContain("words of page 6");
    expect(turned).toContain("I sent the text of pages 5, 6 earlier");
    // One that failed may not have arrived: its pages go again.
    agentOf(backend).failNext = true;
    await ask();
    expect(await ask()).toContain("words of page 6");
    await app.copilot.newChat();
    expect(await ask()).toContain("words of page 6");
    untrack();
  });

  test("a chat reopened after a relaunch isn't sent again what its session has", async () => {
    const storage = memoryStorage();
    const { app, backend } = await openApp({ "Start here.md": "# Start\n", "paper.pdf": "%PDF" }, { storage });
    await app.copilot.start();
    app.open("paper.pdf");
    await app.copilot.send("zero");
    app.open("Start here.md");
    await app.copilot.send("one");
    expect(said(sentBy(backend)[0])).toContain("About Orchid");
    const chatId = app.copilot.chatId!;
    await app.copilot.flush();
    const relaunch = async () => {
      const again = new Orchid(backend, { storage });
      await again.openVault("/mock/V");
      await (await again.loadCopilot()).start();
      await until(() => again.copilot?.chatId === chatId && again.copilot.status === "ready", "the chat to reopen");
      return again;
    };
    const embedded = () => sentBy(backend).at(-1)!.filter((b) => b.type === "resource");
    const second = await relaunch();
    second.open("paper.pdf");
    await second.copilot!.send("two");
    expect(said(sentBy(backend).at(-1)!)).not.toContain("About Orchid");
    expect(said(sentBy(backend).at(-1)!)).toContain("sent earlier in this chat");
    expect(embedded()).toEqual([]);
    second.open("Start here.md");
    await second.copilot!.send("three");
    expect(said(sentBy(backend).at(-1)!)).toContain("unchanged since I sent it");
    expect(embedded()).toEqual([]);
    await second.copilot!.flush();
    // Changed while Orchid was closed: it goes again.
    backend.seed("Start here.md", "# Start\nMore.\n");
    const third = await relaunch();
    third.open("Start here.md");
    await third.copilot!.send("four");
    expect(embedded().map((b) => b.resource?.text)).toEqual(["# Start\nMore.\n"]);
  });

  test("a chat reopened after a relaunch keeps the lines and pages its session has", async () => {
    const storage = memoryStorage();
    const book = Array.from({ length: 400 }, (_, i) => `[Page ${i + 1}]\nwords of page ${i + 1} ${"word ".repeat(60)}`).join("\n\n");
    const long = Array.from({ length: 4000 }, (_, i) => `line ${i + 1} of the notebook`).join("\n") + "\n";
    const { app, backend } = await openApp({ "Long.md": long, "book.pdf": "%PDF" }, { storage, pdfText: async () => book });
    await app.copilot.start();
    const untrack = trackPdf("book.pdf", { page: () => 5, selection: () => null, flush: async () => {} } as unknown as PdfHandle);
    const ask = async (on: Orchid, path: string, message = "why?") => {
      vi.spyOn(on.copilot!, "activeContext", "get").mockReturnValue({ path, page: path === "book.pdf" ? 5 : null, line: path === "Long.md" ? 2000 : null });
      await on.copilot!.send(message);
      return said(sentBy(backend).at(-1)!);
    };
    const relaunch = async (from: Orchid) => {
      const { chatId } = from.copilot!;
      await from.copilot!.flush();
      const again = new Orchid(backend, { storage });
      await again.openVault("/mock/V");
      await (await again.loadCopilot()).start();
      await until(() => again.copilot?.chatId === chatId && again.copilot.status === "ready", "the chat to reopen");
      return again;
    };
    expect(await ask(app, "book.pdf")).toContain("words of page 5");
    expect(await ask(app, "Long.md")).toContain("line 2000 of the notebook");
    const second = await relaunch(app);
    expect(await ask(second, "book.pdf")).not.toContain("words of page 5");
    expect(await ask(second, "Long.md", "edit this")).not.toContain("line 2000 of the notebook");
    // The agent edited it: the edit may be taken back while Orchid is closed.
    backend.seed("Long.md", long);
    expect(await ask(await relaunch(second), "Long.md")).toContain("line 2000 of the notebook");
    untrack();
  });

  test("a chat whose agent rested is sent a note's changes, not all of it again", async () => {
    const long = Array.from({ length: 4000 }, (_, i) => `line ${i + 1} of the notebook`).join("\n") + "\n";
    const short = Array.from({ length: 200 }, (_, i) => `sentence ${i + 1}`).join("\n") + "\n";
    const { app, backend } = await started({ "Long.md": long, "Short.md": short });
    const ask = async (path: string, line: number) => {
      vi.spyOn(app.copilot, "activeContext", "get").mockReturnValue({ path, page: null, line });
      await app.copilot.send("why?");
      return sentBy(backend).at(-1)!;
    };
    expect(said(await ask("Long.md", 2000))).toContain("line 1990 of the notebook");
    expect((await ask("Short.md", 5)).some((b) => b.type === "resource")).toBe(true);
    await app.copilot.rest();
    backend.externalWrite("Long.md", long.replace("line 2001 of", "line 2001, changed, of"));
    backend.externalWrite("Short.md", short.replace("sentence 7\n", "sentence seven\n"));
    const again = said(await ask("Long.md", 2000));
    expect(again).toContain("+line 2001, changed, of the notebook");
    expect(again).not.toContain("line 1990 of the notebook");
    const change = await ask("Short.md", 5);
    expect(change.some((b) => b.type === "resource")).toBe(false);
    expect(said(change)).toContain("+sentence seven");
  });

  test("what a turn changed can be shown, shell commands' writes too", async () => {
    const { app } = await started();
    app.open("Start here.md");
    await app.copilot.send("run shell");
    await app.copilot.saved();
    const asked = app.copilot.items.find((i) => i.kind === "user")!;
    await until(() => (asked as { changed?: string[] }).changed !== undefined, "the checkpoint to close");
    expect(await app.copilot.turnDiff(asked.id)).toEqual([
      { path: "Start here.md", before: "# Start\n", after: "# Start\n\nAdded by a script.\n" },
      { path: "made by script.md", before: null, after: "# Made\n" },
    ]);
    expect(await app.copilot.turnDiff(asked.id, "made by script.md")).toEqual([
      { path: "made by script.md", before: null, after: "# Made\n" },
    ]);
    expect(await app.copilot.turnDiff(asked.id, "other.md")).toEqual([]);
  });

  test("a selected skill loads on demand, without sending unrelated skills", async () => {
    const { app, backend } = await openApp({ "Home.md": "Hello" });
    backend.skills.set("/Users/me/.agents/skills/my-edit/SKILL.md", "Preserve footnotes.");
    await app.copilot.start();
    expect(app.copilot.skills.map((s) => s.name)).toEqual(["review", "my-edit"]);
    await app.copilot.send("/my-edit fix this");
    const prompt = agentOf(backend).received.find((m) => m.method === "session/prompt")!.params!.prompt;
    expect(JSON.stringify(prompt)).toContain("Preserve footnotes.");
    expect(JSON.stringify(prompt)).not.toContain("strictly read-only");
  });

  test("a repeated skill goes once, then as a reminder", async () => {
    const { app, backend } = await started({ "Note.md": "# One\n" });
    app.open("Note.md");
    await app.copilot.send("/review this note");
    await app.copilot.send("/review section 2");
    const prompts = agentOf(backend).received.filter((m) => m.method === "session/prompt").map((m) => JSON.stringify(m.params!.prompt));
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain("strictly read-only");
    expect(prompts[1]).toContain("Continue applying Orchid skill /review");
    expect(prompts[1]).not.toContain("strictly read-only");
  });

  test("the agent reads its own skills, which are outside the vault", async () => {
    const { app, backend } = await started();
    backend.skills.set("/Users/me/.config/devin/skills/hallmark/SKILL.md", "---\nname: hallmark\n---\nline\n");
    await app.copilot.send("hi");
    const answer = await agentOf(backend).ask("fs/read_text_file", { sessionId: "mock-session", path: "/Users/me/.config/devin/skills/hallmark/SKILL.md", line: 2, limit: 1 });
    expect(answer).toMatchObject({ result: { content: "name: hallmark" } });
    const refused = await agentOf(backend).ask("fs/read_text_file", { sessionId: "mock-session", path: "/Users/me/.ssh/id_rsa" });
    expect(refused).toMatchObject({ error: expect.anything() });
  });

  test("typing a message with a PDF open reads its text once, before it's sent", async () => {
    let reads = 0;
    const env = await openApp({ "book.pdf": "%PDF" }, { pdfText: async () => (reads++, "[Page 1]\nThe text.") });
    const { app, backend } = env;
    await app.copilot.start();
    app.open("book.pdf");
    for (const typed of ["w", "wh", "wha", "what?"]) {
      app.copilot.draft = typed;
      app.copilot.warm();
    }
    expect(reads).toBe(1);
    await app.copilot.send();
    expect(reads).toBe(1);
    const prompt = agentOf(backend).received.find((m) => m.method === "session/prompt")!.params!.prompt as { type: string; resource?: { text?: string } }[];
    expect(prompt.find((b) => b.type === "resource")?.resource?.text).toBe("[Page 1]\nThe text.");
    // Sent: the next message's typing reads nothing more.
    app.copilot.warm();
    expect(reads).toBe(1);
  });

  test("a PDF with no text says so", async () => {
    const env = await openApp({ "scan.pdf": "%PDF" }, { pdfText: async () => "" });
    await env.app.copilot.start();
    env.app.open("scan.pdf");
    await env.app.copilot.send("what does it say?");
    const prompt = agentOf(env.backend).received.find((m) => m.method === "session/prompt")!.params!.prompt as { type: string; text?: string }[];
    expect(prompt.some((b) => b.type === "resource")).toBe(false);
    expect(prompt.at(-2)!.text).toContain("no text layer");
  });

  test("with nothing open, nothing but the message is sent (and, once a chat, how to write maths)", async () => {
    const { app, backend } = await started();
    await app.copilot.send("just this");
    await app.copilot.send("and this");
    const prompts = agentOf(backend).received.filter((m) => m.method === "session/prompt").map((m) => m.params!.prompt as { text?: string }[]);
    expect(prompts[0]).toEqual([{ type: "text", text: "just this" }, { type: "text", text: expect.stringContaining("LaTeX") }]);
    expect(prompts[1]).toEqual([{ type: "text", text: "and this" }]);
    app.open("Other.md");
    await app.copilot.send("now this");
    const last = agentOf(backend).received.filter((m) => m.method === "session/prompt").at(-1)!.params!.prompt as { resource?: { uri: string } }[];
    expect(last.some((b) => b.resource?.uri.endsWith("Other.md"))).toBe(true);
  });

  test("attached files go with the next message only, a vault PDF with its text", async () => {
    const { app, backend } = await started({ "Home.md": "", "Other.md": "other", "books/prob.pdf": "%PDF" });
    app.open("Home.md");
    type Block = { type: string; text?: string; uri?: string; mimeType?: string; resource?: { uri?: string; text?: string } };
    const prompts = () => agentOf(backend).received.filter((m) => m.method === "session/prompt").map((m) => m.params!.prompt as Block[]);
    app.copilot.attach(["Other.md", "books/prob.pdf", "/Users/me/Downloads/data.csv", "Other.md"]);
    expect(app.copilot.attachments).toEqual(["Other.md", "books/prob.pdf", "/Users/me/Downloads/data.csv"]);
    app.copilot.detach("Other.md");
    app.copilot.draft = "compare these";
    await app.copilot.send();
    expect(app.copilot.attachments).toEqual([]);
    expect(app.copilot.items[0]).toMatchObject({ context: ["Home.md", "books/prob.pdf", "/Users/me/Downloads/data.csv"] });
    const links = prompts()[0].filter((b) => b.type === "resource_link");
    expect(links.map((b) => [b.uri, b.mimeType])).toEqual([["file:///Users/me/Downloads/data.csv", "text/csv"]]);
    const texts = prompts()[0].flatMap((b) => (b.type === "resource" ? [[b.resource?.uri, b.resource?.text]] : []));
    expect(texts).toEqual([
      ["file:///mock/V/books/prob.pdf", "[Page 1]\nThe text of books/prob.pdf."],
      ["file:///mock/V/Home.md", ""],
    ]);
    await app.copilot.send("next");
    expect(prompts()[1].filter((b) => b.type === "resource_link").map((b) => b.uri)).toEqual([]);
  });

  test("a code block goes with the next message only, once, with its lines and code", async () => {
    const { app, backend } = await started({ "Home.md": "", "Other.md": "" });
    app.open("Home.md");
    const block = { path: "Other.md", from: 3, to: 5, language: "python", code: "x = 1" };
    app.askAboutCode(block);
    app.askAboutCode({ ...block, code: "x = 2" });
    expect(app.copilot.snippets).toHaveLength(1);
    expect(app.copilotPlace.open).toBe(true);
    app.copilot.draft = "make it 3";
    await app.copilot.send();
    expect(app.copilot.snippets).toEqual([]);
    expect(app.copilot.items[0]).toMatchObject({ context: ["Home.md", "Other.md"] });
    type Block = { type: string; text?: string };
    const prompts = () => agentOf(backend).received.filter((m) => m.method === "session/prompt").map((m) => m.params!.prompt as Block[]);
    expect(prompts()[0].map((b) => b.text).join("\n")).toContain("lines 3–5 of “Other.md”");
    expect(prompts()[0].map((b) => b.text).join("\n")).toContain("````python\nx = 2\n````");
    await app.copilot.send("next");
    expect(prompts()[1].map((b) => b.text).join("\n")).not.toContain("x = 2");
    await until(() => app.copilot.status !== "busy");
    await app.copilot.edit(app.copilot.items[0].id);
    expect(app.copilot.snippets).toHaveLength(1);
    expect(app.copilot.attachments).toEqual([]);
  });

  test("a command is allowed without asking, and shows only as its tool row", async () => {
    const { app } = await started();
    await app.copilot.send("please run ls");
    const tool = app.copilot.items.find((i): i is ToolItem => i.kind === "tool")!;
    expect(tool).toMatchObject({ status: "completed", toolKind: "execute", command: "ls" });
  });

  const prompts = (backend: Awaited<ReturnType<typeof openApp>>["backend"]) =>
    agentOf(backend).received.filter((m) => m.method === "session/prompt").map((m) => m.params!.prompt as { type: string; text?: string; uri?: string; resource?: { uri?: string } }[]);
  const textOf = (blocks: { text?: string }[]) => blocks.map((b) => b.text ?? "").join("\n");
  const added = (text: string) => text.split("Added by the agent.").length - 1;

  test("Retry puts the note back before asking again, so an edit isn't made twice", async () => {
    const { app, backend } = await started();
    app.open("Start here.md");
    await app.copilot.send("edit this note please");
    expect(added((await backend.readNote("Start here.md")).text)).toBe(1);
    const reply = app.copilot.items.find((i) => i.kind === "agent")!;
    await Promise.all([answerConfirm(app, true), app.copilot.regenerate(reply.id)]);
    expect(added((await backend.readNote("Start here.md")).text)).toBe(1);
    // The retry's edit can itself be undone.
    expect(await app.copilot.undoLast()).toBe(true);
    expect((await backend.readNote("Start here.md")).text).toBe("# Start\n");
  });

  test("sending an edited message puts back what the turns it replaces changed, newest first", async () => {
    const { app, backend } = await started();
    app.open("Start here.md");
    await app.copilot.send("edit this note please");
    await app.copilot.send("edit it once more");
    expect(added((await backend.readNote("Start here.md")).text)).toBe(2);
    await Promise.all([answerConfirm(app, true), app.copilot.edit(app.copilot.items.find((i) => i.kind === "user")!.id)]);
    app.copilot.draft = "edit it differently";
    await app.copilot.submit();
    expect(added((await backend.readNote("Start here.md")).text)).toBe(1);
    expect(app.copilot.items.filter((i) => i.kind === "user").map((i) => i.kind === "user" && i.text)).toEqual(["edit it differently"]);
    // What was put back is said, the file counted once.
    const notice = app.copilot.items.find((i) => i.kind === "notice");
    expect(notice).toMatchObject({ text: "Undid the changes to 1 file.", tone: "info" });
  });

  test("a message sent while the agent starts goes once it is ready", async () => {
    const { app, backend } = await openApp({ "Start here.md": "# Start\n" });
    const starting = app.copilot.start();
    expect(app.copilot.status).toBe("starting");
    await app.copilot.send("hello while starting");
    await starting;
    await until(() => replied(app), "the reply");
    expect(app.copilot.queued).toBeNull();
    expect(app.copilot.items[0]).toMatchObject({ kind: "user", text: "hello while starting" });
    expect(agentOf(backend).received.filter((m) => m.method === "session/prompt")).toHaveLength(1);
  });

  test("↵ again while the agent first starts doesn't send the message twice", async () => {
    const { app, backend } = await openApp({ "Start here.md": "# Start\n" });
    app.copilot.draft = "hello";
    const first = app.copilot.send();
    expect(app.copilot.status).toBe("starting");
    await app.copilot.send();
    await first;
    await until(() => replied(app), "the reply");
    const sent = app.copilot.items.filter((i) => i.kind === "user");
    expect(sent.map((i) => i.text)).toEqual(["hello"]);
    expect(agentOf(backend).received.filter((m) => m.method === "session/prompt")).toHaveLength(1);
  });

  test("Retry leaves a file changed since alone, and says so", async () => {
    const { app, backend } = await started();
    app.open("Start here.md");
    await app.copilot.send("edit this note please");
    const { hash, text } = await backend.readNote("Start here.md");
    await backend.writeNote("Start here.md", `${text}Mine.\n`, hash);
    await Promise.all([answerConfirm(app, true), app.copilot.regenerate(app.copilot.items.find((i) => i.kind === "agent")!.id)]);
    const after = (await backend.readNote("Start here.md")).text;
    expect(after).toContain("Mine.");
    expect(app.copilot.items.find((i) => i.kind === "notice")).toMatchObject({ text: expect.stringContaining("changed since") });
  });

  test("the file in the other pane goes with a message too", async () => {
    const { app, backend } = await started();
    app.open("Start here.md");
    showBeside(app.workspace);
    app.open("Other.md");
    await app.copilot.send("compare these");
    expect(app.copilot.items[0]).toMatchObject({ context: ["Other.md", "Start here.md"] });
    expect(textOf(prompts(backend)[0])).toContain("Also open beside it: “Start here.md”");
  });

  test("a PDF open in a tab behind the notebook goes too, when no PDF is showing", async () => {
    const { app, backend } = await started({ "books/ex.notebook": "", "books/book.pdf": "%PDF", "Home.md": "" });
    app.open("books/book.pdf");
    app.open("books/ex.notebook", { newTab: true });
    await app.copilot.send("explain the pdf");
    const first = textOf(prompts(backend)[0]);
    expect(first).toContain("Also open in another tab: the PDF “books/book.pdf”");
    expect(app.copilot.items[0]).toMatchObject({ context: ["books/ex.notebook", "books/book.pdf"] });
    showBeside(app.workspace);
    app.open("books/book.pdf");
    await app.copilot.send("and now");
    expect(textOf(prompts(backend)[1])).not.toContain("another tab");
  });

  test("a PDF beside the note goes as a file the agent reads if it needs to, even a short one", async () => {
    const { app, backend } = await started({ "Home.md": "", "books/prob.pdf": "%PDF" });
    app.open("books/prob.pdf");
    showBeside(app.workspace);
    app.open("Home.md");
    await app.copilot.send("do the exercise");
    expect(prompts(backend)[0].some((b) => b.type === "resource" && b.resource?.uri?.endsWith(".pdf"))).toBe(false);
    const first = textOf(prompts(backend)[0]);
    expect(first).toContain("Also open beside it: the PDF “books/prob.pdf”");
    expect(first).toContain("/mock/cache/pdf-text/books/prob.txt");
    expect(first).not.toContain("It's long");
    await app.copilot.send("and the next");
    expect(textOf(prompts(backend)[1])).toContain("/mock/cache/pdf-text/books/prob.txt");
  });

  test("the agent is given Orchid's tools, in new and reopened sessions alike, and told once a chat", async () => {
    const { app, backend } = await started();
    const servers = (m: { params?: Record<string, unknown> }) => m.params!.mcpServers as { name: string; command: string; args: string[]; env: unknown[] }[];
    const created = agentOf(backend).received.find((m) => m.method === "session/new")!;
    expect(servers(created)).toEqual([{ name: "orchid", command: expect.any(String), args: expect.any(Array), env: [] }]);
    await app.copilot.send("hello");
    expect(textOf(prompts(backend)[0])).toContain("run_block");
    const id = app.copilot.chatId!;
    await app.copilot.newChat();
    await app.copilot.openChat(id);
    await app.copilot.send("again");
    const loaded = agentOf(backend).received.find((m) => m.method === "session/load")!;
    expect(servers(loaded)[0].name).toBe("orchid");
  });

  test("an unused agent is stopped, and the message box starts it again in the same chat", async () => {
    const { app, backend } = await started();
    const first = agentOf(backend);
    await app.copilot.setOption("effort", "high");
    await app.copilot.send("hello");
    const shown = app.copilot.items.length;
    await app.copilot.rest();
    expect(app.copilot.status).toBe("off");
    expect(backend.agents.size).toBe(0);
    // Nothing on screen changed.
    expect(app.copilot.items).toHaveLength(shown);
    expect(app.copilot.error).toBeNull();
    expect(app.copilot.modelOption).not.toBeNull();
    // A warm-up isn't use.
    await app.copilot.startAhead();
    expect(app.copilot.status).toBe("off");
    app.copilot.wake();
    expect(app.copilot.waking).toBe(true);
    expect(app.copilot.modelOption).not.toBeNull();
    await app.copilot.start();
    expect(app.copilot.waking).toBe(false);
    const again = agentOf(backend);
    expect(again).not.toBe(first);
    expect(again.received.find((m) => m.method === "session/load")?.params?.sessionId).toBe("mock-session");
    // The effort this chat was given, which the agent forgot.
    expect(app.copilot.options.find((o) => o.id === "effort")?.currentValue).toBe("high");
  });

  test("a message sent to a resting agent is answered", async () => {
    const { app, backend } = await started();
    await app.copilot.rest();
    await app.copilot.send("hello");
    expect(prompts(backend)).toHaveLength(1);
    expect(app.copilot.status).toBe("ready");
    expect(app.copilot.items.at(-1)?.kind).toBe("agent");
  });

  test("an agent at work, or with a command left running, isn't stopped", async () => {
    const { app, backend } = await started();
    const agent = agentOf(backend);
    agent.slowMs = 100;
    const sent = app.copilot.send("a slow one");
    await until(() => app.copilot.status === "busy", "the reply to begin");
    await app.copilot.rest();
    expect(app.copilot.status).toBe("busy");
    await sent;
    backend.agentLeftRunning = true;
    await app.copilot.rest();
    expect(app.copilot.status).toBe("ready");
    expect(agentOf(backend)).toBe(agent);
    // Given something to do while it was being looked at.
    backend.agentLeftRunning = false;
    const resting = app.copilot.rest();
    const next = app.copilot.send("another");
    await Promise.all([resting, next]);
    expect(agentOf(backend)).toBe(agent);
    expect(prompts(backend)).toHaveLength(2);
  });

  test("the agent rests ten minutes after it was last used", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const opening = started();
      await vi.advanceTimersByTimeAsync(5000);
      const { app } = await opening;
      await vi.advanceTimersByTimeAsync(9 * 60_000);
      expect(app.copilot.status).toBe("ready");
      app.copilot.wake();
      await vi.advanceTimersByTimeAsync(9 * 60_000);
      expect(app.copilot.status).toBe("ready");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(app.copilot.status).toBe("off");
    } finally {
      vi.useRealTimers();
    }
  });

  test("a code block's output goes with it", async () => {
    const { app, backend } = await started();
    app.copilot.addSnippet({ path: "Start here.md", from: 3, to: 5, language: "python", code: "1/0", output: "ZeroDivisionError: division by zero" });
    app.copilot.draft = "why";
    await app.copilot.send();
    const text = textOf(prompts(backend)[0]);
    expect(text).toContain("1/0");
    expect(text).toContain("ZeroDivisionError: division by zero");
  });

  test("Fix with Copilot sends the block and its error at once, or joins a message being written", async () => {
    const { app, backend } = await started();
    const snippet = { path: "Start here.md", from: 3, to: 5, language: "python", code: "1/0", output: "ZeroDivisionError: division by zero" };
    app.askAboutCode(snippet, "fix");
    await until(() => replied(app), "the reply");
    const text = textOf(prompts(backend)[0]);
    expect(text).toContain("Fix this error.");
    expect(text).toContain("ZeroDivisionError: division by zero");
    expect(app.copilot.items.find((i) => i.kind === "user")).toMatchObject({
      text: "Fix this error.",
      error: "ZeroDivisionError: division by zero",
    });
    expect(app.copilot.snippets).toEqual([]);
    app.copilot.draft = "also this";
    app.askAboutCode(snippet, "fix");
    expect(app.copilot.draft).toBe("also this\n\nFix this error.");
    expect(app.copilot.snippets).toHaveLength(1);
    expect(prompts(backend)).toHaveLength(1);
  });

  test("Explain sends the selected text, or a cell's error, at once and asks for no change", async () => {
    const { app, backend } = await started();
    app.askAboutCode({ path: "Notebook.md", from: 2, to: 4, language: "python", code: "1/0", error: "ZeroDivisionError", cell: 2 }, "explain");
    await until(() => replied(app), "the reply");
    expect(textOf(prompts(backend)[0])).toContain("Explain the error in cell 2, without changing any code.");
    expect(app.copilot.items.find((i) => i.kind === "user")).toMatchObject({ error: "ZeroDivisionError" });
  });

  test("Fix with Copilot in a notebook cell names the cell and attaches its error", async () => {
    const { app, backend } = await started();
    const snippet = {
      path: "Notebook.md",
      from: 210,
      to: 220,
      language: "python",
      code: "from user import User",
      output: "Writing admin.py\nModuleNotFoundError: No module named 'user'",
      error: "ModuleNotFoundError: No module named 'user'",
      cell: 25,
    };
    app.askAboutCode(snippet, "fix");
    await until(() => replied(app), "the reply");
    const text = textOf(prompts(backend)[0]);
    expect(text).toContain("Fix error in cell 25.");
    expect(text).toContain("cell 25 (lines 210–220)");
    expect(app.copilot.items.find((i) => i.kind === "user")).toMatchObject({
      text: "Fix error in cell 25.",
      error: "ModuleNotFoundError: No module named 'user'",
    });
  });

  test("Try again after a crash keeps the chat on screen and carries on with it", async () => {
    const { app, backend } = await started();
    await app.copilot.send("hello there");
    const before = app.copilot.items.length;
    const id = [...backend.agents.keys()].at(-1)!;
    backend.crashAgent(id, "fatal: connection reset");
    await until(() => app.copilot.status === "error", "the crash");
    await app.copilot.reconnect();
    expect(app.copilot.status).toBe("ready");
    expect(app.copilot.error).toBeNull();
    expect(app.copilot.items).toHaveLength(before);
    await app.copilot.send("and again");
    expect(app.copilot.items.filter((i) => i.kind === "user")).toHaveLength(2);
  });

  test("starting ahead of use leaves a crash on screen", async () => {
    const { app, backend } = await started();
    await app.copilot.send("hello there");
    backend.crashAgent([...backend.agents.keys()].at(-1)!, "fatal: connection reset");
    await until(() => app.copilot.status === "error", "the crash");
    await app.copilot.startAhead();
    expect(app.copilot.status).toBe("error");
    expect(app.copilot.error?.detail).toBe("fatal: connection reset");
    await app.copilot.reconnect();
    expect(app.copilot.status).toBe("ready");
  });

  test("a crash mid-reply says so under the message and offers to send it again", async () => {
    const { app, backend } = await started();
    const agent = agentOf(backend);
    agent.slowMs = 10_000;
    const sent = app.copilot.send("a slow one");
    await until(() => agent.received.some((m) => m.method === "session/prompt"), "the message to reach the agent");
    backend.crashAgent([...backend.agents.keys()].at(-1)!, "fatal");
    await sent;
    const notice = app.copilot.items.at(-1)!;
    expect(notice).toMatchObject({ kind: "notice", tone: "error", text: "SWE-2.1 stopped before it finished." });
    expect(app.copilot.retries(notice.id)).toBe(true);
    const again = app.copilot.retry();
    await until(() => agentOf(backend) !== agent, "the agent to start again");
    agentOf(backend).slowMs = 1;
    await again;
    expect(app.copilot.status).toBe("ready");
    expect(app.copilot.items.filter((i) => i.kind === "user")).toHaveLength(1);
    expect(app.copilot.items.at(-1)).toMatchObject({ kind: "agent", text: expect.stringContaining("You said: a slow one") });
  });

  test("an agent without a system prompt has the primer with the chat's first message", async () => {
    const { app, backend } = await started();
    await app.copilot.send("hello");
    const first = textOf(prompts(backend)[0]);
    expect(first).toContain("About Orchid, for this whole chat");
    // After the message and its files, so "this" means the file and the chat is named for the message.
    expect(first.startsWith("hello")).toBe(true);
    expect((prompts(backend)[0] as { text?: string }[]).at(-1)!.text).toContain("About Orchid");
    expect(agentOf(backend).received.find((m) => m.method === "session/new")!.params).not.toHaveProperty("systemPrompt");
  });

  test("a note too long to send whole goes as the lines around the cursor, again only once they're left", async () => {
    const long = Array.from({ length: 4000 }, (_, i) => `line ${i + 1} of the notebook`).join("\n") + "\n";
    const { app, backend } = await started({ "Long.md": long });
    app.open("Long.md");
    const ask = async (line: number) => {
      vi.spyOn(app.copilot, "activeContext", "get").mockReturnValue({ path: "Long.md", page: null, line });
      await app.copilot.send("why?");
      return textOf(prompts(backend).at(-1)!);
    };
    const first = await ask(2000);
    expect(first).toContain("line 2000 of the notebook");
    expect(first).not.toContain("line 1 of the notebook\n");
    expect(first).toContain("too long to send whole");
    expect(first.length).toBeLessThan(25_000);
    const same = await ask(2001);
    expect(same).not.toContain("line 2001 of the notebook");
    expect(same).not.toContain("unchanged since I sent it");
    expect(await ask(3900)).toContain("line 3900 of the notebook");
  });

  test("a note sent as a link while beside goes whole once it's the one looked at", async () => {
    const mid = "a sentence of the note\n".repeat(400);
    const { app, backend } = await started({ "Home.md": "# Home\n", "Mid.md": mid });
    app.open("Mid.md");
    showBeside(app.workspace);
    app.open("Home.md");
    const embedded = () => (prompts(backend).at(-1) as { resource?: { text?: string } }[]).some((b) => b.resource?.text === mid);
    await app.copilot.send("one");
    expect(embedded()).toBe(false);
    app.open("Mid.md");
    await app.copilot.send("two");
    expect(embedded()).toBe(true);
  });

  test("a note changed since the agent had it goes as a diff, not again whole", async () => {
    const long = Array.from({ length: 60 }, (_, i) => `line ${i + 1} of the note`).join("\n") + "\n";
    const { app, backend } = await started({ "Long.md": long });
    app.open("Long.md");
    await app.copilot.send("first");
    backend.externalWrite("Long.md", long.replace("line 30 of the note", "line thirty, changed"));
    await until(() => (app.docs.openText("Long.md") ?? "").includes("thirty") || !app.docs.openText("Long.md"), "the change to show");
    await app.copilot.send("second");
    const [first, second] = prompts(backend) as { type: string; text?: string; resource?: { text?: string } }[][];
    expect(first.some((b) => b.resource?.text === long)).toBe(true);
    expect(second.some((b) => b.type === "resource")).toBe(false);
    const diff = second.map((b) => b.text ?? "").join("\n");
    expect(diff).toContain("has changed since I last sent it");
    expect(diff).toContain("@@ -27,7 +27,7 @@\n line 27 of the note");
    expect(diff).toContain("-line 30 of the note\n+line thirty, changed");
  });

  test("a note the agent edited goes as a diff, or as unchanged once the edit is undone", async () => {
    const note = Array.from({ length: 60 }, (_, i) => `line ${i + 1} of the note`).join("\n") + "\n";
    const { app, backend } = await started({ "Long.md": note });
    app.open("Long.md");
    const last = () => prompts(backend).at(-1) as { type: string; text?: string }[];
    await app.copilot.send("edit this");
    await app.copilot.send("why?");
    expect(last().some((b) => b.type === "resource")).toBe(false);
    expect(textOf(last())).toContain("with any edits of yours still in it");
    expect(textOf(last())).toContain("+Added by the agent.");
    await app.copilot.send("and?");
    expect(textOf(last())).toContain("unchanged since I sent it");
    const before = (await backend.readNote("Long.md")).text;
    await app.copilot.send("edit again");
    app.docs.edit("Long.md", () => before);
    if (app.docs.openText("Long.md") === null) backend.externalWrite("Long.md", before);
    await app.docs.flush();
    await app.copilot.send("so?");
    expect(textOf(last())).toContain("is exactly as I last gave it to you: any change you've made to it since isn't in it");
    await app.copilot.send("and now?");
    expect(textOf(last())).not.toContain("is exactly as I last gave it to you");
  });

  test("a note too long to send whole goes as a diff once changed, while the cursor stays in the lines sent", async () => {
    const long = Array.from({ length: 4000 }, (_, i) => `line ${i + 1} of the notebook`).join("\n") + "\n";
    const { app, backend } = await started({ "Long.md": long });
    app.open("Long.md");
    const ask = async (line: number) => {
      vi.spyOn(app.copilot, "activeContext", "get").mockReturnValue({ path: "Long.md", page: null, line });
      await app.copilot.send("why?");
      return textOf(prompts(backend).at(-1)!);
    };
    const change = async (from: string, to: string) => {
      backend.externalWrite("Long.md", (await backend.readNote("Long.md")).text.replace(from, to));
      await until(() => (app.docs.openText("Long.md") ?? to).includes(to), "the change to show");
    };
    const [, from, to] = /Lines (\d+)–(\d+)/.exec(await ask(2000))!.map(Number);
    await change("line 2000 of", "new\n".repeat(10) + "line two thousand of");
    const changed = await ask(2010);
    expect(changed).toContain("+line two thousand of");
    expect(changed).not.toContain("line 1990 of the notebook");
    // The lines it has moved down with the ten new ones.
    expect(await ask(to + 10)).not.toContain("around my cursor");
    expect(await ask(from)).not.toContain("around my cursor");
    await change("line 2001 of", "line two thousand and one of");
    expect(await ask(to + 11)).toContain("(Lines ");
  });

  test("a message can be sent straight after a crash", async () => {
    const { app, backend } = await started();
    await app.copilot.send("hello there");
    backend.crashAgent([...backend.agents.keys()].at(-1)!, "fatal");
    await until(() => app.copilot.status === "error", "the crash");
    await app.copilot.send("still there?");
    expect(app.copilot.status).toBe("ready");
    expect(app.copilot.items.filter((i) => i.kind === "user")).toHaveLength(2);
  });

  test("a chat's first message says how to cite PDF pages", async () => {
    const { app, backend } = await started({ "Home.md": "", "books/Crash Course (11).pdf": "%PDF" });
    app.open("books/Crash Course (11).pdf");
    await app.copilot.send("hello");
    const first = textOf(prompts(backend)[0]);
    expect(first).toContain("[p. 12](books/Crash%20Course%20%2811%29.pdf#page=12)");
    await app.copilot.send("again");
    expect(textOf(prompts(backend)[1])).not.toContain("#page=12");
  });

  test("the saved chats' words can be searched", async () => {
    const { app } = await started();
    await app.copilot.send("hello there");
    await app.copilot.saved();
    const bodies = await app.copilot.chatBodies();
    expect([...bodies.values()].join(" ")).toContain("you said: hello there");
  });

  describe("a chat left running", () => {
    async function running() {
      const env = await started();
      const agent = agentOf(env.backend);
      agent.slowMs = 120;
      env.app.open("Start here.md");
      const reply = env.app.copilot.send("slow one");
      await until(() => agent.received.some((m) => m.method === "session/prompt"), "the message to reach the agent");
      return { ...env, agent, reply, chatId: env.app.copilot.chatId! };
    }

    test("/new leaves the reply running; it finishes, is saved, and says so", async () => {
      const { app, backend, reply, chatId } = await running();
      await app.copilot.newChat();
      expect(app.copilot.items).toEqual([]);
      expect(app.copilot.status).toBe("ready");
      expect(app.copilot.runningChats).toEqual([chatId]);
      await reply;
      expect(app.copilot.runningChats).toEqual([]);
      expect(app.copilot.items).toEqual([]);
      expect(app.ui.notice?.text).toContain("finished");
      await app.copilot.saved();
      const saved = JSON.parse(await backend.chatLoad(chatId)) as { items: { kind: string; text?: string }[] };
      expect(saved.items.find((i) => i.kind === "agent")?.text).toContain("You said: slow one");
    });

    test("another message can go while it runs, in its own session", async () => {
      const { app, agent, reply } = await running();
      await app.copilot.newChat();
      await app.copilot.send("quick one");
      expect(app.copilot.items.map((i) => i.kind)).toEqual(["user", "thought", "agent"]);
      await reply;
      const sessions = agent.received.filter((m) => m.method === "session/prompt").map((m) => m.params!.sessionId);
      expect(new Set(sessions).size).toBe(2);
      expect(app.copilot.items.find((i) => i.kind === "agent")).toMatchObject({ text: expect.stringContaining("quick one") });
    });

    test("opening it brings it back still running; it ends on screen", async () => {
      const { app, reply, chatId } = await running();
      await app.copilot.newChat();
      await app.copilot.openChat(chatId);
      expect(app.copilot.chatId).toBe(chatId);
      expect(app.copilot.status).toBe("busy");
      expect(app.copilot.runningChats).toEqual([]);
      await reply;
      expect(app.copilot.status).toBe("ready");
      expect(app.copilot.items.find((i) => i.kind === "agent")).toMatchObject({ text: expect.stringContaining("slow one") });
    });

    test("opening a saved chat while one runs leaves that one running", async () => {
      const { app, backend, reply, chatId } = await running();
      await app.copilot.newChat();
      await app.copilot.send("an older chat");
      const older = app.copilot.chatId!;
      await app.copilot.openChat(chatId);
      const count = (method: string) => agentOf(backend).received.filter((m) => m.method === method).length;
      const created = count("session/new");
      await app.copilot.openChat(older);
      // Back on its own session, with none started and thrown away.
      expect(count("session/new")).toBe(created);
      expect(count("session/load")).toBeGreaterThan(0);
      expect(app.copilot.chatId).toBe(older);
      expect(app.copilot.status).toBe("ready");
      expect(app.copilot.runningChats).toEqual([chatId]);
      await reply;
      expect(app.copilot.runningChats).toEqual([]);
    });

    test("its edits land but don't take over the screen", async () => {
      const { app, backend, agent } = await (async () => {
        const env = await started();
        return { ...env, agent: agentOf(env.backend) };
      })();
      agent.slowMs = 120;
      app.open("Start here.md");
      const reply = app.copilot.send("slow, then edit this note");
      await until(() => agent.received.some((m) => m.method === "session/prompt"), "the message to reach the agent");
      await app.copilot.newChat();
      app.open("Other.md");
      await reply;
      expect((await backend.readNote("Start here.md")).text).toContain("Added by the agent.");
      expect(app.workspace.activePath).toBe("Other.md");
    });

    test("deleting it stops it", async () => {
      const { app, agent, reply, chatId } = await running();
      await app.copilot.newChat();
      await app.copilot.deleteChat(chatId);
      expect(app.copilot.runningChats).toEqual([]);
      expect(agent.received.some((m) => m.method === "session/cancel")).toBe(true);
      await reply;
      expect(app.copilot.chats.some((c) => c.id === chatId)).toBe(false);
    });

    test("a failure is kept in the chat", async () => {
      const { app, backend, reply, chatId } = await running();
      await app.copilot.newChat();
      backend.crashAgent([...backend.agents.keys()].at(-1)!, "fatal");
      await reply;
      expect(app.copilot.runningChats).toEqual([]);
      await app.copilot.saved();
      const saved = JSON.parse(await backend.chatLoad(chatId)) as { items: { kind: string }[] };
      expect(saved.items.some((i) => i.kind === "notice")).toBe(true);
    });

    test("another agent's model waits for it", async () => {
      const { app, backend, reply } = await running();
      await app.copilot.newChat();
      const agents = backend.agents.size;
      await app.copilot.chooseModel(modelKey("other", "big"));
      expect(backend.agents.size).toBe(agents);
      expect(app.ui.notice?.text).toBeTruthy();
      await reply;
    });
  });

  test("a chat in a planning mode moves to the agent's working one", async () => {
    const { app } = await started();
    await app.copilot.setOption("mode", "plan");
    await app.copilot.newChat();
    expect(app.copilot.options.find((o) => o.id === "mode")?.currentValue).toBe("build");
  });

  test("an edit to an open note lands in its editor, then on disk", async () => {
    const { app, backend } = await started();
    app.open("Start here.md");
    await app.docs.get("Start here.md").load();
    let text = "# Start\n";
    const flashes: boolean[] = [];
    app.docs.attach("Start here.md", { getText: () => text, replace: (t, o) => (flashes.push(!!o?.flash), (text = t)) });
    await app.copilot.send("edit this note");
    expect(text).toBe("# Start\nAdded by the agent.\n");
    expect(flashes).toEqual([true]);
    expect((await backend.readNote("Start here.md")).text).toBe("# Start\nAdded by the agent.\n");
    const tool = app.copilot.items.find((i): i is ToolItem => i.kind === "tool")!;
    expect(tool.status).toBe("completed");
    expect(tool.diffs).toEqual([{ path: expect.stringMatching(/Start here\.md$/), hunks: [[{ op: " ", text: "# Start" }, { op: "+", text: "Added by the agent." }]], added: 1, removed: 0 }]);
    // The diff shows as a summary; the texts before and after are kept to undo it.
    expect(tool.content).toEqual([]);
    expect(tool.changes).toEqual([{ path: expect.stringMatching(/Start here\.md$/), before: "# Start\n", after: "# Start\nAdded by the agent.\n" }]);
  });

  test("a slow turn can be stopped", async () => {
    const { app } = await started();
    const sent = app.copilot.send("something slow");
    await until(() => app.copilot.items.some((i) => i.kind === "thought"), "thinking");
    app.copilot.cancel();
    await sent;
    expect(app.copilot.items.at(-1)).toMatchObject({ kind: "notice", text: "Stopped." });
    expect(app.copilot.items.some((i) => i.kind === "agent")).toBe(false);
  });

  test("an edit the agent writes to disk itself opens the file", async () => {
    const { app } = await started();
    app.open("Start here.md");
    app.open("Other.md", { newTab: true });
    app.workspace.activate(app.workspace.panes[0].tabs[0].id);
    await app.copilot.send("rewrite it on disk");
    expect(app.workspace.activePath).toBe("Start here.md");
  });

  test("a model that needs a sign-in says how to get past it", async () => {
    const { app } = await started();
    await app.copilot.send("needs sign-in");
    expect(app.copilot.items.at(-1)).toMatchObject({
      kind: "notice",
      tone: "error",
      text: "SWE-2.1 needs you to sign in. Pick another model or run `devin auth login`.",
    });
    expect(app.copilot.status).toBe("ready");
  });

  test("a model that says it isn't supported leaves the list for good, and another takes its place", async () => {
    const { app, storage } = await started();
    const names = () => app.copilot.modelChoices().map((c) => c.name);
    expect(names()).toContain("devin/SWE-2.1");
    expect(app.copilot.modelOption!.currentValue).toBe("swe-2-1-medium");
    await app.copilot.send("use the unsupported model");
    expect(app.copilot.items.at(-1)).toMatchObject({
      kind: "notice",
      tone: "error",
      text: "devin/SWE-2.1 isn't available, so it's gone from the list. Switched to devin/SWE-2 Flash: Retry sends your message again.",
    });
    expect(app.copilot.modelOption!.currentValue).toBe("swe-2-flash-medium");
    expect(names()).not.toContain("devin/SWE-2.1");
    expect(loadSettings(storage).unavailable).toEqual([modelKey("devin", "swe-2-1-medium")]);
  });

  test("a failed message can be sent again, with the model now chosen, in place of its error", async () => {
    const { app, backend } = await started();
    app.open("Start here.md");
    agentOf(backend).failNext = true;
    await app.copilot.send("hello there");
    const notice = app.copilot.items.at(-1)!;
    expect(notice).toMatchObject({ kind: "notice", tone: "error", text: expect.stringContaining("429") });
    expect(app.copilot.retries(notice.id)).toBe(true);

    await app.copilot.setOption("model", "swe-2-flash-medium");
    await app.copilot.retry();
    expect(app.copilot.items.map((i) => i.kind)).toEqual(["user", "thought", "agent"]);
    expect(app.copilot.items[2]).toMatchObject({ text: expect.stringContaining("You said: hello there") });
    expect(app.copilot.retries(notice.id)).toBe(false);
    const prompts = agentOf(backend).received.filter((m) => m.method === "session/prompt");
    expect(prompts).toHaveLength(2);
    // The note goes again, as it did the first time.
    const blocks = prompts[1].params!.prompt as { type: string; resource?: { uri: string } }[];
    expect(blocks.find((b) => b.type === "resource")?.resource?.uri).toBe("file:///mock/V/Start%20here.md");
  });

  test("a new chat or another message drops the offer to retry", async () => {
    const { app, backend } = await started();
    agentOf(backend).failNext = true;
    await app.copilot.send("first");
    const notice = app.copilot.items.at(-1)!;
    await app.copilot.send("second");
    expect(app.copilot.retries(notice.id)).toBe(false);
    agentOf(backend).failNext = true;
    await app.copilot.send("third");
    await app.copilot.newChat();
    expect(app.copilot.items).toEqual([]);
    await app.copilot.retry();
    expect(app.copilot.items).toEqual([]);
  });

  test("a reply under way is saved as it streams, and the chat reopens at launch", async () => {
    const { app, backend, storage } = await started();
    agentOf(backend).chunkMs = 200;
    const sent = app.copilot.send("tell me a story");
    const chatId = () => app.copilot.chatId;
    await until(() => !!chatId(), "the chat to start");
    type SavedItems = { items: { kind: string; text?: string }[] };
    const savedReply = async () => {
      const saved = JSON.parse(await backend.chatLoad(chatId()!)) as SavedItems;
      return saved.items.find((i) => i.kind === "agent")?.text ?? "";
    };
    let reply = "";
    await vi.waitFor(async () => {
      reply = await savedReply();
      expect(reply).not.toBe("");
    }, { timeout: 5000, interval: 50 });
    expect(app.copilot.status).toBe("busy");
    // Quit and relaunch mid-reply: the chat is back on screen.
    const again = new Orchid(backend, { storage });
    await again.openVault("/mock/V");
    await until(() => again.copilot?.chatId === chatId(), "the chat to reopen");
    expect(again.copilot!.items[0]).toMatchObject({ kind: "user", text: "tell me a story" });
    expect(again.copilot!.items.some((i) => i.kind === "agent" && i.text.length > 0)).toBe(true);
    app.copilot.cancel();
    await sent;
    // A fresh chat is what reopens after one (quitting saves what to reopen).
    await again.copilot!.newChat();
    await again.quit();
    const third = new Orchid(backend, { storage });
    await third.openVault("/mock/V");
    const thirdCopilot = await third.loadCopilot();
    await new Promise((r) => setTimeout(r, 50));
    expect(thirdCopilot.chatId).toBeNull();
  });

  test("a reply cut off by quitting carries on at the next launch, with no message shown", async () => {
    const { app, backend, storage } = await started();
    const first = agentOf(backend);
    first.slowMs = 2000;
    const sent = app.copilot.send("a slow one");
    await until(() => first.received.some((m) => m.method === "session/prompt"), "the message to reach the agent");
    const chatId = app.copilot.chatId!;
    const savedMeta = async () => (JSON.parse(await backend.chatLoad(chatId)) as { meta: { unfinished?: boolean } }).meta;
    // Quitting saves the chat as still answering.
    await app.copilot.flush();
    expect((await savedMeta()).unfinished).toBe(true);
    const again = new Orchid(backend, { storage });
    await again.openVault("/mock/V");
    await until(() => again.copilot?.chatId === chatId, "the chat to reopen");
    const agent = agentOf(backend);
    expect(agent).not.toBe(first);
    await until(() => agent.received.some((m) => m.method === "session/prompt"), "the reply to carry on");
    const prompt = JSON.stringify(agent.received.find((m) => m.method === "session/prompt")!.params);
    expect(prompt).toContain("Carry on from where you stopped");
    // In the chat's own session.
    expect(agent.received.some((m) => m.method === "session/load" && m.params?.sessionId === "mock-session")).toBe(true);
    await until(() => again.copilot?.status === "ready", "the reply to end");
    expect(again.copilot!.items.filter((i) => i.kind === "user").map((i) => (i as { text: string }).text)).toEqual(["a slow one"]);
    expect(again.copilot!.items.at(-1)).toMatchObject({ kind: "agent", text: expect.stringContaining("Carry on") });
    await again.copilot!.saved();
    expect((await savedMeta()).unfinished).toBeUndefined();
    // Done: the next launch leaves it be.
    const prompts = agent.received.filter((m) => m.method === "session/prompt").length;
    const third = new Orchid(backend, { storage });
    await third.openVault("/mock/V");
    await until(() => third.copilot?.chatId === chatId, "the chat to reopen");
    await new Promise((r) => setTimeout(r, 50));
    expect([...backend.agents.values()].reduce((n, a) => n + a.received.filter((m) => m.method === "session/prompt").length, 0)).toBe(prompts + 1);
    app.copilot.cancel();
    await sent;
  });

  test("new chats use saved defaults across tabs and launches", async () => {
    const { app, backend, storage } = await started();
    const tab = await app.loadCopilotFor("copilot:second");
    app.copilot.configure({ defaultModel: modelKey("devin", "swe-2-flash-medium"), defaultEffort: "high" });
    expect(app.copilot.modelOption?.currentValue).toBe("swe-2-1-medium");
    await tab.start();
    expect(tab.modelOption?.currentValue).toBe("swe-2-flash-medium");
    await tab.setOption("model", "swe-2-1-medium");
    await tab.setOption("effort", "low");
    const again = new Orchid(backend, { storage });
    await again.openVault("/mock/V");
    const chat = await again.loadCopilot();
    await chat.start();
    expect(chat.modelOption?.currentValue).toBe("swe-2-flash-medium");
    expect(chat.otherOptions[0]?.currentValue).toBe("high");
  });

  test("the chosen model is remembered for the agent", async () => {
    const { app, backend, storage } = await started();
    await app.copilot.setOption("model", "swe-2-flash-medium");
    expect(app.copilot.modelOption?.currentValue).toBe("swe-2-flash-medium");
    const again = new Orchid(backend, { storage });
    await again.openVault("/mock/V");
    const againCopilot = await again.loadCopilot();
    await againCopilot.start();
    expect(againCopilot.modelOption?.currentValue).toBe("swe-2-flash-medium");
  });

  test("the model list has every agent's models, asked for once when it opens", async () => {
    const { app, backend } = await started();
    await app.copilot.surveyModels();
    expect(backend.agentCommands.slice(1)).toEqual([["opencode", "acp"], ["command-code", "acp"], ["agy", "acp"], ["codex-acp"], ["claude-agent-acp"], ["other-acp"]]);
    // Each was stopped once it said.
    expect(backend.agents.size).toBe(1);
    expect(app.copilot.modelChoices().map((c) => c.name)).toEqual(["agy/Big 2", "Big Pickle", "claude/Big 2", "cmd/Big 2", "codex/Big 2", "devin/SWE-2 Flash", "devin/SWE-2.1", "other/Big 2"]);
    await app.copilot.surveyModels();
    expect(backend.agentCommands).toHaveLength(7);
  });

  test("an agent that isn't signed in is listed as such, and picking it says how to sign in", async () => {
    const { app, backend } = await started();
    backend.signedOutPrograms.add("command-code");
    await app.copilot.surveyModels();
    const entry = app.copilot.modelChoices().find((c) => c.name === "Command Code (not signed in)");
    expect(entry).toBeDefined();
    expect(app.copilot.modelChoices().some((c) => c.name.startsWith("cmd/"))).toBe(false);
    await app.copilot.chooseModel(entry!.value);
    await until(() => app.copilot.status === "error", "the error");
    expect(app.copilot.error?.title).toBe("Sign in to Command Code");
    expect(app.copilot.error?.hint).toContain("cmd login");
    // Signed in, it lists its models instead.
    backend.signedOutPrograms.delete("command-code");
    await app.copilot.chooseModel(entry!.value);
    expect(app.copilot.status).toBe("ready");
    expect(app.copilot.modelChoices().some((c) => c.name === "Command Code (not signed in)")).toBe(false);
    expect(app.copilot.modelChoices().some((c) => c.name === "cmd/Big 2")).toBe(true);
  });

  test("picking another agent's model switches to it and the chat carries on", async () => {
    const { app, backend, storage } = await started();
    await app.copilot.surveyModels();
    await app.copilot.send("first question");
    const big = app.copilot.modelChoices().find((c) => c.name === "other/Big 2")!;
    await app.copilot.chooseModel(big.value);
    expect(backend.agentCommands.at(-1)).toEqual(["other-acp"]);
    expect(app.copilot.status).toBe("ready");
    expect(app.copilot.modelPicker?.currentValue).toBe(big.value);
    expect(app.copilot.items.some((i) => i.kind === "user" && i.text === "first question")).toBe(true);
    await app.copilot.send("second question");
    // The new agent hears what was said before.
    const prompt = agentOf(backend).received.find((m) => m.method === "session/prompt")!;
    expect(JSON.stringify(prompt.params)).toContain("first question");
    // And it's the agent next time.
    const again = new Orchid(backend, { storage });
    await again.openVault("/mock/V");
    const againCopilot = await again.loadCopilot();
    await againCopilot.start();
    expect(backend.agentCommands.at(-1)).toEqual(["other-acp"]);
    expect(againCopilot.modelOption?.currentValue).toBe("big");
  });

  test("a provider turned off is not asked for its models, nor listed; on again, it is", async () => {
    const { app, backend } = await started();
    app.copilot.setProvider("claude", false);
    await app.copilot.surveyModels();
    const listed = () => app.copilot.modelChoices().some((c) => c.name === "claude/Big 2");
    expect(backend.agentCommands).not.toContainEqual(["claude-agent-acp"]);
    expect(listed()).toBe(false);
    app.copilot.setProvider("claude", true);
    await app.copilot.surveyModels();
    expect(listed()).toBe(true);
  });

  test("turning off the provider in use moves the chat to another, and on again it's the default still", async () => {
    const { app, backend } = await started();
    await app.copilot.surveyModels();
    const big = app.copilot.modelChoices().find((c) => c.name === "other/Big 2")!;
    app.copilot.configure({ defaultModel: big.value });
    await app.copilot.chooseModel(big.value);
    await app.copilot.send("first question");
    app.copilot.setProvider("other", false);
    await until(() => app.copilot.status === "ready" && app.copilot.modelOption?.currentValue === "swe-2-1-medium", "Devin");
    expect(backend.agents.size).toBe(1);
    expect(backend.agentCommands.at(-1)![0]).toBe("devin");
    expect(app.copilot.defaultModel).toBeUndefined();
    expect(app.copilot.items.some((i) => i.kind === "user" && i.text === "first question")).toBe(true);
    await app.copilot.send("second question");
    expect(JSON.stringify(sentBy(backend).at(-1))).toContain("first question");
    app.copilot.setProvider("other", true);
    expect(app.copilot.defaultModel).toBe(big.value);
  });

  test("turned off mid-reply, the provider finishes it, and a waiting message goes to the next", async () => {
    const { app, backend } = await started();
    await app.copilot.surveyModels();
    await app.copilot.chooseModel(app.copilot.modelChoices().find((c) => c.name === "other/Big 2")!.value);
    const other = agentOf(backend);
    const sent = app.copilot.send("first question");
    app.copilot.setProvider("other", false);
    void app.copilot.send("second question");
    expect(app.copilot.status).toBe("busy");
    await sent;
    await until(() => app.copilot.status === "ready" && !app.copilot.queued && agentOf(backend) !== other, "the second reply");
    const prompts = (agent: typeof other) => agent.received.filter((m) => m.method === "session/prompt").length;
    expect(prompts(other)).toBe(1);
    expect(prompts(agentOf(backend))).toBe(1);
    expect(app.copilot.items.filter((i) => i.kind === "agent")).toHaveLength(2);
  });

  test("the last provider on can't be turned off", async () => {
    const { app } = await started();
    for (const { id } of app.copilot.providers) if (id !== "devin") app.copilot.setProvider(id, false);
    app.copilot.setProvider("devin", false);
    expect(app.copilot.providers.filter((p) => p.on).map((p) => p.id)).toEqual(["devin"]);
    expect(app.copilot.status).toBe("ready");
  });

  test("an agent that can't start can be swapped for another from the model list", async () => {
    const { app, backend } = await started();
    await app.copilot.surveyModels();
    backend.missingPrograms.add("other-acp");
    await app.copilot.chooseModel(app.copilot.modelChoices().find((c) => c.name === "other/Big 2")!.value);
    await until(() => app.copilot.status === "error", "the error");
    const swe = app.copilot.modelChoices().find((c) => c.name === "devin/SWE-2.1")!;
    expect(app.copilot.modelPicker?.options).toContainEqual(swe);
    await app.copilot.chooseModel(swe.value);
    expect(app.copilot.status).toBe("ready");
    expect(backend.agentCommands.at(-1)?.[0]).toBe("devin");
  });

  test("New chat starts a fresh session on the same agent", async () => {
    const { app, backend } = await started();
    await app.copilot.send("hello");
    await app.copilot.newChat();
    expect(app.copilot.items).toEqual([]);
    expect(app.copilot.status).toBe("ready");
    expect(backend.agentCommands).toHaveLength(1);
    expect(agentOf(backend).received.filter((m) => m.method === "session/new")).toHaveLength(2);
  });

  test("an agent that isn't installed says how to install it", async () => {
    const { app, backend } = await openApp({});
    backend.missingPrograms.add("devin");
    await app.copilot.start();
    expect(app.copilot.status).toBe("error");
    expect(app.copilot.error).toMatchObject({ title: "Devin isn't installed", hint: "Install it with `curl -fsSL https://cli.devin.ai/install.sh | bash`" });
  });

  test("a crash shows what the agent printed, with the login command when it is about signing in", async () => {
    const { app, backend } = await started();
    const [id] = [...backend.agents.keys()];
    backend.crashAgent(id, "Error: not authenticated, please log in");
    await until(() => app.copilot.status === "error", "the error");
    expect(app.copilot.error).toMatchObject({
      title: "Devin stopped",
      detail: "Error: not authenticated, please log in",
      hint: "Run `devin auth login` in Terminal, then try again.",
    });
    await app.copilot.restart();
    expect(app.copilot.status).toBe("ready");
    expect(app.copilot.error).toBeNull();
  });

  test("closing the vault stops the agent", async () => {
    const { app, backend } = await started();
    expect(backend.agents.size).toBe(1);
    await app.closeVault();
    expect(backend.agents.size).toBe(0);
    expect(app.copilot.status).toBe("off");
  });

  test("each chat is saved as it goes, under the notes it was about", async () => {
    const { app, backend } = await started();
    app.open("Start here.md");
    await app.copilot.send("What is this note about?\nSecond line");
    await app.copilot.saved();
    expect(app.copilot.chats).toHaveLength(1);
    const [meta] = app.copilot.chats;
    expect(meta).toMatchObject({ title: "What is this note about?", notes: ["Start here.md"], agent: "devin", sessionId: "mock-session" });
    expect(app.copilot.chatId).toBe(meta.id);
    const saved = JSON.parse(backend.chats.get("/mock/V")!.get(meta.id)!) as { items: { kind: string }[] };
    expect(saved.items.map((i) => i.kind)).toEqual(["user", "thought", "agent"]);
    app.open("Other.md");
    await app.copilot.send("and this one?");
    await app.copilot.saved();
    expect(app.copilot.chats).toHaveLength(1);
    expect(app.copilot.chats[0].notes).toEqual(["Start here.md", "Other.md"]);
    // A new chat is a new entry; both are there after a relaunch.
    await app.copilot.newChat();
    expect(app.copilot.chatId).toBeNull();
    await app.copilot.send("fresh start");
    await app.copilot.saved();
    expect(app.copilot.chats.map((c) => c.title)).toEqual(["fresh start", "What is this note about?"]);
    const again = new Orchid(backend, { storage: undefined, pdfText: async () => "" });
    await again.start();
    const againCopilot = await again.loadCopilot();
    await until(() => againCopilot.chats.length === 2, "the saved chats");
  });

  test("a saved chat reopens; the agent picks up its own session", async () => {
    const { app, backend } = await started();
    app.open("Start here.md");
    await app.copilot.send("first chat");
    const first = app.copilot.chatId!;
    await app.copilot.newChat();
    await app.copilot.send("second chat");
    await app.copilot.openChat(first);
    expect(app.copilot.chatId).toBe(first);
    expect(app.copilot.items[0]).toMatchObject({ kind: "user", text: "first chat" });
    expect(app.copilot.items.at(-1)).toMatchObject({ kind: "agent", text: expect.stringContaining("You said: first chat") });
    // Reopened at once, not when the next message is sent.
    await until(() => agentOf(backend).received.some((m) => m.method === "session/load"), "the session reopened");
    await app.copilot.send("more on the first");
    expect(agentOf(backend).received.filter((m) => m.method === "session/load")).toHaveLength(1);
    const load = agentOf(backend).received.find((m) => m.method === "session/load");
    expect(load?.params).toMatchObject({ sessionId: "mock-session", cwd: "/mock/V" });
    const prompt = agentOf(backend).received.filter((m) => m.method === "session/prompt").at(-1)!;
    expect(prompt.params).toMatchObject({ sessionId: "mock-session" });
    // The agent's replay of the old chat isn't added again.
    expect(app.copilot.items.filter((i) => i.kind === "user").map((i) => (i as { text: string }).text)).toEqual(["first chat", "more on the first"]);
    await app.copilot.saved();
    expect(app.copilot.chats.map((c) => c.title)).toEqual(["first chat", "second chat"]);
  });

  test("an agent that can't reopen it starts afresh with a recap of the chat", async () => {
    const { app, backend } = await started();
    await app.copilot.send("remember the number 42");
    const id = app.copilot.chatId!;
    await app.copilot.newChat();
    agentOf(backend).forgets = true;
    await app.copilot.openChat(id);
    await app.copilot.send("what was the number?");
    const prompt = agentOf(backend).received.filter((m) => m.method === "session/prompt").at(-1)!.params!.prompt as { type: string; text?: string }[];
    expect(prompt[0].text).toContain("User: remember the number 42");
    expect(prompt[0].text).toContain("Assistant: Done.");
    expect(prompt[1]).toEqual({ type: "text", text: "what was the number?" });
    await app.copilot.saved();
    expect(app.copilot.chats).toHaveLength(1);
  });

  test("deleting a chat drops it; renaming a note keeps its chats", async () => {
    const { app, backend } = await started();
    app.open("Start here.md");
    await app.copilot.send("about start");
    const id = app.copilot.chatId!;
    await app.rename("Start here.md", "Begin.md");
    await app.copilot.saved();
    expect(app.copilot.chats[0].notes).toEqual(["Begin.md"]);
    expect(JSON.parse(backend.chats.get("/mock/V")!.get(id)!).meta.notes).toEqual(["Begin.md"]);
    await app.copilot.deleteChat(id);
    expect(app.copilot.chats).toEqual([]);
    expect(app.copilot.chatId).toBeNull();
    expect(app.copilot.items).toEqual([]);
    expect(backend.chats.get("/mock/V")!.size).toBe(0);
  });

  test("a message sent while the agent works waits, then goes when the reply ends", async () => {
    const { app, backend } = await started();
    agentOf(backend).chunkMs = 5;
    const first = app.copilot.send("first");
    app.copilot.draft = "second";
    await app.copilot.send();
    app.copilot.draft = "third";
    await app.copilot.send();
    expect(app.copilot.draft).toBe("");
    expect(app.copilot.queued?.message).toBe("second\n\nthird");
    expect(app.copilot.items.filter((i) => i.kind === "user")).toHaveLength(1);
    await first;
    await until(() => app.copilot.status === "ready" && app.copilot.items.filter((i) => i.kind === "user").length === 2, "the waiting message");
    expect(app.copilot.queued).toBeNull();
    expect(app.copilot.items.filter((i) => i.kind === "user").map((i) => (i as { text: string }).text)).toEqual(["first", "second\n\nthird"]);
  });

  test("stopping hands a waiting message back to the message box", async () => {
    const { app } = await started();
    const sent = app.copilot.send("something slow");
    await until(() => app.copilot.items.some((i) => i.kind === "thought"), "thinking");
    await app.copilot.send("then this");
    app.copilot.draft = "half typed";
    app.copilot.cancel();
    await sent;
    expect(app.copilot.queued).toBeNull();
    expect(app.copilot.draft).toBe("then this\n\nhalf typed");
  });

  test("asking again puts back what the turn's shell commands changed too, and trashes files they made", async () => {
    const { app, backend } = await started();
    app.open("Start here.md");
    const was = (await backend.readNote("Start here.md")).text;
    await app.copilot.send("shell it");
    await until(() => app.copilot.items.some((i) => i.kind === "user" && !!i.changed));
    expect((await backend.readNote("Start here.md")).text).toContain("Added by a script.");
    expect(await backend.readNote("made by script.md")).toBeTruthy();
    const user = app.copilot.items.find((i) => i.kind === "user")!;
    // Asked first, naming the files: no leaves all as it is.
    const [asked] = await Promise.all([answerConfirm(app, false), app.copilot.edit(user.id)]);
    expect(asked).toContain("made by script.md");
    expect(app.copilot.editing).toBeNull();
    expect((await backend.readNote("Start here.md")).text).toContain("Added by a script.");
    await Promise.all([answerConfirm(app, true), app.copilot.edit(user.id)]);
    app.copilot.draft = "just answer";
    await app.copilot.submit();
    expect((await backend.readNote("Start here.md")).text).toBe(was);
    await expect(backend.readNote("made by script.md")).rejects.toBeTruthy();
  });

  test("an edited message replaces it and what followed, in a fresh session with a recap of what came before", async () => {
    const { app, backend } = await started();
    await app.copilot.send("one");
    await app.copilot.send("two");
    const [, second] = app.copilot.items.filter((i) => i.kind === "user");
    app.copilot.draft = "unsent";
    await app.copilot.edit(second.id);
    expect(app.copilot.draft).toBe("two");
    app.copilot.cancelEdit();
    expect(app.copilot.editing).toBeNull();
    expect(app.copilot.draft).toBe("unsent");
    await app.copilot.edit(second.id);
    app.copilot.draft = "two, better";
    await app.copilot.submit();
    expect(app.copilot.draft).toBe("unsent");
    expect(app.copilot.editing).toBeNull();
    expect(app.copilot.items.filter((i) => i.kind === "user").map((i) => (i as { text: string }).text)).toEqual(["one", "two, better"]);
    const prompts = agentOf(backend).received.filter((m) => m.method === "session/prompt");
    const last = prompts.at(-1)!.params!;
    expect(last.sessionId).not.toBe(prompts[0].params!.sessionId);
    const blocks = last.prompt as { text?: string }[];
    expect(blocks[0].text).toContain("User: one");
    expect(blocks[0].text).not.toContain("User: two");
    expect(blocks[1].text).toBe("two, better");
    // The next message carries on in that session.
    await app.copilot.send("three");
    expect(agentOf(backend).received.filter((m) => m.method === "session/prompt").at(-1)!.params!.sessionId).toBe(last.sessionId);
  });

  test("Retry on a reply asks its message again, in place of the reply and what followed", async () => {
    const { app, backend } = await started();
    await app.copilot.send("one");
    await app.copilot.send("two");
    await app.copilot.send("three");
    const second = app.copilot.items.filter((i) => i.kind === "agent")[1];
    await app.copilot.regenerate(second.id);
    const users = app.copilot.items.flatMap((i) => (i.kind === "user" ? [i.text] : []));
    expect(users).toEqual(["one", "two"]);
    expect(app.copilot.items.at(-1)).toMatchObject({ kind: "agent" });
    const prompts = agentOf(backend).received.filter((m) => m.method === "session/prompt");
    expect(prompts).toHaveLength(4);
    const last = prompts.at(-1)!.params!;
    expect(last.sessionId).not.toBe(prompts[0].params!.sessionId);
    const blocks = last.prompt as { text?: string }[];
    expect(blocks[0].text).toContain("User: one");
    expect(blocks[0].text).not.toContain("User: two");
    expect(blocks[1].text).toBe("two");
  });

  test("Retry sends the message exactly as it first went, with the note it was about", async () => {
    const { app, backend } = await started();
    app.open("Start here.md");
    await app.copilot.send("what is this?");
    const reply = app.copilot.items.filter((i) => i.kind === "agent").at(-1)!;
    app.open("Other.md");
    await app.copilot.regenerate(reply.id);
    const prompts = agentOf(backend).received.filter((m) => m.method === "session/prompt");
    const [first, again] = prompts.map((p) => JSON.stringify((p.params!.prompt as { text?: string }[]).filter((b) => !b.text?.startsWith("(This continues"))));
    expect(again).toBe(first);
  });

  test("a turn's edits can be undone, unless the file changed since", async () => {
    const { app, backend } = await started();
    app.open("Start here.md");
    await app.copilot.send("edit this note");
    await app.copilot.undoLast();
    expect((await backend.readNote("Start here.md")).text).toBe("# Start\n");
    // The chat is cut back to before the message: only the notice is left.
    expect(app.copilot.items).toMatchObject([{ kind: "notice", tone: "info", text: "Undid the changes to 1 file." }]);

    await app.copilot.send("edit this note again");
    backend.externalWrite("Start here.md", "changed by hand\n");
    await app.copilot.undoLast();
    expect((await backend.readNote("Start here.md")).text).toBe("changed by hand\n");
    expect(app.copilot.items.at(-1)).toMatchObject({ kind: "notice", tone: "error", text: expect.stringContaining("“Start here.md” changed since") });
  });

  test("undone while its checkpoint is still closing, a turn's edits go back from the checkpoint", async () => {
    const { app, backend } = await started();
    app.open("Start here.md");
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const close = backend.checkpointClose.bind(backend);
    let closing = false;
    vi.spyOn(backend, "checkpointClose").mockImplementation(async (key) => {
      // Reformatted after the agent's edit: its diff no longer matches.
      backend.externalWrite("Start here.md", `${(await backend.readNote("Start here.md")).text}\n`);
      closing = true;
      await held;
      return close(key);
    });
    const reply = app.copilot.send("edit this note");
    await until(() => closing, "the turn to start closing its checkpoint");
    app.copilot.status = "ready"; // as if the reply had ended on screen
    const undo = app.copilot.undoLast();
    release();
    await Promise.all([undo, reply]);
    expect((await backend.readNote("Start here.md")).text).toBe("# Start\n");
  });

  test("undoing a turn leaves the user's edits to another note alone", async () => {
    const { app, backend } = await started();
    agentOf(backend).slowMs = 100;
    app.open("Start here.md");
    const reply = app.copilot.send("slow, then edit this note");
    await until(() => agentOf(backend).received.some((m) => m.method === "session/prompt"), "the message to reach the agent");
    await backend.writeNote("Other.md", "edited by the user\n", (await backend.readNote("Other.md")).hash);
    await reply;
    await app.copilot.undoLast();
    expect((await backend.readNote("Start here.md")).text).toBe("# Start\n");
    expect((await backend.readNote("Other.md")).text).toBe("edited by the user\n");
  });

  test("undoing a turn leaves the user's edits to an open note alone", async () => {
    const { app, backend } = await started();
    agentOf(backend).slowMs = 100;
    app.open("Other.md");
    await app.docs.get("Other.md").load();
    app.open("Start here.md");
    const reply = app.copilot.send("slow, then edit this note");
    await until(() => agentOf(backend).received.some((m) => m.method === "session/prompt"), "the message to reach the agent");
    app.docs.edit("Other.md", () => "typed by the user\n");
    await reply;
    await app.copilot.undoLast();
    expect((await backend.readNote("Start here.md")).text).toBe("# Start\n");
    expect((await backend.readNote("Other.md")).text).toBe("typed by the user\n");
  });

  test("/undo undoes the latest turn's edits, then the turn before", async () => {
    const { app, backend } = await started();
    app.open("Start here.md");
    expect(await app.copilot.undoLast()).toBe(false);
    await app.copilot.send("edit this note");
    const first = (await backend.readNote("Start here.md")).text;
    await app.copilot.send("edit this note again");
    expect(await app.copilot.undoLast()).toBe(true);
    expect((await backend.readNote("Start here.md")).text).toBe(first);
    expect(app.copilot.items.filter((i) => i.kind === "user").map((i) => i.kind === "user" && i.text)).toEqual(["edit this note"]);
    expect(await app.copilot.undoLast()).toBe(true);
    expect(app.copilot.items.some((i) => i.kind === "user" || i.kind === "agent")).toBe(false);
    expect((await backend.readNote("Start here.md")).text).toBe("# Start\n");
    expect(await app.copilot.undoLast()).toBe(false);
  });

  test("the agent's name for the chat, and its context use, are shown", async () => {
    const { app } = await started();
    await app.copilot.send("please name me");
    await app.copilot.saved();
    expect(app.copilot.chats[0].title).toBe("A chat the agent named");
    expect(app.copilot.usage).toEqual({ used: 12_000, size: 128_000 });
    await app.copilot.newChat();
    expect(app.copilot.usage).toBeNull();
  });

  test("a reopened chat shows the context it had", async () => {
    const { app } = await started();
    await app.copilot.send("first chat");
    const first = app.copilot.chatId!;
    await app.copilot.saved();
    await app.copilot.newChat();
    expect(app.copilot.usage).toBeNull();
    await app.copilot.openChat(first);
    expect(app.copilot.usage).toEqual({ used: 12_000, size: 128_000 });
  });

  test("a reply that ends while the copilot is hidden is marked", async () => {
    const { app } = await started();
    app.copilotPlace.show();
    await app.copilot.send("seen");
    expect(app.copilot.unseen).toBe(false);
    app.copilotPlace.hide();
    await app.copilot.send("unseen");
    expect(app.copilot.unseen).toBe(true);
  });

  describe("one chat stays on screen", () => {
    const promptTexts = (backend: Awaited<ReturnType<typeof openApp>>["backend"]) =>
      agentOf(backend).received.filter((m) => m.method === "session/prompt").map((m) => (m.params!.prompt as { text?: string }[]).map((b) => b.text ?? "").join("\n"));

    test("opening other files keeps the chat, its title and the unsent message; only New chat changes it", async () => {
      const { app } = await started();
      app.open("Start here.md");
      expect(app.copilot.title).toBeNull();
      await app.copilot.send("about start");
      const chat = app.copilot.chatId!;
      expect(app.copilot.title).toBe(app.copilot.chats.find((c) => c.id === chat)!.title);
      app.copilot.draft = "half written";
      app.open("Other.md");
      expect(app.copilot.chatId).toBe(chat);
      expect(app.copilot.draft).toBe("half written");
      await app.copilot.newChat();
      expect(app.copilot.chatId).toBeNull();
      expect(app.copilot.title).toBeNull();
    });

    test("text selected in a note goes as a card, and its reply is offered in its place", async () => {
      const { app, backend } = await started();
      app.copilot.addSnippet({ path: "Start here.md", from: 1, to: 1, language: "", code: "Start", selection: { from: 2, to: 7 } });
      app.copilot.draft = "shorter";
      await app.copilot.send();
      const prompt = promptTexts(backend)[0];
      expect(prompt).toContain("the text I selected at lines 1–1 of “Start here.md”");
      expect(prompt).toContain("answer with only the new text");
      const [asked] = app.copilot.items.filter((i) => i.kind === "user");
      expect(app.copilot.sentSelection(asked.id)).toMatchObject({ code: "Start", selection: { from: 2, to: 7 } });
      await app.copilot.send("another");
      const second = app.copilot.items.filter((i) => i.kind === "user").at(-1)!;
      expect(app.copilot.sentSelection(second.id)).toBeNull();
    });
  });

  test("calling start() while newChat() is opening a session does not spawn a second agent", async () => {
    const { app, backend } = await started();
    expect(backend.agentCommands).toHaveLength(1);
    const fresh = app.copilot.newChat();
    const again = app.copilot.start();
    await Promise.all([fresh, again]);
    expect(backend.agentCommands).toHaveLength(1);
    expect(app.copilot.status).toBe("ready");
    expect(app.copilot.items.filter((i) => i.kind === "notice")).toEqual([]);
  });

  const long = (word: string) => Array.from({ length: 12 }, (_, i) => `${word} line ${i}`).join("\n");

  test("pasted text goes with the message in full, shown on it as pasted text, and comes back to edit", async () => {
    const { app, backend } = await started();
    app.copilot.paste(long("first"));
    app.copilot.paste(long("second"));
    expect(app.copilot.snippets).toHaveLength(2);
    app.copilot.draft = "why?";
    await app.copilot.submit();
    expect(app.copilot.snippets).toEqual([]);
    const user = app.copilot.items.find((i) => i.kind === "user")!;
    expect(user).toMatchObject({ text: "why?", pasted: [long("first"), long("second")], context: [] });
    const sent = agentOf(backend).received.filter((m) => m.method === "session/prompt").at(-1)!.params!.prompt as { text?: string }[];
    const words = sent.map((b) => b.text).join("\n");
    expect(words).toContain(`\`\`\`\`\n${long("first")}\n\`\`\`\``);
    expect(words).toContain(long("second"));
    await until(() => app.copilot.status === "ready");
    await app.copilot.edit(user.id);
    expect(app.copilot.draft).toBe("why?");
    expect(app.copilot.snippets.map((s) => s.code)).toEqual([long("first"), long("second")]);
  });

  test("a cell and selected text sent with a message are kept on it", async () => {
    const { app } = await started();
    app.copilot.addSnippet({ path: "Notebook.md", from: 2, to: 4, language: "python", code: "x = 1", cell: 2 });
    app.copilot.addSnippet({ path: "Start here.md", from: 1, to: 2, language: "", code: "two\n  lines", selection: { from: 0, to: 11 } });
    app.copilot.draft = "explain code";
    await app.copilot.submit();
    expect(app.copilot.items.find((i) => i.kind === "user")).toMatchObject({
      blocks: [
        { path: "Notebook.md", from: 2, to: 4, cell: 2 },
        { path: "Start here.md", from: 1, to: 2, quote: "two lines" },
      ],
    });
  });

  test("pasted text can be sent alone, and put back in the box as typing", async () => {
    const { app } = await started();
    app.copilot.draft = "look:";
    app.copilot.paste(long("a"));
    app.copilot.unfold(app.copilot.snippets[0]);
    expect(app.copilot.snippets).toEqual([]);
    expect(app.copilot.draft).toBe(`look:\n${long("a")}`);
    app.copilot.draft = "";
    app.copilot.paste(long("b"));
    await app.copilot.submit();
    expect(app.copilot.items.find((i) => i.kind === "user")).toMatchObject({ text: "", pasted: [long("b")] });
    expect(app.copilot.chats[0].title).toContain("b line 0");
  });
});
