// The agents' `orchid_help` tool: how Orchid's features work, by topic, with
// the commands and their shortcuts as the user has them. It's read when asked
// for, so the chat's instructions need only say what there is.
import guide from "./orchidHelp.md?raw";
import type { ToolReply } from "./toolReply";

/** Each topic's text, in the guide's order. */
export const TOPICS: ReadonlyMap<string, string> = new Map(
  guide
    .split(/^## /m)
    .slice(1)
    .map((part) => {
      const end = part.indexOf("\n");
      return [part.slice(0, end).trim(), part.slice(end + 1).trim()];
    }),
);

export interface HelpToolDeps {
  /** Every command with its shortcut now ("" or none if it has none). */
  commands(): readonly { title: string; shortcut?: string }[];
}

/** Answer `orchid_help` with `args` (optional `topic`; one that isn't a
 *  topic gets the whole guide). */
export function helpTool(deps: HelpToolDeps, args: Record<string, unknown>): ToolReply {
  const asked = typeof args.topic === "string" ? args.topic.trim().toLowerCase() : "";
  const text = asked && TOPICS.get(asked);
  const shown = text ? [[asked, text]] : [...TOPICS];
  const body = shown.map(([topic, about]) => `## ${topic}\n${about}`).join("\n\n");
  const commands = deps
    .commands()
    .filter((c) => (text ? text.includes(`**${c.title}**`) : c.shortcut))
    .map((c) => `- ${c.title}${c.shortcut ? `: ${c.shortcut}` : ""}`);
  return {
    text: `${body}${commands.length ? `\n\n## Shortcuts now (any command also runs from the command palette)\n${commands.join("\n")}` : ""}`,
    isError: false,
  };
}
