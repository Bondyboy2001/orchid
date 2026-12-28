// A notebook takes its language from its first code cell. Older files can declare it explicitly.

import { LANGUAGES } from "@orchid/shared/gen/languages";
import { frontmatterEnd } from "../noteText";
import type { TextChange } from "../textChange";

/** The languages "New notebook" offers, in the order shown. */
export const NOTEBOOK_LANGUAGES = LANGUAGES.filter((l) => l.notebook);

/** A new notebook's text: its language and one empty cell. */
export const notebookTemplate = (fence: string) => `\n${fencedCell(fence, "")}\n`;

const FIELD = /^language[ \t]*:[ \t]*(.*?)[ \t]*$/m;
const FENCE = /^([ \t>*+\-\d.]*)(`{3,}|~{3,})([^\S\n]*)([^\s`]*)/gm;

/** The frontmatter at the top of `text`: where its `language:` value is. */
function languageField(text: string): { from: number; to: number } | null {
  const end = frontmatterEnd(text);
  if (!end) return null;
  const field = FIELD.exec(text.slice(0, end));
  if (!field) return null;
  const from = field.index + field[0].indexOf(field[1], field[0].indexOf(":") + 1);
  return { from, to: from + field[1].length };
}

function normalizeLanguage(raw: string): string | null {
  const value = raw.replace(/^["']|["']$/g, "").trim().toLowerCase();
  return value || null;
}

/** The notebook's language as its frontmatter names it (lowercased, quotes
 *  dropped), or null. */
function declaredLanguage(text: string): string | null {
  const at = languageField(text);
  return at ? normalizeLanguage(text.slice(at.from, at.to)) : null;
}

function* fences(text: string) {
  let open: string | null = null;
  for (const m of text.matchAll(FENCE)) {
    const [, lead, marks, gap, info] = m;
    if (open !== null) {
      if (marks[0] === open[0] && marks.length >= open.length && !info) open = null;
      continue;
    }
    open = marks;
    const from = m.index + lead.length + marks.length + gap.length;
    yield { from, to: from + info.length, language: info.toLowerCase() };
  }
}

/** Each language by its names on a fence. */
const LANGUAGE_IDS = new Map(LANGUAGES.flatMap((l) => [l.id, ...l.aliases].map((name) => [name, l.id])));

const canonicalCache = new Map<string, string>();
/** Normalize any fence or kernel language alias to Orchid's canonical name. */
export function canonicalLanguage(fence: string): string {
  let cached = canonicalCache.get(fence);
  if (cached !== undefined) return cached;
  const name = fence.trim().toLowerCase();
  if (/^(xcpp|c\+\+)\d*$/.test(name)) cached = "cpp";
  else cached = LANGUAGE_IDS.get(name) ?? name;
  if (canonicalCache.size < 128) canonicalCache.set(fence, cached);
  return cached;
}

/** Whether a fence's language (or a file's extension) names Python. */
export const isPython = (name: string) => /^(python3?|py|pyi|ipython|manim)$/i.test(name.trim());

/** Every fence name of a language Orchid knows. */
export const cellLanguages: ReadonlySet<string> = new Set(LANGUAGE_IDS.keys());

/** A notebook's language: what its frontmatter names, else its first block's
 *  that `runs`. An editor gives its own `blocks`, and of `text` only the head. */
export function notebookLanguage(
  text: string,
  runs: (language: string) => boolean = (language) => language !== "manim" && cellLanguages.has(language),
  blocks: Iterable<{ language: string }> = fences(text),
): string | null {
  const declared = declaredLanguage(text);
  if (declared) return declared;
  for (const { language } of blocks) if (runs(language)) return language;
  return null;
}

/** Change matching and unlabelled cells, keeping other languages intact. */
export function languageChanges(text: string, to: string): TextChange[] {
  const field = languageField(text);
  const previous = notebookLanguage(text);
  const changes: TextChange[] = [];
  if (field) changes.push({ ...field, insert: to });
  for (const fence of fences(text)) {
    if (!fence.language || fence.language === previous) {
      changes.push({ from: fence.from, to: fence.to, insert: to });
    }
  }
  if (!changes.length) {
    const gap = text && !text.endsWith("\n") ? "\n" : "";
    changes.push({ from: text.length, to: text.length, insert: gap + notebookTemplate(to) });
  }
  return changes;
}

/** A fence long enough for `code` (one more backtick than its longest run). */
export function fenceFor(code: string): string {
  let longest = 0;
  for (const run of code.matchAll(/`+/g)) {
    if (run[0].length > longest) longest = run[0].length;
  }
  return "`".repeat(Math.max(3, longest + 1));
}

/** `code` as a `language` block. */
export function fencedCell(language: string, code: string): string {
  const fence = fenceFor(code);
  return `${fence}${language}\n${code}\n${fence}`;
}

/** What adding an exercise from selected PDF text to the end of notebook
 *  `text` inserts: a `## ` heading of the text (one line, trimmed) and an
 *  empty `fence` cell, after a blank line. `caret` is where the caret goes,
 *  in the cell (an offset in the text with `insert` at its end). */
export function exerciseAppend(text: string, selected: string, fence: string): { insert: string; caret: number } | null {
  const title = selected.replace(/\s+/g, " ").trim().replace(/^#+\s*/, "");
  if (!title) return null;
  const gap = text === "" || text.endsWith("\n\n") ? "" : text.endsWith("\n") ? "\n" : "\n\n";
  const head = `${gap}## ${title}\n\n\`\`\`${fence}\n`;
  return { insert: `${head}\n\`\`\`\n`, caret: text.length + head.length };
}
