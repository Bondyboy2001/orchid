// A note's properties (its YAML frontmatter) as the chips over it show and
// change them. Only the plain ones are read: `name: value`, a list of plain
// values, and tags. Anything else (nested YAML, text over several lines) is
// shown by its name alone and never rewritten; every change is an edit to
// just the lines it's about, so comments, order and spacing stay.
import { frontmatterEnd } from "../noteText";
import { foldTag, isTagName } from "../tags";

export interface Change {
  from: number;
  to: number;
  insert: string;
}

export interface Property {
  /** As written, unquoted. */
  name: string;
  /** `tags`, one plain value, a list of them, or something else. */
  kind: "tags" | "value" | "list" | "other";
  /** The value, or each one of a list. */
  values: string[];
  /** Its lines, line break included. */
  from: number;
  to: number;
  /** Where its value is, after `name:`; for a list down the page, its lines. */
  valueFrom: number;
  valueTo: number;
  /** What each line of a list down the page starts with. */
  bullet?: string;
}

const ENTRY = /^("[^"\n]*"|'[^'\n]*'|[^\s#:'"[\]{}>|&*!%@`,-][^:\n]*?|-[^\s:\n][^:\n]*?)[ \t]*:(?=[ \t]|\r?$)/;
const ITEM = /^([ \t]*-[ \t]+)(.*)$/;
/** A value that YAML reads as more than the words it says. */
const NOT_PLAIN = /^[&*!|>{%@`]/;

/** `raw` without the comment after it and the spaces round it. */
function scalarEnd(raw: string): string {
  const text = raw.trimEnd();
  const quoted = /^\s*("(?:\\.|[^"\\])*"|'(?:''|[^'])*')(?=\s+#|\s*$)/.exec(text);
  if (quoted) return text.slice(0, quoted[0].length);
  // A list's quoted values can hold a `#`.
  const list = /^\s*\[(?:"(?:\\.|[^"\\])*"|'(?:''|[^'])*'|[^\]"']|(?<=[^\s,[])["'])*\](?=\s+#|\s*$)/.exec(text);
  if (list && !/\s#/.test(list[0].replace(/"(?:\\.|[^"\\])*"|'(?:''|[^'])*'/g, ""))) return list[0];
  const comment = /(?:^|\s)#/.exec(text);
  return comment ? text.slice(0, comment.index).trimEnd() : text;
}

/** A plain or quoted value as it reads; null if it's anything else. */
function readScalar(raw: string): string | null {
  const text = raw.trim();
  if (/^"/.test(text)) {
    try {
      const value: unknown = JSON.parse(text);
      return typeof value === "string" && !value.includes("\n") ? value : null;
    } catch {
      return null;
    }
  }
  if (/^'/.test(text)) return /^'(?:''|[^'])*'$/.test(text) ? text.slice(1, -1).replaceAll("''", "'") : null;
  return NOT_PLAIN.test(text) || /:\s/.test(text) || text.startsWith("[") ? null : text;
}

/** `text` split at its commas, but for those in quotes. */
const splitItems = (text: string): string[] => text.match(/\s*(?:"(?:\\.|[^"\\])*"|'(?:''|[^'])*')\s*(?=,|$)|[^,]+/g) ?? [];

/** The values between the brackets of `[a, "b, c"]`; null if one is itself a list or map. */
function readFlow(raw: string): string[] | null {
  const m = /^\[([^]*)\]$/.exec(raw.trim());
  if (!m) return null;
  const items = splitItems(m[1]);
  const values = items.map((i) => i.trim()).filter(Boolean).map((i) => (/[[\]{}]/.test(i) && !/^["']/.test(i) ? null : readScalar(i)));
  return values.includes(null) ? null : (values as string[]);
}

const isTags = (name: string) => /^tags?$/i.test(name);

/** The properties of the note `text`, in order; none without frontmatter. */
export function readProperties(text: string): Property[] {
  const end = frontmatterEnd(text);
  if (!end) return [];
  const out: Property[] = [];
  let at = text.indexOf("\n") + 1;
  while (at < end) {
    const lineEnd = text.indexOf("\n", at);
    const to = lineEnd < 0 ? end : lineEnd + 1;
    const line = text.slice(at, to).replace(/\r?\n$/, "");
    if (/^(?:---|\.\.\.)[ \t]*$/.test(line)) break;
    const entry = ENTRY.exec(line);
    if (!entry) {
      // More of the property above it: a blank line or a comment is no part of one.
      const last = out.at(-1);
      if (last && last.to === at && line.trim() && !line.startsWith("#")) {
        const item = ITEM.exec(line);
        const value = item && readScalar(scalarEnd(item[2]));
        const down = last.kind !== "other" && (last.bullet !== undefined || (last.kind !== "list" && !last.values.length));
        if (down && item && value !== null) {
          if (last.bullet === undefined) {
            last.bullet = item[1];
            last.valueFrom = at;
            if (last.kind === "value") last.kind = "list";
          }
          if (value) last.values.push(value);
          last.valueTo = to;
        } else {
          last.kind = "other";
          last.values = [];
        }
        last.to = to;
      }
      at = to;
      continue;
    }
    const name = readScalar(entry[1]) ?? entry[1];
    const rest = line.slice(entry[0].length);
    const raw = scalarEnd(rest);
    const lead = raw.length - raw.trimStart().length;
    const valueFrom = at + entry[0].length + (raw.trim() ? lead : 0);
    // With no value, any spaces after the colon are part of where one goes.
    const valueTo = raw.trim() ? at + entry[0].length + raw.length : rest.trim() ? valueFrom : at + line.length;
    const flow = readFlow(raw);
    const scalar = raw.trim() ? readScalar(raw) : "";
    const property: Property = { name, kind: "other", values: [], from: at, to, valueFrom, valueTo };
    if (isTags(name) && (flow || scalar !== null)) {
      property.kind = "tags";
      property.values = flow ?? scalar!.split(/[\s,]+/).filter(Boolean);
    } else if (flow) {
      property.kind = "list";
      property.values = flow;
    } else if (scalar !== null) {
      property.kind = "value";
      property.values = scalar ? [scalar] : [];
    }
    if (property.kind === "tags") property.values = property.values.map((t) => t.replace(/^#/, "")).filter(Boolean);
    out.push(property);
    at = to;
  }
  for (const p of out) if (p.kind === "tags" && p.bullet !== undefined) p.values = p.values.map((t) => t.replace(/^#/, ""));
  return out;
}

/** `value` as YAML that reads back as the same words, quoted only if it must be. */
function writeScalar(value: string, inList = false): string {
  const plain =
    value !== "" &&
    value === value.trim() &&
    !/^(?:[?:,[\]{}#&*!|>'"%@`]|-(?:[\s-]|$))/.test(value) &&
    !/:(?:\s|$)|\s#/.test(value) &&
    !(inList && /[,[\]{}]/.test(value));
  // A date or a number typed is meant as one.
  return plain ? value : JSON.stringify(value);
}

const eolOf = (text: string) => (/^[^\n]*\r\n/.test(text) ? "\r\n" : "\n");

/** A list as it's typed over in its chip: values with a comma in quotes. */
export const listText = (values: readonly string[]): string => values.map((v) => (/,|^["']/.test(v) ? JSON.stringify(v) : v)).join(", ");
/** The values typed as `listText` writes them. */
export const readList = (typed: string): string[] => splitItems(typed).map((v) => readScalar(v) ?? v.trim());

/** `property` given `values` (its one value, or a list's). A list keeps the
 *  way it was written; with none left, the property goes. */
export function setValues(text: string, property: Property, values: readonly string[]): Change {
  const kept = values.map((v) => v.trim()).filter(Boolean);
  if (!kept.length && property.kind !== "value") return removeProperty(text, property);
  const { valueFrom: from, valueTo: to, bullet, kind } = property;
  if (bullet !== undefined) return { from, to, insert: kept.map((v) => `${bullet}${writeScalar(v)}${eolOf(text)}`).join("") };
  const insert = kind === "value" ? (kept.length ? writeScalar(kept.join(" ")) : "") : `[${kept.map((v) => writeScalar(v, true)).join(", ")}]`;
  // `name:` with nothing after it has no space to put a value behind.
  return { from, to, insert: insert && text[from - 1] === ":" ? ` ${insert}` : insert };
}

/** `property` gone; the frontmatter too, if that leaves nothing in it. */
export function removeProperty(text: string, property: Property): Change {
  const end = frontmatterEnd(text);
  const first = text.indexOf("\n") + 1;
  const last = text.lastIndexOf("\n", end - 2) + 1;
  const rest = text.slice(first, property.from) + text.slice(property.to, last);
  if (rest.trim()) return { from: property.from, to: property.to, insert: "" };
  // The blank line under it goes as well, or the note would start with one.
  const gap = /^(?:[ \t]*\r?\n)*/.exec(text.slice(end))![0].length;
  return { from: 0, to: end + gap, insert: "" };
}

/** What typing `entry` in the Add box means: `name: value` is a property,
 *  anything else tags (`#a b`, `a, b`). Null for nothing usable. */
export function parseEntry(entry: string): { name: string; value: string } | { tags: string[] } | null {
  const property = /^([^:#\s][^:]*?)\s*:(?:\s+(.*)|)$/.exec(entry.trim());
  if (property) return { name: property[1], value: (property[2] ?? "").trim() };
  const tags = entry.split(/[\s,]+/).map((t) => t.replace(/^#+/, "").replace(/^\/+|\/+$/g, "")).filter(Boolean);
  return tags.length && tags.every(isTagName) ? { tags } : null;
}

/** The edit that adds `entry` (see `parseEntry`) to the note `text`; null if
 *  it isn't anything, or is there already. */
export function addEntry(text: string, entry: string): Change | null {
  const parsed = parseEntry(entry);
  if (!parsed) return null;
  const properties = readProperties(text);
  const eol = eolOf(text);
  if ("tags" in parsed) {
    const own = properties.find((p) => isTags(p.name));
    if (own?.kind === "other") return null;
    const has = new Set((own?.values ?? []).map(foldTag));
    const fresh = parsed.tags.filter((t) => !has.has(foldTag(t)) && has.add(foldTag(t)));
    if (!fresh.length) return null;
    if (own) return setValues(text, own, [...own.values, ...fresh]);
    return addLine(text, `tags: [${fresh.join(", ")}]${eol}`, true);
  }
  const { name, value } = parsed;
  if (isTags(name)) return value ? addEntry(text, value) : null;
  const same = properties.find((p) => p.name.toLowerCase() === name.toLowerCase());
  if (same) return same.kind === "value" ? setValues(text, same, [value]) : null;
  return addLine(text, `${writeScalar(name)}:${value && ` ${writeScalar(value)}`}${eol}`, false);
}

/** `line` added to the frontmatter, first or last, which is made if there's none. */
function addLine(text: string, line: string, first: boolean): Change {
  const end = frontmatterEnd(text);
  const eol = eolOf(text);
  if (!end) return { from: 0, to: 0, insert: `---${eol}${line}---${eol}` };
  const at = first ? text.indexOf("\n") + 1 : text.lastIndexOf("\n", end - 2) + 1;
  return { from: at, to: at, insert: line };
}
