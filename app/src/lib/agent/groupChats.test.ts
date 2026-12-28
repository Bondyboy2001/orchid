import { expect, test } from "vitest";
import { type ChatMeta, groupChats } from "./history";

const chat = (id: string, notes: string[], pinned = false): ChatMeta => ({ id, title: id, notes, agent: "", sessionId: null, created: 0, updated: 0, pinned });
const listed = (chats: ChatMeta[], current: string | null) =>
  groupChats(chats, current).map((g) => [g.key === "pinned" ? "pinned" : g.key.file, g.chats.map((c) => c.id).join("")]);

test("chats are grouped by file: pinned, the current file, the others by latest chat, then no file", () => {
  const chats = [chat("a", []), chat("b", ["x.pdf", "n.md"]), chat("c", ["n.md"]), chat("d", ["z.md"], true), chat("e", ["x.pdf"])];
  expect(listed(chats, "n.md")).toEqual([["pinned", "d"], ["n.md", "bc"], ["x.pdf", "e"], [null, "a"]]); // b is about both
  expect(listed(chats, "q.md")).toEqual([["pinned", "d"], ["x.pdf", "be"], ["n.md", "c"], [null, "a"]]);
});

test("a website open beside a file doesn't take its chat", () => {
  expect(listed([chat("a", ["video.url", "n.md"]), chat("b", ["video.url"])], null)).toEqual([["n.md", "a"], ["video.url", "b"]]);
  expect(listed([chat("a", ["n.md", "video.url"]), chat("b", ["video.url"])], "video.url")).toEqual([["video.url", "b"], ["n.md", "a"]]);
});
