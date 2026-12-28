// The quick switcher (⌘O) and command palette (⌘P): query, results,
// keyboard selection. No DOM.
import { firstSorted } from "../firstSorted";
import type { Backend, HeadingMatch } from "../ipc";
import { displayName, fold, stem, withMd, withoutExtension } from "../paths";

/** Text split into matched (`hit`) and unmatched stretches. */
type Part = { text: string; hit: boolean };

/** Where each word of `query` matched in `text` (`[from, to)`, lower-cased
 *  comparison), or null if one is missing. A word matches as written, not
 *  spread across the text: "br" finds "Show broken links" but not "Toggle sidebar".
 *  Each word takes its first match at a word start, else its first match. */
function matchSpans(query: string, text: string): [number, number][] | null {
  const t = text.toLowerCase();
  const spans: [number, number][] = [];
  for (const word of query.toLowerCase().split(/\s+/).filter(Boolean)) {
    const at = wordMatch(t, word);
    if (at < 0) return null;
    spans.push([at, at + word.length]);
  }
  return spans;
}

const isWordStart = (t: string, i: number) => {
  if (i === 0) return true;
  const c = t.charCodeAt(i - 1);
  if (c === 32 || c === 47 || c === 95 || c === 45 || (c >= 9 && c <= 13)) return true;
  return c >= 128 && /\s/.test(t[i - 1]);
};

/** Where `word` is in `t`, from `from` on: at a word start if it can be. */
function wordMatch(t: string, word: string, from = 0): number {
  const first = t.indexOf(word, from);
  for (let i = first; i >= 0; i = t.indexOf(word, i + 1)) {
    if (isWordStart(t, i)) return i;
  }
  return first;
}

interface MentionEntry {
  path: string;
  lower: string;
  nameLower: string;
}

const mentionCache = new WeakMap<readonly string[], MentionEntry[]>();

function mentionEntries(files: readonly string[]): MentionEntry[] {
  let entries = mentionCache.get(files);
  if (entries) return entries;
  entries = new Array(files.length);
  for (let i = 0; i < files.length; i++) {
    const path = files[i];
    entries[i] = { path, lower: path.toLowerCase(), nameLower: displayName(path).toLowerCase() };
  }
  mentionCache.set(files, entries);
  return entries;
}

/** Rank `@` mention candidates using a per-vault-list cached lowercase index. */
export function rankMentions(
  files: readonly string[],
  query: string,
  recent: readonly string[],
  limit: number,
  compare: (a: string, b: string) => number,
): string[] {
  if (!query) {
    const seen = new Set(recent);
    const rest: string[] = [];
    for (let i = 0; i < files.length; i++) {
      const p = files[i];
      if (!seen.has(p)) rest.push(p);
    }
    return [...recent, ...firstSorted(rest, limit - recent.length, compare)].slice(0, limit);
  }
  const word = query.toLowerCase();
  const entries = mentionEntries(files);
  const scored: { path: string; score: number }[] = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const at = wordMatch(e.lower, word);
    if (at < 0) continue;
    const pathScore = (isWordStart(e.lower, at) ? 20 : 0) - Math.min(at, 19);
    const nameAt = wordMatch(e.nameLower, word);
    const nameScore = nameAt < 0 ? -100 : (isWordStart(e.nameLower, nameAt) ? 20 : 0) - Math.min(nameAt, 19);
    scored.push({ path: e.path, score: pathScore + nameScore });
  }
  return firstSorted(scored, limit, (a, b) => b.score - a.score || compare(a.path, b.path)).map((m) => m.path);
}

/** Match score of `query` against `text` (higher is better), or null if a
 *  word of the query isn't in it. Word starts and earlier matches score higher. */
export function matchScore(query: string, text: string): number | null {
  const spans = matchSpans(query, text);
  if (!spans) return null;
  const t = text.toLowerCase();
  return spans.reduce((score, [from]) => score + (isWordStart(t, from) ? 20 : 0) - Math.min(from, 19), 0);
}

/** `text` split into the stretches matched by `query`'s words (`hit`) and
 *  the rest, for highlighting. Unmatched text is one part. */
export function matchParts(query: string, text: string): Part[] {
  const spans = matchSpans(query, text);
  if (!spans) return [{ text, hit: false }];
  const parts: Part[] = [];
  for (let i = 0; i < text.length; i++) {
    const hit = spans.some(([from, to]) => i >= from && i < to);
    const last = parts.at(-1);
    if (last && last.hit === hit) last.text += text[i];
    else parts.push({ text: text[i], hit });
  }
  return parts;
}

/** `text[from, to)` split at the `ranges` (UTF-16 `[from, to)`, sorted). */
function partsOf(text: string, ranges: [number, number][], from: number, to: number): Part[] {
  const parts: Part[] = [];
  const push = (a: number, b: number, hit: boolean) => {
    if (b <= a) return;
    const last = parts.at(-1);
    if (last?.hit === hit) last.text += text.slice(a, b);
    else parts.push({ text: text.slice(a, b), hit });
  };
  let at = from;
  for (const [a, b] of ranges) {
    const lo = Math.max(a, from);
    const hi = Math.min(b, to);
    if (hi <= lo) continue;
    push(at, lo, false);
    push(lo, hi, true);
    at = hi;
  }
  push(at, to, false);
  return parts;
}

/** A path's name (as shown beside its icon: no extension) and folder, each split
 *  where the query matched (`ranges` into `path`). */
export function pathParts(path: string, ranges: [number, number][] = []): { name: Part[]; folder: Part[] } {
  const slash = path.lastIndexOf("/");
  const nameFrom = slash + 1;
  return {
    name: partsOf(path, ranges, nameFrom, nameFrom + stem(path).length),
    folder: slash > 0 ? partsOf(path, ranges, 0, slash) : [],
  };
}

interface SwitchItem {
  path: string;
  label: string;
  /** The name and folder, with the matched letters marked. */
  name: Part[];
  folder: Part[];
  /** The alias that matched, if it was one. */
  alias?: string;
}

export type SwitchChoice = { open: string; line?: number } | { create: string } | null;

/** A row of the switcher: a file, a heading (or definition) in a note, or
 *  the offer to create a note. */
export type SwitchRow = { kind: "file"; item: SwitchItem } | { kind: "heading"; heading: HeadingMatch } | { kind: "create" };

/** The files listed before the headings, when there are both: the best few,
 *  so that the headings are in view. The other files come after them. */
const FILES_FIRST = 6;
const MOST_HEADINGS = 6;

const clamp = (n: number, max: number) => Math.max(0, Math.min(n, max));

const NON_ASCII = /[^\x00-\x7f]/;

interface LocalEntry {
  path: string;
  /** The path without `.md`, and without any extension, as spelled and lower-cased. */
  full: string;
  fullLower: string;
  bare: string;
  bareLower: string;
  /** Where the file name starts in them. */
  nameFrom: number;
}

const localIndexCache = new WeakMap<readonly string[], LocalEntry[]>();

function localEntries(files: readonly string[]): LocalEntry[] {
  let entries = localIndexCache.get(files);
  if (entries) return entries;
  entries = files.map((path) => {
    const full = path.endsWith(".md") ? path.slice(0, -3) : path;
    const bare = withoutExtension(path);
    const fullLower = full.toLowerCase();
    return { path, full, fullLower, bare, bareLower: bare === full ? fullLower : bare.toLowerCase(), nameFrom: path.lastIndexOf("/") + 1 };
  });
  localIndexCache.set(files, entries);
  return entries;
}

/** The files whose name has every word of `query`, then those whose path
 *  has: the core's rule (`fuzzy.rs`: letters together, a word with a capital
 *  matched as spelled, extensions only for a query with a dot), so its answer,
 *  with aliases and its own ranking, takes nothing listed here away. */
export function localSwitchItems(query: string, files: readonly string[], limit: number): SwitchItem[] {
  const trimmed = query.trim();
  const words = trimmed.split(/\s+/).filter(Boolean).map((text) => ({ text, cased: text !== text.toLowerCase() }));
  if (!words.length || limit <= 0) return [];
  const dotted = trimmed.includes(".");
  const byPath = trimmed.includes("/");
  const want = fold(trimmed);
  const wordAt = (e: LocalEntry, word: { text: string; cased: boolean }, from: number) =>
    wordMatch(word.cased ? (dotted ? e.full : e.bare) : dotted ? e.fullLower : e.bareLower, word.text, from);
  /** How many words match at a word start, searched from `from`; null if one is missing. */
  const score = (e: LocalEntry, from: number): number | null => {
    let starts = 0;
    for (const word of words) {
      const at = wordAt(e, word, from);
      if (at < 0) return null;
      if (isWordStart(e.path, at)) starts++;
    }
    return starts;
  };
  const asciiWant = !NON_ASCII.test(want);
  /** Whether `text` from `from` is the query. A differing length settles it
   *  unless an accent could be written two ways. */
  const isExact = (text: string, from: number) =>
    text.length - from === want.length ? fold(text.slice(from)) === want : !asciiWant && fold(text.slice(from)) === want;
  const found: { e: LocalEntry; from: number; score: number }[] = [];
  for (const e of localEntries(files)) {
    let from = byPath ? 0 : e.nameFrom;
    let s = score(e, from);
    if (s !== null) s += IN_NAME;
    else if (from > 0) s = score(e, (from = 0));
    if (s === null) continue;
    if (isExact(e.fullLower, 0) || isExact(e.fullLower, e.nameFrom) || isExact(e.bareLower, e.nameFrom)) s += EXACT;
    found.push({ e, from, score: s });
  }
  const order = (a: (typeof found)[number], b: (typeof found)[number]) =>
    b.score - a.score || a.e.path.length - b.e.path.length || (a.e.path < b.e.path ? -1 : 1);
  return firstSorted(found, limit, order).map(({ e, from }) => {
    const spans = words.map((word): [number, number] => {
      const at = wordAt(e, word, from);
      return [at, at + word.text.length];
    });
    return { path: e.path, label: displayName(e.path), ...pathParts(e.path, merged(spans)) };
  });
}

const IN_NAME = 1000;
const EXACT = 2000;

/** `spans` in order, those that touch or overlap joined. */
function merged(spans: [number, number][]): [number, number][] {
  const out: [number, number][] = [];
  for (const [from, to] of spans.sort((a, b) => a[0] - b[0])) {
    const last = out.at(-1);
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else out.push([from, to]);
  }
  return out;
}

function sameSwitchParts(a: readonly { text: string; hit: boolean }[], b: readonly { text: string; hit: boolean }[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].text !== b[i].text || a[i].hit !== b[i].hit) return false;
  }
  return true;
}

function sameSwitchItems(a: readonly SwitchItem[], b: readonly SwitchItem[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (x.path !== y.path || x.alias !== y.alias) return false;
    if (!sameSwitchParts(x.name, y.name) || !sameSwitchParts(x.folder, y.folder)) return false;
  }
  return true;
}

export class QuickSwitcher {
  query = $state("");
  items = $state<SwitchItem[]>([]);
  /** Headings and callout titles ("Definition: …") that match, best first. */
  headings = $state.raw<readonly HeadingMatch[]>([]);
  /** Index into `rows`. */
  selected = $state(0);
  #backend: Backend;
  #recent: () => string[];
  #files: () => readonly string[];
  #seq = 0;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #cancelWait: (() => void) | null = null;

  constructor(backend: Backend, recent: () => string[], files: () => readonly string[]) {
    this.#backend = backend;
    this.#recent = recent;
    this.#files = files;
  }

  /** The name the last row offers to create: the query, unless a listed
   *  note already has exactly that name (or path, or alias). */
  createName = $derived.by(() => {
    const name = this.query.trim();
    return name && !this.#exact(name) ? name : null;
  });

  /** The files, with the headings after the best few; then the Create row. */
  rows = $derived.by((): SwitchRow[] => {
    const files = this.items.map((item) => ({ kind: "file", item }) as const);
    const headings = this.headings.map((heading) => ({ kind: "heading", heading }) as const);
    const first = headings.length ? FILES_FIRST : files.length;
    return [...files.slice(0, first), ...headings, ...files.slice(first), ...(this.createName ? [{ kind: "create" } as const] : [])];
  });

  rowCount = $derived(this.rows.length);

  /** The listed note named exactly `name` (ignoring case), best match first. */
  #exact(name: string): SwitchItem | null {
    const want = fold(name);
    const path = fold(withMd(name));
    return (
      this.items.find(
        (i) => fold(i.path) === path || fold(i.label) === want || (i.alias !== undefined && fold(i.alias) === want),
      ) ?? null
    );
  }

  async setQuery(query: string) {
    this.query = query;
    const seq = ++this.#seq;
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    this.#cancelWait?.();
    this.#cancelWait = null;
    // Those that still match stay till the answer comes, so the list doesn't
    // jump with every letter.
    this.headings = query.trim().length < 2 ? [] : this.headings.filter((h) => matchSpans(query, h.text));
    if (!query.trim()) {
      this.items = this.#recent().map((path) => ({ path, label: displayName(path), ...pathParts(path) }));
      this.selected = 0;
      return;
    }
    // Matching names show at once; the backend's answer then adds
    // frontmatter aliases and its own ranking.
    this.items = localSwitchItems(query, this.#files(), 50);
    this.selected = 0;
    const proceed = await new Promise<boolean>((resolve) => {
      this.#cancelWait = () => resolve(false);
      this.#timer = setTimeout(() => {
        this.#timer = null;
        this.#cancelWait = null;
        resolve(true);
      }, 45);
    });
    if (!proceed || seq !== this.#seq) return;
    await Promise.all([this.#askFiles(query, seq), this.#askHeadings(query, seq)]);
  }

  async #askFiles(query: string, seq: number) {
    const items: SwitchItem[] = (await this.#backend.quickSwitch(query, 50)).map((m) => ({
      path: m.path,
      label: displayName(m.path),
      // An alias's letters aren't in the path: nothing to mark.
      ...pathParts(m.path, m.alias ? [] : m.ranges),
      ...(m.alias ? { alias: m.alias } : {}),
    }));
    if (seq !== this.#seq) return; // a later query already answered
    if (sameSwitchItems(this.items, items)) return;
    this.#keepSelected(() => (this.items = items));
  }

  async #askHeadings(query: string, seq: number) {
    // A single letter is in nearly every heading.
    if (query.trim().length < 2) return;
    // Some more than are shown: a note's title over its own text is left out.
    const found = await this.#backend.headingsMatching(query, MOST_HEADINGS * 3).catch(() => []);
    if (seq !== this.#seq) return;
    const headings = found.filter((h) => fold(h.text) !== fold(displayName(h.path))).slice(0, MOST_HEADINGS);
    this.#keepSelected(() => (this.headings = headings));
  }

  /** Make a change to the rows with the one selected still selected, if it's
   *  still there. Before the user has moved, the first is. */
  #keepSelected(change: () => void) {
    const key = (row: SwitchRow | undefined) =>
      row?.kind === "file" ? row.item.path : row?.kind === "heading" ? `${row.heading.path}\n${row.heading.line}` : row?.kind;
    const before = key(this.rows[this.selected]);
    change();
    // The offer to create isn't one to stay on: files may have come.
    const keep = before === "create" ? 0 : this.rows.findIndex((row) => key(row) === before);
    this.selected = Math.max(keep, 0);
  }

  move(delta: number) {
    this.selected = clamp(this.selected + delta, this.rowCount - 1);
  }

  /** What Enter does: open the selected note, or create one named after the
   *  query when the Create row was moved to. With nothing found it does
   *  nothing (a typo or a folder's name would leave a stray note): ⇧Enter
   *  creates. */
  choose(): SwitchChoice {
    const row = this.rows[this.selected];
    if (row?.kind === "file") return { open: row.item.path };
    if (row?.kind === "heading") return { open: row.heading.path, line: row.heading.line };
    return this.createSelected && this.createName ? { create: withMd(this.createName) } : null;
  }

  /** Whether the Create row is the one Enter picks (never when it's alone). */
  get createSelected(): boolean {
    return this.rows.length > 1 && this.rows[this.selected]?.kind === "create";
  }

  /** What ⇧Enter does: create a note named after the query, whatever is
   *  selected, or open the note that already has that name. */
  chooseCreate(): SwitchChoice {
    const name = this.query.trim();
    if (!name) return null;
    const existing = this.#exact(name);
    return existing ? { open: existing.path } : { create: withMd(name) };
  }
}

export interface Command {
  id: string;
  title: string;
  shortcut?: string;
  aliases?: string;
  /** A shortcut or menu item only, left out of the palette. */
  hidden?: boolean;
}

/** A list filtered by `matchScore` on each item's label, with a selection. */
export class MatchList<T> {
  query = $state("");
  selected = $state(0);
  #source: () => T[];
  #label: (item: T) => string;

  constructor(source: () => T[], label: (item: T) => string) {
    this.#source = source;
    this.#label = label;
  }

  items = $derived.by(() => {
    const all = this.#source();
    if (!this.query.trim()) return all;
    return all
      .map((item) => ({ item, s: matchScore(this.query, this.#label(item)) }))
      .filter((x): x is { item: T; s: number } => x.s !== null)
      .sort((a, b) => b.s - a.s)
      .map((x) => x.item);
  });

  setQuery(query: string) {
    this.query = query;
    this.selected = 0;
  }

  move(delta: number) {
    this.selected = clamp(this.selected + delta, this.items.length - 1);
  }

  /** The selected item, if any. */
  current(): T | null {
    return this.items[this.selected] ?? null;
  }
}

/** `commands` with the `recent` ids (most recent first) moved to the top in
 *  that order; the rest keep theirs. */
function recentFirst(commands: Command[], recent: readonly string[]): Command[] {
  const byId = new Map(commands.map((c) => [c.id, c]));
  const first = recent.flatMap((id) => byId.get(id) ?? []);
  return [...first, ...commands.filter((c) => !recent.includes(c.id))];
}

export class CommandPalette extends MatchList<Command> {
  /** `recent`: ids of the commands last run, most recent first. They lead the
   *  list, and lead the commands a query matches equally well (the match
   *  sort keeps the source's order on ties). */
  constructor(commands: Command[], recent: () => readonly string[] = () => []) {
    super(() => recentFirst(commands, recent()), (c) => c.aliases ? c.title + " " + c.aliases : c.title);
  }
}

/** Arrow keys, Enter and Escape for a picker's search box. */
export function listKeys(e: KeyboardEvent, on: { move(delta: number): void; choose(): void; close(): void }) {
  if (e.key === "ArrowDown") on.move(1);
  else if (e.key === "ArrowUp") on.move(-1);
  else if (e.key === "Enter") on.choose();
  else if (e.key === "Escape") on.close();
  else return;
  e.preventDefault();
}
