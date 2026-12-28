// The agents' `outline` and `open_in_orchid` tools: a file's headings (and
// its code cells by their opening comment, like `# 4-8. Cubes`) or a PDF's
// bookmarks, each with where it is; and showing the user a file at a page or
// line. Replies are kept short: an agent reads every word of them.
import { isLean, isPdf, isText, isTypeset } from "../paths";
import type { PdfOutlineItem } from "../pdf/model";
import { leanOutline, outlineOf, typesetOutline } from "../state/outline";
import { refused, toolPath, type ToolReply } from "./toolReply";

/** Entries listed at most: past this the deepest levels go first, so a long
 *  book still shows every chapter. */
const MAX_ENTRIES = 300;

export interface OutlineToolDeps {
  vaultPath(path: string): string;
  textOf(path: string): Promise<string>;
  pdfOutline(path: string): Promise<PdfOutlineItem[]>;
}

export interface OpenToolDeps {
  vaultPath(path: string): string;
  textOf(path: string): Promise<string>;
  /** Show `path`, at a 1-based `page` (a PDF) or 0-based `line`. */
  open(path: string, place: { page?: number; line?: number }): void;
}

/** Each fenced code block's opening comment, as an entry under the heading
 *  before it (0-based lines; magics and blank lines skipped). */
export function cellTitles(text: string): { level: number; text: string; line: number }[] {
  const lines = text.split("\n");
  const out: { level: number; text: string; line: number }[] = [];
  for (let i = 0; i < lines.length; i++) {
    const open = /^(`{3,}|~{3,})\s*\S/.exec(lines[i]);
    if (!open) continue;
    const close = new RegExp(`^${open[1][0]}{${open[1].length},}\\s*$`);
    let j = i + 1;
    while (j < lines.length && !close.test(lines[j]) && (!lines[j].trim() || lines[j].trimStart().startsWith("%"))) j++;
    const comment = j < lines.length ? /^\s*(?:#|\/\/|--)\s*(.+?)\s*$/.exec(lines[j]) : null;
    if (comment && !close.test(lines[j])) out.push({ level: 7, text: comment[1], line: i });
    while (j < lines.length && !close.test(lines[j])) j++;
    i = j;
  }
  return out;
}

interface Entry {
  level: number;
  text: string;
}

function listed(entries: Entry[], what: string, path: string): string {
  if (!entries.length) return `“${path}” has no ${what}.`;
  let kept = entries;
  while (kept.length > MAX_ENTRIES) {
    const deepest = kept.reduce((most, e) => Math.max(most, e.level), 0);
    const fewer = kept.filter((e) => e.level < deepest);
    if (!fewer.length) break;
    kept = fewer;
  }
  const shown = kept.slice(0, MAX_ENTRIES);
  const deeper = entries.length - kept.length;
  const later = kept.length - shown.length;
  const notes = [later ? `\n… ${later} more after these` : "", deeper ? `\n(${deeper} deeper entries left out.)` : ""];
  return `${what[0].toUpperCase()}${what.slice(1)} of “${path}”:\n${shown.map((e) => e.text).join("\n")}${notes.join("")}`;
}

/** Answer `outline` with `args` (`path`). */
export async function outlineTool(deps: OutlineToolDeps, args: Record<string, unknown>): Promise<ToolReply> {
  const path = toolPath(deps, args);
  if (typeof path !== "string") return path;
  if (isPdf(path)) {
    const items = await deps.pdfOutline(path);
    const entries = items.map((o) => ({ level: o.level, text: `${"  ".repeat(Math.max(0, o.level - 1))}${o.page ? `p. ${o.page}` : "–"}: ${o.text}` }));
    return { text: listed(entries, "bookmarks", path), isError: false };
  }
  if (!isText(path)) return refused(`“${path}” has no outline`);
  const text = await deps.textOf(path);
  const headings = isTypeset(path)
    ? typesetOutline(path, text)
    : isLean(path)
      ? leanOutline(text)
      : [...outlineOf(text), ...cellTitles(text)].sort((a, b) => a.line - b.line);
  let depth = 0;
  const entries = headings.map((h) => {
    // A cell sits one step under the heading before it.
    if (h.level < 7) depth = h.level;
    const indent = "  ".repeat(h.level < 7 ? h.level - 1 : depth);
    return { level: h.level, text: `${h.line + 1}: ${indent}${h.level < 7 ? h.text : `cell: ${h.text}`}` };
  });
  return { text: listed(entries, "headings (line: heading)", path), isError: false };
}

/** Answer `open_in_orchid` with `args` (`path`, and a 1-based `page` or `line`). */
export async function openTool(deps: OpenToolDeps, args: Record<string, unknown>): Promise<ToolReply> {
  const path = toolPath(deps, args);
  if (typeof path !== "string") return path;
  const page = typeof args.page === "number" && args.page >= 1 ? Math.floor(args.page) : undefined;
  const line = typeof args.line === "number" && args.line >= 1 ? Math.floor(args.line) : undefined;
  if (page !== undefined && isPdf(path)) {
    deps.open(path, { page });
    return { text: `Showing “${path}” at page ${page}.`, isError: false };
  }
  if (line !== undefined && isText(path)) {
    deps.open(path, { line: line - 1 });
    return { text: `Showing “${path}” at line ${line}.`, isError: false };
  }
  deps.open(path, {});
  return { text: `Showing “${path}”.`, isError: false };
}
