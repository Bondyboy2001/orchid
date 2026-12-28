// Saved copilot chats: what is kept of each (its items, and a summary to
// list it by, `meta`), and the recap that carries an old chat over to an
// agent that can't reopen it. Pure (no Svelte, no I/O).
import { showsWebsite, under } from "../paths";
import { itemId, type Item, toolOutput } from "./transcript";

export interface ChatMeta {
  id: string;
  /** The first message, cut short. */
  title: string;
  /** Notes and PDFs sent with its messages (vault paths). */
  notes: string[];
  /** The agent preset it ran on, and its session there (to reopen it). */
  agent: string;
  sessionId: string | null;
  /** ms since the epoch. */
  created: number;
  updated: number;
  /** Tokens its session last had in context, of `size`. */
  usage?: ChatUsage;
  /** A reply was under way when it was saved: Orchid closed mid-reply,
   *  and opening the chat has the agent carry on. */
  unfinished?: boolean;
  /** Kept at the top of the history. */
  pinned?: boolean;
  /** The user named it: the agent's own titles are ignored. */
  renamed?: boolean;
  /** What its session has, so reopening it doesn't send that again. */
  sent?: SentState;
}

export interface SentState {
  /** The session that has it. */
  session: string;
  /** `digest` of the instructions it was told, if it was. */
  primer: string | null;
  /** The files sent as text, by vault path: `digest` of each, and whether
   *  the text went (not just a link). */
  notes: Record<string, { hash: string; whole: boolean }>;
  /** The PDFs and web pages whose text went in a message. */
  inline: string[];
  /** Built-in or vault skills already sent in this session: `skill name -> digest(body)`. */
  skills?: Record<string, string>;
  /** The lines last sent of each note too long to send whole. */
  lines?: Record<string, { hash: string; from: number; to: number }>;
  /** The pages sent of each long PDF: `digest` of each one's text. */
  pages?: Record<string, string[]>;
}

/** A short fingerprint of `text` (53 bits, cyrb53), to tell it from a later one. */
export function digest(text: string): string {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    a = Math.imul(a ^ ch, 2654435761);
    b = Math.imul(b ^ ch, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
}

export interface ChatUsage {
  used: number;
  size: number;
}

interface SavedChat {
  meta: ChatMeta;
  items: Item[];
}

const TITLE_MAX = 80;
/** The most of an old chat sent as a recap (about 10k tokens). */
const RECAP_MAX = 40_000;

/** A fresh chat id: time first, so ids sort by when chats began. */
export function newChatId(now = Date.now()): string {
  return `${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** `text` up to `max` characters, cut short with "…" if longer. */
function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

/** The end of `text`, at most `max` characters, with "…" if it was cut. */
export function tailOf(text: string, max: number): string {
  return text.length > max ? `…${text.slice(1 - max)}` : text;
}

/** The most of a code block's output the agent is given (about 2k tokens):
 *  its end, where a traceback says what went wrong. */
export const BLOCK_OUTPUT_MAX = 8_000;

/** A chat's title: its first message's first line, cut short. */
export function chatTitle(message: string): string {
  return clip(message.trim().split("\n")[0].trim(), TITLE_MAX);
}

const isString = (v: unknown): v is string => typeof v === "string";

/** A saved `meta`, or null if it isn't one. */
export function readMeta(raw: unknown): ChatMeta | null {
  if (!raw || typeof raw !== "object") return null;
  const m = raw as Record<string, unknown>;
  if (!isString(m.id) || !isString(m.title) || typeof m.created !== "number" || typeof m.updated !== "number") return null;
  const usage = usageOf(m.usage);
  const sent = sentOf(m.sent);
  return {
    id: m.id,
    title: m.title,
    notes: Array.isArray(m.notes) ? m.notes.filter(isString) : [],
    agent: isString(m.agent) ? m.agent : "",
    sessionId: isString(m.sessionId) ? m.sessionId : null,
    created: m.created,
    updated: m.updated,
    ...(usage ? { usage } : {}),
    ...(m.unfinished === true ? { unfinished: true } : {}),
    ...(m.pinned === true ? { pinned: true } : {}),
    ...(m.renamed === true ? { renamed: true } : {}),
    ...(sent ? { sent } : {}),
  };
}

/** `raw` as a saved `SentState`, or null (then it all goes again). */
function sentOf(raw: unknown): SentState | null {
  const sent = raw as Partial<SentState> | null | undefined;
  if (!isString(sent?.session) || !sent.notes || typeof sent.notes !== "object" || !Array.isArray(sent.inline)) return null;
  const notes = Object.entries(sent.notes).filter(([, n]) => isString(n?.hash) && typeof n.whole === "boolean");
  const skills = sent.skills && typeof sent.skills === "object"
    ? Object.fromEntries(Object.entries(sent.skills).filter(([, h]) => isString(h)))
    : undefined;
  const lines = Object.entries(sent.lines ?? {}).filter(([, l]) => isString(l?.hash) && typeof l.from === "number" && typeof l.to === "number");
  const pages = Object.entries(sent.pages ?? {}).filter(([, keys]) => Array.isArray(keys) && keys.every(isString));
  return {
    session: sent.session,
    primer: isString(sent.primer) ? sent.primer : null,
    notes: Object.fromEntries(notes),
    inline: sent.inline.filter(isString),
    ...(skills && Object.keys(skills).length ? { skills } : {}),
    ...(lines.length ? { lines: Object.fromEntries(lines) } : {}),
    ...(pages.length ? { pages: Object.fromEntries(pages) } : {}),
  };
}

/** `raw`'s context usage (a saved one, or an agent's usage_update), or null if it isn't one. */
export function usageOf(raw: unknown): ChatUsage | null {
  const usage = raw as Partial<ChatUsage> | null;
  if (typeof usage?.used !== "number" || typeof usage.size !== "number") return null;
  return usage.size > 0 ? { used: usage.used, size: usage.size } : null;
}

/** A saved chat (its items given fresh ids, as the chat's list keys them),
 *  or null if `json` isn't one. */
export function readChat(json: string): SavedChat | null {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return null;
  }
  const meta = readMeta((raw as { meta?: unknown } | null)?.meta);
  const items = (raw as { items?: unknown }).items;
  if (!meta || !Array.isArray(items)) return null;
  return {
    meta,
    items: items
      .filter((i): i is Item => !!i && typeof i === "object" && isString((i as { kind?: unknown }).kind))
      .map((i): Item => {
        if (i.kind !== "tool") return { ...i, id: itemId() };
        // Chats saved before tool output was cut short shrink on their next save.
        const content = Array.isArray(i.content) ? toolOutput(i.content) : i.content;
        // A tool still going when Orchid closed never finished.
        const status = i.status === "pending" || i.status === "in_progress" ? "failed" : i.status;
        return { ...i, content, status, id: itemId() };
      }),
  };
}

type Fields<K extends Item["kind"]> = Record<Exclude<keyof Extract<Item, { kind: K }>, "kind" | "id">, true>;
/** Every field of each kind of item (a missing one is a type error). */
const FIELDS: { [K in Item["kind"]]: Fields<K> } = {
  user: { text: true, context: true, undone: true, checkpoint: true, changed: true, took: true, pasted: true, blocks: true, error: true },
  agent: { text: true },
  thought: { text: true },
  tool: { toolCallId: true, title: true, toolKind: true, status: true, locations: true, content: true, diffs: true, changes: true, command: true },
  plan: { entries: true },
  notice: { text: true, tone: true },
};
const fieldNames = Object.fromEntries(Object.entries(FIELDS).map(([kind, fields]) => [kind, Object.keys(fields)])) as unknown as Record<Item["kind"], (keyof Item)[]>;

/** Each item's JSON when it was last saved, and the field values it was made
 *  from. Items change only by having a field set (never by changing inside
 *  one), so an item whose fields are all the same values has the same JSON.
 *  A chat is saved every few seconds while a reply streams, and writing all
 *  of a long one out again each time took longer than a frame. */
const written = new WeakMap<Item, { slim: boolean; values: unknown[]; json: string }>();

function itemJson(item: Item, slim: boolean): string {
  const names = fieldNames[item.kind];
  // A kind from a newer Orchid's chat: written out as it is.
  if (!names) return JSON.stringify(item);
  const last = written.get(item);
  if (last && last.slim === slim && names.every((name, i) => item[name] === last.values[i])) return last.json;
  const json = JSON.stringify(slim && item.kind === "tool" ? { ...item, changes: undefined } : item);
  written.set(item, { slim, values: names.map((name) => item[name]), json });
  return json;
}

/** A chat as saved. Tools in checkpointed turns omit full-file `changes`
 *  copies because the checkpoint already stores before/after snapshots. */
export function chatJson(meta: ChatMeta, items: readonly Item[]): string {
  let checkpointed = false;
  const parts = items.map((item) => {
    if (item.kind === "user") checkpointed = !!item.checkpoint;
    return itemJson(item, checkpointed && item.kind === "tool" && !!item.changes);
  });
  return `{"meta":${JSON.stringify(meta)},"items":[${parts.join(",")}]}`;
}

/** A sent message with what was pasted into it or attached as an error. */
const said = (item: Extract<Item, { kind: "user" }>) => [item.text, item.error, ...(item.pasted ?? [])].filter(Boolean).join("\n");

/** What was said in a chat, lower case, to search. */
export function chatWords(items: readonly Item[]): string {
  return items.flatMap((i) => (i.kind === "user" ? [said(i).toLowerCase()] : i.kind === "agent" ? [i.text.toLowerCase()] : [])).join("\n");
}

/** Chats whose title, notes or words (`bodies`, by chat id) have every word
 *  of `query` in them (each word as typed, not letters scattered). */
export function searchChats(chats: readonly ChatMeta[], query: string, bodies?: ReadonlyMap<string, string>): ChatMeta[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return chats.slice();
  return chats.filter((c) => {
    const text = [c.title, ...c.notes, bodies?.get(c.id) ?? ""].join("\n").toLowerCase();
    return words.every((w) => text.includes(w));
  });
}

/** `notes` after `from` was renamed to `to` (a folder moves what is in it),
 *  or null if none of them moved. */
export function renamedNotes(notes: readonly string[], from: string, to: string): string[] | null {
  if (!notes.some((n) => under(n, from))) return null;
  return notes.map((n) => (under(n, from) ? to + n.slice(from.length) : n));
}

/** What was said in `items`, for an agent starting afresh on an old chat:
 *  the messages and replies only, the latest kept if it is long. */
export function recap(items: readonly Item[]): string | null {
  const turns: string[] = [];
  for (const item of items) {
    if (item.kind === "user") turns.push(`User: ${said(item)}`);
    else if (item.kind === "agent" && item.text.trim()) turns.push(`Assistant: ${item.text.trim()}`);
  }
  if (!turns.length) return null;
  const text = tailOf(turns.join("\n\n"), RECAP_MAX);
  return `(This continues an earlier chat. Here is what was said, for context:)\n\n${text}\n\n(End of the earlier chat. My new message follows.)`;
}

/** The file a chat is about: the first one sent with it, a website only if
 *  it's about nothing else (one is often just open beside); null for none. */
const chatFile = (chat: ChatMeta): string | null => chat.notes.find((path) => !showsWebsite(path)) ?? chat.notes[0] ?? null;

export interface ChatGroup {
  /** "pinned", or the file its chats are about (null: no file). */
  key: "pinned" | { file: string | null };
  chats: ChatMeta[];
}

/** `chats` (newest first) by the file each is about: pinned ones first, then
 *  `current`'s, then the other files by their latest chat, those about no file last.
 *  A chat about several files is under `current` while that's one of them. */
export function groupChats(chats: readonly ChatMeta[], current: string | null): ChatGroup[] {
  const pinned = chats.filter((c) => c.pinned);
  const files = new Map<string | null, ChatMeta[]>();
  // Not a website: one left open beside notes would take all their chats.
  const shared = current !== null && !showsWebsite(current) ? current : null;
  for (const chat of chats) {
    if (chat.pinned) continue;
    const file = shared !== null && chat.notes.includes(shared) ? shared : chatFile(chat);
    const list = files.get(file);
    if (list) list.push(chat);
    else files.set(file, [chat]);
  }
  const rank = (file: string | null) => (file === null ? 2 : file === current ? 0 : 1);
  const groups: ChatGroup[] = [...files].sort(([a], [b]) => rank(a) - rank(b)).map(([file, list]) => ({ key: { file }, chats: list }));
  return pinned.length ? [{ key: "pinned", chats: pinned }, ...groups] : groups;
}
