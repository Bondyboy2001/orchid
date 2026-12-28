import { flushSync, mount, unmount } from "svelte";
import { afterEach, describe, expect, it } from "vitest";
import OutlineTree from "./OutlineTree.svelte";

let view: ReturnType<typeof mount> | null = null;

afterEach(() => {
  if (view) unmount(view);
  view = null;
});

describe("OutlineTree", () => {
  it("highlights the clicked one of several bookmarks on the page showing", { timeout: 30_000 }, () => {
    const entries = [
      { level: 1, text: "Contents", at: 1 },
      { level: 1, text: "Who Is This Book For?", at: 2 },
      { level: 1, text: "What Can You Expect to Learn?", at: 2 },
      { level: 1, text: "Online Resources", at: 3 },
    ];
    view = mount(OutlineTree, { target: document.body, props: { path: "book.pdf", entries, here: 2, onchoose: () => {} } });
    flushSync();
    const current = () => document.querySelector("li.here")?.textContent?.trim();
    expect(current()).toBe("What Can You Expect to Learn?");
    const who = [...document.querySelectorAll<HTMLButtonElement>("button.heading")].find((b) => b.textContent?.trim() === "Who Is This Book For?")!;
    who.click();
    flushSync();
    expect(current()).toBe("Who Is This Book For?");
  });
});
