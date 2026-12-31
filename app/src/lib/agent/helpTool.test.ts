import { describe, expect, test } from "vitest";
import { COMMANDS } from "../appCommands";
import { orchidPrimer } from "../state/copilotHelpers";
import copilotTools from "../../../src-tauri/src/copilot_tools.rs?raw";
import { helpTool, TOPICS } from "./helpTool";

const commands = () => COMMANDS;

describe("orchid_help", () => {
  test("a topic gives only its text, with its commands' shortcuts as they are now", () => {
    const { text } = helpTool({ commands: () => [{ title: "Run file", shortcut: "⌃⌘R" }, { title: "Settings", shortcut: "⌘," }] }, { topic: "Lean" });
    expect(text).toContain("In English");
    expect(text).toContain("- Run file: ⌃⌘R");
    expect(text).not.toContain("Settings");
    expect(text).not.toContain("## pdfs");
  });

  test("no topic, or one it doesn't have, gives the whole guide", () => {
    const whole = helpTool({ commands }, {}).text;
    for (const topic of TOPICS.keys()) expect(whole).toContain(`## ${topic}\n`);
    expect(helpTool({ commands }, { topic: "quantum" }).text).toBe(whole);
  });

  test("the guide names only commands Orchid has", () => {
    const titles = new Set(COMMANDS.map((c) => c.title));
    const named = [...TOPICS.values()].flatMap((text) => [...text.matchAll(/\*\*(.+?)\*\*/g)].map((m) => m[1]));
    expect(named.length).toBeGreaterThan(50);
    expect(named.filter((name) => !titles.has(name))).toEqual([]);
  });

  test("the tool's description lists every topic", () => {
    for (const topic of TOPICS.keys()) expect(copilotTools).toContain(`"${topic}"`);
  });

  test("the instructions name every tool, and stay short", () => {
    const primer = orchidPrimer(true);
    const tools = [...copilotTools.matchAll(/^ {8}name: "(\w+)"/gm)].map((m) => m[1]);
    expect(tools.length).toBeGreaterThan(10);
    for (const tool of tools) expect(primer).toContain(`\`${tool}\``);
    expect(primer.length).toBeLessThan(5_600);
    expect(orchidPrimer(false)).not.toContain("orchid_help");
  });

  test("an agent that keeps tools' schemas in files is given them", () => {
    const primer = orchidPrimer(true, "", true);
    expect(primer).toContain('"name":"search_vault"');
    expect(primer.length).toBeLessThan(11_500);
    expect(orchidPrimer(true)).not.toContain('"name":"search_vault"');
    expect(orchidPrimer(false, "", true)).not.toContain('"name":"search_vault"');
  });
});
