// What the search in Settings finds.
import { expect, test } from "vitest";
import { searchSettings } from "./settingsIndex";

const found = (query: string) => searchSettings(query).map(({ tab, rows }) => [tab.id, rows.map((r) => r.id)]);

test("a tab's name finds all its settings", () => {
  // Settings whose own names and other words don't say "appearance".
  const [[tab, rows], ...others] = found("appearance");
  expect(tab).toBe("appearance");
  expect(rows).toEqual(expect.arrayContaining(["theme", "zoom", "codeFont", "fileSize"]));
  expect(others).toEqual([]);
});

test("a setting's name finds it in any tab", () => {
  expect(found("readable")).toEqual([["editor", ["readableLineLength", "lineLength"]]]);
});

test("other words for a setting find it too", () => {
  expect(found("typeface")).toEqual([["appearance", ["interfaceFont", "fileFont", "codeFont"]]]);
  expect(found("monospace")).toEqual([["appearance", ["codeFont"]]]);
  expect(found("note font")).toEqual([["appearance", ["fileFont", "fileSize"]]]);
  expect(found("sidebar font")).toEqual([["appearance", ["interfaceFont", "interfaceSize"]]]);
  expect(found("bigger text")).toEqual([["appearance", ["fileSize"]]]);
  expect(found("width")).toEqual([["editor", ["readableLineLength", "lineLength"]]]);
  expect(found("narrow")).toEqual([["editor", ["lineLength"]]]);
});

test("every word must match; nothing matching finds nothing", () => {
  expect(found("line width")).toEqual([["editor", ["readableLineLength", "lineLength"]]]);
  expect(found("dark theme")).toEqual([["appearance", ["theme", "matchSystem", "darkTheme"]]]);
  expect(found("dark zebra")).toEqual([]);
  expect(found("zebra")).toEqual([]);
  expect(found("  ")).toEqual([]);
});
