// The chat as a list of items, built from the agent's session updates. Pure
// (no Svelte, no I/O): `applyUpdate` changes the list in place, so a long
// streamed reply costs one string append per chunk.
import { ORCHID_TOOLS } from "@orchid/shared/gen/orchidTools";
import { compactDiff, type Hunk } from "./diff";
import type { ContentBlock, PlanEntry, SessionUpdate, ToolCallContent, ToolCallFields, ToolKind, ToolStatus } from "./acp";

/** An edit to one file, as the chat shows it: the changed lines with a
 *  little context, not the file's whole text before and after. */
export interface FileDiff {
  path: string;
  hunks: Hunk[];
  added: number;
  removed: number;
}

/** A file as an edit tool left it: its whole text before (null: it was
 *  created) and after, kept so the turn's edits can be undone. */
export interface FileChange {
  path: string;
  before: string | null;
  after: string;
}

/** Tools of these kinds change a file. */
const CHANGES: ReadonlySet<ToolKind> = new Set(["edit", "delete", "move"]);
const changesFiles = (kind: ToolKind | undefined) => kind !== undefined && CHANGES.has(kind);

export interface ToolItem {
  kind: "tool";
  id: number;
  toolCallId: string;
  title: string;
  toolKind: ToolKind;
  status: ToolStatus;
  /** Absolute paths it works on. */
  locations: string[];
  /** What it said or printed (its diffs are in `diffs`). */
  content: ToolCallContent[];
  diffs: FileDiff[];
  /** The files it changed, whole (from its diffs). */
  changes?: FileChange[];
  /** The command for `execute` tools, when the agent says. */
  command: string | null;
}

/** A code block, notebook cell or selection sent with a message. */
export interface SentBlock {
  path: string;
  from: number;
  to: number;
  cell?: number;
  /** How the selected text starts, on one line, for a selection. */
  quote?: string;
}

/** A message the user sent. */
export interface UserItem {
  kind: "user";
  id: number;
  text: string;
  /** Files sent with it: the active note first, then those attached. */
  context: string[];
  /** The edits its turn made were undone: only in older saved
   *  chats, as undoing cuts the turn out of the chat. */
  undone?: boolean;
  /** The vault as it was when its turn began (a checkpoint's key), so
   *  everything the turn changed can be put back. */
  checkpoint?: string;
  /** The files its turn changed, as the checkpoint found when it ended. */
  changed?: string[];
  /** How long its turn took (ms). */
  took?: number;
  /** Long texts pasted into the box that went with it. */
  pasted?: string[];
  /** The code blocks, cells and selected text that went with it. */
  blocks?: SentBlock[];
  /** Error output attached via "Fix with Copilot", shown in a code block. */
  error?: string;
}

export type Item =
  | UserItem
  | { kind: "agent"; id: number; text: string }
  | { kind: "thought"; id: number; text: string }
  | ToolItem
  | { kind: "plan"; id: number; entries: PlanEntry[] }
  | { kind: "notice"; id: number; text: string; tone: "info" | "error" };

let nextId = 1;
/** A fresh item id (unique for the page's lifetime: keys for `#each`). */
export function itemId() {
  return nextId++;
}

/** The text of a content block as it should show in the chat. */
export function blockText(block: ContentBlock): string {
  switch (block.type) {
    case "text":
      return block.text;
    case "resource_link":
      return `[${block.name}](${block.uri})`;
    case "resource":
      return block.resource.text ?? "";
    case "image":
      return "";
  }
}

/** The shell command of a tool call, if its input names one. */
function commandOf(raw: unknown): string | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const c = r.command ?? r.cmd;
  if (typeof c === "string") return c;
  if (Array.isArray(c) && c.every((x) => typeof x === "string")) return c.join(" ");
  return null;
}

function findTool(items: Item[], toolCallId: string): ToolItem | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item.kind === "tool" && item.toolCallId === toolCallId) return item;
  }
  return null;
}

/** A tool's text output is kept (shown, saved) up to this long: a file the
 *  agent read whole can be a book's text, and the chat has the file's link. */
const OUTPUT_MAX = 4_000;

const clipText = (text: string) => (text.length > OUTPUT_MAX ? `${text.slice(0, OUTPUT_MAX - 1).trimEnd()}…` : text);

function clipBlock(block: ContentBlock): ContentBlock {
  if (block.type === "text") return { ...block, text: clipText(block.text) };
  if (block.type === "resource" && block.resource.text) return { ...block, resource: { ...block.resource, text: clipText(block.resource.text) } };
  return block;
}

/** A tool's output (not its diffs) as the chat keeps it: each text cut
 *  short, and no images (an image the agent viewed isn't shown). */
export function toolOutput(content: readonly ToolCallContent[]): ToolCallContent[] {
  return content.flatMap((c): ToolCallContent[] => {
    if (c.type === "diff" || (c.type === "content" && c.content.type === "image")) return [];
    return c.type === "content" ? [{ ...c, content: clipBlock(c.content) }] : [c];
  });
}

function mergeTool(tool: ToolItem, fields: ToolCallFields) {
  if (fields.title) tool.title = fields.title;
  if (fields.kind) tool.toolKind = fields.kind;
  if (fields.status) tool.status = fields.status;
  if (fields.locations?.length) tool.locations = fields.locations.map((l) => l.path);
  if (fields.content) {
    tool.content = toolOutput(fields.content);
    tool.diffs = fields.content.flatMap((c) =>
      c.type === "diff" ? [c.precomputedDiff ?? fileDiff(c.path, c.oldText ?? "", c.newText)] : [],
    );
    const changes = fields.content.flatMap((c) => (c.type === "diff" ? [{ path: c.path, before: c.oldText ?? null, after: c.newText }] : []));
    if (changes.length) tool.changes = changes;
  }
  tool.command = commandOf(fields.rawInput) ?? tool.command;
}

export function fileDiff(path: string, before: string, after: string): FileDiff {
  return { path, ...compactDiff(before, after) };
}

/** Orchid's own tools, named as each agent names a tool from an MCP server
 *  ("mcp__orchid__run_block", "orchid_run_block", "mcp.orchid.run_block"). */
const OWN_TOOL = /^(?:mcp[._]+)?orchid[._]+(\w+)$/i;

const OWN: Record<string, { title: string; kind: ToolKind } | undefined> = ORCHID_TOOLS;

/** How the chat shows a tool: Orchid's own in words, as what they do. */
export function toolShown(tool: ToolItem): { title: string; kind: ToolKind } {
  const own = OWN[OWN_TOOL.exec(tool.title)?.[1]?.toLowerCase() ?? ""];
  return own ? { title: own.title, kind: own.kind } : { title: tool.title, kind: tool.toolKind };
}

/** Agents' housekeeping steps, not shown: Claude Code's look-up of a tool's
 *  description before its first use (in chats from before it was turned off). */
const hiddenTool = (item: Item) => item.kind === "tool" && item.title === "ToolSearch";

/** Codex says connection trouble as reply text ("Warning: Falling back from
 *  WebSockets to HTTPS transport. stream disconnected…"): such a first line
 *  of a reply becomes a notice. */
const TRANSPORT_WARNING = /^Warning: ([^\n]*(?:WebSocket|stream disconnected|Network is unreachable|reconnect)[^\n]*)\n+/i;

function liftWarning(items: Item[]) {
  const last = items[items.length - 1];
  if (last?.kind !== "agent" || !last.text.startsWith("Warning: ")) return;
  const found = TRANSPORT_WARNING.exec(last.text);
  if (!found) return;
  last.text = last.text.slice(found[0].length);
  items.splice(items.length - 1, 0, { kind: "notice", id: itemId(), text: found[1].trim(), tone: "info" });
  if (!last.text) items.pop();
}

/** Add `text` to the last item if it is a `kind` item, else start one. */
function appendText(items: Item[], kind: "agent" | "thought", text: string) {
  if (!text) return;
  const last = items[items.length - 1];
  if (last?.kind === kind) last.text += text;
  else items.push({ kind, id: itemId(), text });
}

/** Apply one session update; returns the tool item it touched, if any. */
export function applyUpdate(items: Item[], update: SessionUpdate): ToolItem | null {
  switch (update.sessionUpdate) {
    case "agent_message_chunk":
      appendText(items, "agent", blockText(update.content));
      liftWarning(items);
      return null;
    case "agent_thought_chunk":
      appendText(items, "thought", blockText(update.content));
      return null;
    case "tool_call": {
      const existing = findTool(items, update.toolCallId);
      if (existing) {
        mergeTool(existing, update);
        return existing;
      }
      const tool: ToolItem = {
        kind: "tool",
        id: itemId(),
        toolCallId: update.toolCallId,
        title: update.title || "Tool",
        toolKind: update.kind ?? "other",
        status: update.status ?? "pending",
        locations: [],
        content: [],
        diffs: [],
        command: null,
      };
      mergeTool(tool, update);
      items.push(tool);
      return tool;
    }
    case "tool_call_update": {
      const tool = findTool(items, update.toolCallId);
      if (tool) mergeTool(tool, update);
      return tool;
    }
    case "plan": {
      // Each plan update is the whole plan: replace this turn's.
      const from = turnStart(items, items.length - 1) + 1;
      for (let i = items.length - 1; i >= from; i--) {
        const item = items[i];
        if (item.kind === "plan") {
          item.entries = update.entries;
          return null;
        }
      }
      items.push({ kind: "plan", id: itemId(), entries: update.entries });
      return null;
    }
    default:
      return null;
  }
}

/** Paths a finished edit tool changed (from its diffs, else its locations). */
export function editedPaths(tool: ToolItem): string[] {
  if (!changesFiles(tool.toolKind)) return [];
  return tool.diffs.length ? tool.diffs.map((d) => d.path) : tool.locations;
}

/** The files the turn after user item `index` changed, each with its text
 *  before the turn and after it (the first edit's before, the last's after). */
export function turnChanges(items: readonly Item[], index: number): FileChange[] {
  const files = new Map<string, FileChange>();
  for (let i = index + 1; i < items.length && items[i].kind !== "user"; i++) {
    const item = items[i];
    if (item.kind !== "tool" || item.status !== "completed" || !item.changes) continue;
    for (const { path, before, after } of item.changes) {
      const known = files.get(path);
      files.set(path, { path, before: known ? known.before : before, after });
    }
  }
  return [...files.values()].filter((c) => c.before !== c.after);
}

/** The files the turn of user item `index` changed: as its checkpoint found
 *  (vault paths), else as the agent's diffs said (chats from before). */
export function turnFiles(items: readonly Item[], index: number): string[] {
  const user = items[index];
  return (user?.kind === "user" && user.changed) || turnChanges(items, index).map((c) => c.path);
}

/** The user message whose turn item `index` is in, or -1. */
export function turnStart(items: readonly Item[], index: number): number {
  while (index >= 0 && items[index].kind !== "user") index--;
  return index;
}

/** Each turn's last reply (by id), which offers Retry; a reply before any
 *  message has nothing to send again. */
export function lastReplies(items: readonly Item[]): Set<number> {
  // User message id → its turn's last reply.
  const last = new Map<number, number>();
  let turn: number | null = null;
  for (const item of items) {
    if (item.kind === "user") turn = item.id;
    else if (item.kind === "agent" && turn !== null) last.set(turn, item.id);
  }
  return new Set(last.values());
}

/** The latest user item whose turn changed files (and isn't undone), or -1. */
export function lastUndoable(items: readonly Item[]): number {
  for (let i = items.length - 1; i >= 0; i--) {
    const user = items[i];
    if (user.kind === "user" && !user.undone && turnFiles(items, i).length) return i;
  }
  return -1;
}

/** A thought or a tool call: what the agent does between its replies. */
type Step = ToolItem | Extract<Item, { kind: "thought" }>;

/** Steps in a row, shown as one line that opens to list them. */
interface Steps {
  kind: "steps";
  id: number;
  items: Step[];
}

/** The chat as it shows: each run of two or more steps (thoughts, reads,
 *  searches, commands, edits) as one line, as Antigravity does, including
 *  the run still going in a live turn. A single step stays its own line. */
export function foldSteps(items: readonly Item[]): (Item | Steps)[] {
  const out: (Item | Steps)[] = [];
  let run: Step[] = [];
  const flush = () => {
    if (run.length >= 2) out.push({ kind: "steps", id: run[0].id, items: run });
    else out.push(...run);
    run = [];
  };
  for (const item of items) {
    if (hiddenTool(item)) continue;
    if (item.kind === "tool" || item.kind === "thought") run.push(item);
    else {
      flush();
      out.push(item);
    }
  }
  flush();
  return out;
}

/** What a run of steps did: "Thought, read 2 files, ran 1 command". */
export function stepsLabel(steps: readonly Step[]): string {
  let thought = false;
  const count: Partial<Record<ToolKind | "tool", number>> = {};
  // A file read or edited again is the same file.
  const files = new Set<string>();
  for (const s of steps) {
    if (s.kind === "thought") {
      thought = true;
      continue;
    }
    const { kind } = toolShown(s);
    const group = changesFiles(kind) ? "edit" : kind;
    const paths = (group === "edit" && s.diffs.length ? s.diffs.map((d) => d.path) : s.locations).map((path) => `${group} ${path}`);
    let fresh = 1;
    if ((group === "read" || group === "edit") && paths.length) {
      const before = files.size;
      for (const path of paths) files.add(path);
      fresh = files.size - before;
    }
    count.tool = (count.tool ?? 0) + fresh;
    count[kind] = (count[kind] ?? 0) + fresh;
  }
  const n = (...kinds: ToolKind[]) => kinds.reduce((sum, k) => sum + (count[k] ?? 0), 0);
  const [read, searched, ran, fetched, edited] = [n("read"), n("search"), n("execute"), n("fetch"), n("edit", "delete", "move")];
  const plural = (k: number, one: string, many: string) => `${k} ${k === 1 ? one : many}`;
  const parts = [
    thought && "thought",
    read && `read ${plural(read, "file", "files")}`,
    searched && `searched ${searched}`,
    ran && `ran ${plural(ran, "command", "commands")}`,
    fetched && `fetched ${fetched}`,
    edited && `edited ${plural(edited, "file", "files")}`,
  ].filter((p): p is string => !!p);
  const more = (count.tool ?? 0) - read - searched - ran - fetched - edited;
  if (more) parts.push(parts.length ? `${more} more` : plural(more, "step", "steps"));
  const said = parts.join(", ");
  return said.charAt(0).toUpperCase() + said.slice(1);
}
