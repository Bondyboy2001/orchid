import { expect, test, vi } from "vitest";
import type { UserItem } from "../agent/transcript";
import { openApp } from "../test-utils";

const setup = async (files: Record<string, string>) => {
  const env = await openApp(files);
  await env.app.copilot!.start();
  const agent = [...env.backend.agents.values()].at(-1)!;
  agent.chunkMs = 1;
  return { ...env, copilot: env.app.copilot!, agent };
};
const prompts = (agent: { received: { method?: string }[] }) => agent.received.filter((m) => m.method === "session/prompt");
const asked = (items: readonly { kind: string }[]) => items.find((i): i is UserItem => i.kind === "user")!;

test("a chat's undo leaves what the chat running behind it wrote", async () => {
  const { app, backend, copilot, agent } = await setup({ "A.md": "aaa\n", "B.md": "bbb\n" });
  app.open("A.md");
  agent.slowMs = 300;
  const first = copilot.send("slow disk"); // writes A.md straight to disk
  await vi.waitFor(() => expect(prompts(agent)).toHaveLength(1));
  await copilot.newChat();
  app.open("B.md");
  agent.slowMs = 700;
  const second = copilot.send("slow edit");
  await Promise.all([first, second]);
  await copilot.saved();
  const read = async (path: string) => (await backend.readNote(path)).text;
  const wrote = await read("A.md");
  expect(wrote).not.toBe("aaa\n");
  await vi.waitFor(() => expect(asked(copilot.items).changed).toEqual(["B.md"]));
  expect(await copilot.undoLast()).toBe(true);
  expect(await read("B.md")).toBe("bbb\n");
  expect(await read("A.md")).toBe(wrote);
}, 20_000);

test("one file of a turn can be put back, the chat and its other changes kept", async () => {
  const { app, backend, copilot } = await setup({ "A.md": "aaa\n" });
  app.open("A.md");
  await copilot.send("please shell this");
  await vi.waitFor(() => expect(asked(copilot.items).changed?.length).toBeGreaterThan(1));
  const user = asked(copilot.items);
  const others = user.changed!.filter((p) => p !== "A.md");
  expect(await copilot.undoFile(user.id, "A.md")).toBe(true);
  expect((await backend.readNote("A.md")).text).toBe("aaa\n");
  expect(asked(copilot.items).changed).toEqual(others);
  for (const path of others) await expect(backend.readNote(path)).resolves.toBeTruthy();
  // Not one of the turn's any more.
  expect(await copilot.undoFile(user.id, "A.md")).toBe(false);
}, 20_000);

test("a file left out stays out of the chat's messages until it is added back", async () => {
  const { app, copilot } = await setup({ "A.md": "aaa\n" });
  app.open("A.md");
  copilot.exclude("A.md");
  await copilot.send("one");
  await copilot.send("two");
  const sent = () => copilot.items.filter((i): i is UserItem => i.kind === "user").map((i) => i.context);
  expect(sent()).toEqual([[], []]);
  expect(copilot.openFiles.map(({ file, sent }) => [file.path, sent])).toEqual([["A.md", false]]);
  copilot.include("A.md");
  await copilot.send("three");
  expect(sent().at(-1)).toEqual(["A.md"]);
  copilot.exclude("A.md");
  await copilot.newChat();
  expect(copilot.excluded).toEqual([]);
}, 20_000);

test("a chat's name and pin are kept, on screen or not, and the agent can't rename it", async () => {
  const { backend, copilot } = await setup({ "A.md": "aaa\n" });
  await copilot.send("first question");
  const id = copilot.chatId!;
  await copilot.renameChat(id, "My name");
  await copilot.newChat();
  await copilot.pinChat(id, true);
  await copilot.saved();
  const meta = (JSON.parse(await backend.chatLoad(id)) as { meta: unknown }).meta;
  expect(meta).toMatchObject({ title: "My name", renamed: true, pinned: true });
  expect(copilot.chats.find((c) => c.id === id)).toMatchObject({ title: "My name", pinned: true });
}, 20_000);
