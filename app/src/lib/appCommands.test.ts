import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { COMMANDS, DEFAULT_SHORTCUTS } from "./appCommands";
import { accelerator } from "./state/hotkeys.svelte";

test("command ids are used once, and no two commands share a shortcut", () => {
  for (const list of [COMMANDS.map((c) => c.id), COMMANDS.flatMap((c) => c.shortcut ?? [])]) {
    expect(new Set(list).size).toBe(list.length);
  }
});

test("the native menu's items are commands, with the commands' shortcuts", () => {
  const menu = readFileSync("src-tauri/src/menu.rs", "utf8");
  const items = [...menu.matchAll(/\b(?:item|check)\(\s*"([^"]+)",\s*"[^"]*",\s*"((?:\\.|[^"])*)",?\s*\)/g)].map(([, id, keys]) => [id, keys.replace("\\\\", "\\")]);
  // `item(` and `check(` calls, all of them read.
  expect(items).toHaveLength([...menu.matchAll(/&(?:item|check)\(/g)].length);
  // macOS's names for a comma and the order of the modifiers don't matter.
  const keys = (shortcut: string) => shortcut.replace("Comma", ",").split("+").sort().join("+");
  for (const [id, shortcut] of items) {
    expect(Object.keys(DEFAULT_SHORTCUTS), id).toContain(id);
    expect(keys(shortcut), id).toBe(keys(accelerator(DEFAULT_SHORTCUTS[id] ?? "")));
  }
});
