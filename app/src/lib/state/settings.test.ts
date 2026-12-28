import { describe, expect, test } from "vitest";
import { memoryStorage } from "../test-utils";
import { DEFAULT_SETTINGS, isSwitch, Settings, validateSettings } from "./settings.svelte";

const memory = memoryStorage;
const now = new Date(2026, 2, 5);

describe("Settings", () => {
  test("a setting that's on or off is a switch; the rest aren't", () => {
    expect(["readableLineLength", "wrapCodeLines", "codeCompletion", "hoverPreview", "expandOutput", "rustWarnings"].every(isSwitch)).toBe(true);
    expect(["lineLength", "dailyFolder", "defaultView"].some(isSwitch)).toBe(false);
  });

  test("nothing saved, or nowhere to save, gives the defaults", () => {
    expect(Settings.load(memory(), "/v").values).toEqual(DEFAULT_SETTINGS);
    expect(Settings.load(null, "/v").values).toEqual(DEFAULT_SETTINGS);
  });

  test("saved per vault and normalised", () => {
    const storage = memory();
    const a = Settings.load(storage, "/a");
    expect(a.save({ ...DEFAULT_SETTINGS, dailyFolder: " Journal/Daily/ ", rustWarnings: false }, now)).toBeNull();
    expect(a.values.dailyFolder).toBe("Journal/Daily");
    expect(Settings.load(storage, "/a").values).toMatchObject({ dailyFolder: "Journal/Daily", rustWarnings: false });
    expect(Settings.load(storage, "/b").values).toEqual(DEFAULT_SETTINGS);
  });

  test("broken or partial saved data falls back to defaults", () => {
    const storage = memory();
    storage.setItem("orchid:settings:/a", "{nope");
    expect(Settings.load(storage, "/a").values).toEqual(DEFAULT_SETTINGS);
    storage.setItem("orchid:settings:/a", JSON.stringify({ dailyFolder: "D", dailyFormat: 7, extra: true }));
    expect(Settings.load(storage, "/a").values).toEqual({ ...DEFAULT_SETTINGS, dailyFolder: "D" });
  });

  test("readable line length is remembered", () => {
    const storage = memory();
    expect(Settings.load(storage, "/a").save({ ...DEFAULT_SETTINGS, readableLineLength: false }, now)).toBeNull();
    expect(Settings.load(storage, "/a").values.readableLineLength).toBe(false);
    storage.setItem("orchid:settings:/a", JSON.stringify({ readableLineLength: "no" }));
    expect(Settings.load(storage, "/a").values.readableLineLength).toBe(true);
  });

  test("the line length is remembered, kept between its narrowest and widest", () => {
    const storage = memory();
    expect(Settings.load(storage, "/a").save({ ...DEFAULT_SETTINGS, lineLength: 58 }, now)).toBeNull();
    expect(Settings.load(storage, "/a").values.lineLength).toBe(58);
    const s = Settings.load(storage, "/a");
    s.save({ ...DEFAULT_SETTINGS, lineLength: 500 }, now);
    expect(s.values.lineLength).toBe(64);
    storage.setItem("orchid:settings:/a", JSON.stringify({ lineLength: 3 }));
    expect(Settings.load(storage, "/a").values.lineLength).toBe(36);
    storage.setItem("orchid:settings:/a", JSON.stringify({ lineLength: "wide" }));
    expect(Settings.load(storage, "/a").values.lineLength).toBe(56);
  });

  test("the default view for new tabs is remembered; unknown views fall back to editing", () => {
    const storage = memory();
    expect(Settings.load(storage, "/a").save({ ...DEFAULT_SETTINGS, defaultView: "read" }, now)).toBeNull();
    expect(Settings.load(storage, "/a").values.defaultView).toBe("read");
    storage.setItem("orchid:settings:/a", JSON.stringify({ defaultView: "preview" }));
    expect(Settings.load(storage, "/a").values.defaultView).toBe("edit");
  });

  test("invalid values are refused and not saved", () => {
    const storage = memory();
    const s = Settings.load(storage, "/a");
    expect(s.save({ ...DEFAULT_SETTINGS, dailyFolder: "../out" }, now)).toMatch(/folder/i);
    expect(s.values).toEqual(DEFAULT_SETTINGS);
    expect(storage.data.size).toBe(0);
  });

  test("a storage failure is reported", () => {
    const s = Settings.load({ getItem: () => null, setItem: () => { throw new Error("full"); } }, "/a");
    expect(s.save({ ...DEFAULT_SETTINGS, dailyFolder: "D" }, now)).toMatch(/couldn.t be saved/i);
  });
});

describe("validateSettings", () => {
  const ok = (patch: Partial<typeof DEFAULT_SETTINGS>) => validateSettings({ ...DEFAULT_SETTINGS, ...patch }, now);
  test.each([
    [{ dailyFolder: "/abs" }, /daily notes folder/i],
    [{ dailyFolder: "a//b" }, /daily notes folder/i],
    [{ dailyFormat: "  " }, /format/i],
    [{ dailyFormat: "YYYY//DD" }, /format/i],
    [{ dailyFormat: "/YYYY" }, /format/i],
    [{ dailyFormat: "[..]/YYYY" }, /format/i],
    [{ dailyFolder: ".journal" }, /daily notes folder/i],
    [{ dailyFolder: "a\\b" }, /daily notes folder/i],
    [{ dailyFormat: "[.]YYYY" }, /format/i],
  ])("refuses %o", (patch, message) => {
    expect(ok(patch)).toMatch(message);
  });

  test("accepts sensible values", () => {
    expect(ok({})).toBeNull();
    expect(ok({ dailyFolder: "Journal", dailyFormat: "YYYY/MM/YYYY-MM-DD" })).toBeNull();
  });
});
