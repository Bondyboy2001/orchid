// A note's headings, read from its text as the editor holds it (so the
// outline follows typing instead of the last save). Must agree with the
// core's `parse` (pulldown-cmark), checked on shared fixtures
// (crates/orchid-core/tests/fixtures/outline.json): CommonMark block
// structure from Lezer's Markdown parser (headings in quotes and lists, none
// in code, HTML blocks or frontmatter), and the heading's text as
// pulldown-cmark gives it (markup dropped, link text kept, entities decoded,
// a trailing `^block-id` dropped).
import { GFM, parser as markdownParser } from "@lezer/markdown";
import type { SyntaxNode } from "@lezer/common";
import { syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { Heading } from "../ipc";
import { isDelimiterRow } from "../editor/blocks";
import { dropBlockId, frontmatterEnd } from "../noteText";
import { headingAtLine } from "../pdf/place";
import { tryOutlineMarkdownWasm } from "../wasm/textWasm";

const parser = markdownParser.configure(GFM);

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

function decodeEntity(entity: string): string {
  const name = entity.slice(1, -1);
  if (name.startsWith("#")) {
    const code = name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
    return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "�";
  }
  return ENTITIES[name] ?? entity;
}

/** Nodes whose own text never shows (marks, link destinations, raw HTML). */
const HIDDEN = new Set([
  "HeaderMark", "EmphasisMark", "StrikethroughMark", "LinkMark", "CodeMark", "URL", "LinkTitle", "LinkLabel",
  "HTMLTag", "Comment", "ProcessingInstruction",
]);

/** The visible text of `node`'s inline content, as pulldown-cmark's text
 *  events give it. `base` is `node`'s offset in the full document when `doc`
 *  is a slice starting at `base`. */
function textOf(doc: string, node: SyntaxNode, base = 0): string {
  let out = "";
  let pos = node.from - base;
  for (let child = node.firstChild; child; child = child.nextSibling) {
    const cf = child.from - base;
    const ct = child.to - base;
    out += doc.slice(pos, cf);
    pos = ct;
    if (child.name === "Autolink") out += doc.slice(cf + 1, ct - 1);
    else if (child.name === "Escape") out += doc.slice(cf + 1, ct);
    else if (child.name === "Entity") out += decodeEntity(doc.slice(cf, ct));
    else if (child.name === "HardBreak") out += " ";
    else if (child.name === "InlineCode") out += codeText(doc, child, base);
    // `[text]` with no `(url)` is a link only given a definition, which
    // notes hardly have: the core reads it as text (so `[[wikilinks]]` too).
    else if ((child.name === "Link" || child.name === "Image") && !child.getChild("URL")) out += doc.slice(cf, ct);
    else if (!HIDDEN.has(child.name)) out += textOf(doc, child, base);
  }
  return out + doc.slice(pos, node.to - base);
}

/** A code span's content: one space trimmed from each end if both have one. */
function codeText(doc: string, node: SyntaxNode, base = 0): string {
  const marks = node.getChildren("CodeMark");
  if (marks.length < 2) return doc.slice(node.from - base, node.to - base);
  const inner = doc.slice(marks[0].to - base, marks[marks.length - 1].from - base).replace(/\n/g, " ");
  return /^ .*[^ ].* $/.test(inner) ? inner.slice(1, -1) : inner;
}

/** Whether a paragraph's lines start a GFM table (header, then delimiter row). */
function isTable(block: string): boolean {
  const [header, delimiter] = block.split("\n");
  return header?.includes("|") === true && isDelimiterRow(delimiter ?? "");
}

/** A heading node's text as it reads (marks, emphasis and a trailing
 *  ` ^block-id` gone), as the outline lists it. */
export function headingTextOf(doc: string, node: SyntaxNode): string {
  return headingText(textOf(doc, node));
}

/** Heading text: line breaks become spaces, a trailing ` ^block-id` goes. */
function headingText(raw: string): string {
  const text = raw.replace(/[ \t]*\n[ \t]*/g, " ").trim();
  return dropBlockId(text);
}

/** Pure-JS Lezer fallback for `outlineOf` before `text.wasm` has finished loading. */
function outlineWithLezer(text: string): Heading[] {
  const bodyFrom = frontmatterEnd(text);
  const body = text.slice(bodyFrom);
  const tree = parser.parse(body);
  const out: Heading[] = [];
  let scanFrom = 0;
  let scanLine = text.slice(0, bodyFrom).split("\n").length - 1;
  const lineAt = (offset: number): number => {
    for (let i = scanFrom; i < offset; i++) {
      if (body.charCodeAt(i) === 10) scanLine++;
    }
    scanFrom = offset;
    return scanLine;
  };
  tree.iterate({
    enter(ref) {
      const atx = /^ATXHeading(\d)$/.exec(ref.name);
      const setext = /^SetextHeading(\d)$/.exec(ref.name);
      if (!atx && !setext) return HEADING_CONTAINERS.has(ref.name);
      const node = ref.node;
      if (setext && isTable(body.slice(node.from, node.to))) return false;
      const line = lineAt(node.from);
      const label = headingTextOf(body, node);
      out.push({ level: Number((atx ?? setext)![1]), text: label, line });
      return false;
    },
  });
  return out;
}

export function outlineOf(text: string): Heading[] {
  return tryOutlineMarkdownWasm(text) ?? outlineWithLezer(text);
}

const HEADING_CONTAINERS = new Set(["Document", "Blockquote", "BulletList", "OrderedList", "ListItem"]);

/** Read a Markdown note's outline directly from CodeMirror's incremental
 *  syntax tree without flattening `state.doc` to a string or re-parsing the
 *  document. Returns `null` if the tree hasn't finished parsing to EOF yet
 *  (caller should fall back to `outlineOf`). */
export function outlineOfState(state: EditorState): Heading[] | null {
  const tree = syntaxTree(state);
  const doc = state.doc;
  if (tree.length < doc.length) return null;
  const bodyFrom = /^\uFEFF?---/.test(doc.sliceString(0, 4)) ? frontmatterEnd(doc.toString()) : 0;
  const out: Heading[] = [];
  let needFullParse = false;
  tree.iterate({
    from: bodyFrom,
    to: doc.length,
    enter(ref) {
      if (needFullParse) return false;
      const atx = /^ATXHeading(\d)$/.exec(ref.name);
      const setext = /^SetextHeading(\d)$/.exec(ref.name);
      if (!atx && !setext) return HEADING_CONTAINERS.has(ref.name);
      const node = ref.node;
      if (node.from < bodyFrom) return false;
      const own = state.sliceDoc(node.from, node.to);
      if (setext && isTable(own)) return false;
      if (setext && node.parent?.name !== "Document") {
        needFullParse = true;
        return false;
      }
      // Reuse the editor's already-parsed inline children unless the heading
      // contains Obsidian-only syntax that pulldown-cmark / plain GFM parses differently.
      let text: string;
      if (!/\[\[|==|%%|\$|\[\^/.test(own)) {
        text = headingText(textOf(own, node, node.from));
      } else {
        const heading = parser.parse(own).topNode.firstChild;
        text = heading?.name === node.name ? headingTextOf(own, heading) : headingText(textOf(own, node, node.from));
      }
      out.push({ level: Number((atx ?? setext)![1]), text, line: doc.lineAt(node.from).number - 1 });
      return false;
    },
  });
  return needFullParse ? outlineOf(doc.toString()) : out;
}

/** LaTeX's sectioning commands, by outline level. */
const LATEX_LEVELS: Record<string, number> = { part: 1, chapter: 2, section: 3, subsection: 4, subsubsection: 5, paragraph: 6 };

/** A Typst or LaTeX file's headings (`= Intro`, `\\section{Intro}`), for the
 *  outline: not in comments, Typst raw blocks or LaTeX verbatim. */
export function typesetOutline(path: string, text: string): Heading[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const out: Heading[] = [];
  if (/\.typ$/i.test(path)) {
    let raw = false;
    lines.forEach((line, i) => {
      if (/^\s*```/.test(line)) raw = !raw;
      const heading = !raw && /^\s*(=+)\s+(.*?)\s*(?:<[\w:.-]+>)?\s*$/.exec(line);
      if (heading && heading[2]) out.push({ level: Math.min(heading[1].length, 6), text: heading[2], line: i });
    });
    return out;
  }
  let verbatim = false;
  lines.forEach((line, i) => {
    const code = line.replace(/(?<!\\)%.*$/, "");
    if (/\\begin\{(verbatim|lstlisting|minted)\}/.test(code)) verbatim = true;
    if (/\\end\{(verbatim|lstlisting|minted)\}/.test(code)) verbatim = false;
    if (verbatim) return;
    const command = /\\(part|chapter|section|subsection|subsubsection|paragraph)\*?\s*(?:\[[^\]]*\])?\s*\{/.exec(code);
    if (!command) return;
    // The title: up to the brace that closes the one opened (titles nest braces).
    let depth = 1;
    let end = command.index + command[0].length;
    const start = end;
    for (; end < code.length && depth > 0; end++) depth += code[end] === "{" ? 1 : code[end] === "}" ? -1 : 0;
    const title = code.slice(start, depth === 0 ? end - 1 : end).replace(/\\[a-zA-Z]+\s*\{([^{}]*)\}/g, "$1").replace(/[{}]/g, "").trim();
    if (title) out.push({ level: LATEX_LEVELS[command[1]], text: title, line: i });
  });
  return out;
}

const LEAN_DECL =
  /^(?:@\[[^\]]*\]\s*)*(?:(?:private|protected|noncomputable|partial|unsafe|scoped|local|nonrec|meta|public)\s+)*(theorem|lemma|def|abbrev|structure|inductive|class|instance|axiom|opaque|namespace)\s+([^\s:({[=]+)/;

/** A Lean 4 file's `/-! # Section -/` module doc headings and top-level
 *  declarations (`theorem`, `lemma`, `def`, `structure`, `inductive`, …),
 *  for Copilot's `outline` tool. */
export function leanOutline(text: string): Heading[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const out: Heading[] = [];
  let blockComment = 0;
  let inModuleDoc = false;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (blockComment === 0 && trimmed.startsWith("/-!")) {
      inModuleDoc = true;
      const body = trimmed.slice(3).replace(/-\/\s*$/, "").trim();
      const h = /^(#{1,6})\s+(.+?)\s*$/.exec(body);
      if (h) out.push({ level: h[1].length, text: h[2], line: i });
      if (!trimmed.endsWith("-/")) blockComment = 1;
      else inModuleDoc = false;
      continue;
    }
    if (blockComment > 0) {
      if (inModuleDoc) {
        const h = /^(#{1,6})\s+(.+?)\s*(?:-\/)?\s*$/.exec(trimmed);
        if (h) out.push({ level: h[1].length, text: h[2].replace(/-\/\s*$/, "").trim(), line: i });
      }
      for (let j = 0; j + 1 < raw.length; j++) {
        if (raw[j] === "/" && raw[j + 1] === "-") { blockComment++; j++; }
        else if (raw[j] === "-" && raw[j + 1] === "/") { blockComment--; j++; if (blockComment === 0) inModuleDoc = false; }
      }
      continue;
    }
    if (trimmed.startsWith("/-")) {
      let depth = 0;
      for (let j = 0; j + 1 < raw.length; j++) {
        if (raw[j] === "/" && raw[j + 1] === "-") { depth++; j++; }
        else if (raw[j] === "-" && raw[j + 1] === "/") { depth--; j++; }
      }
      blockComment = Math.max(0, depth);
      continue;
    }
    if (!trimmed || trimmed.startsWith("--")) continue;
    // Top-level or lightly indented declarations (skip nested `where`/tactic lines).
    if (/^\s{4,}|\t/.test(raw)) continue;
    const decl = LEAN_DECL.exec(trimmed);
    if (decl) {
      const kind = decl[1];
      const name = decl[2];
      const level = kind === "namespace" ? 2 : 3;
      out.push({ level, text: `${kind} ${name}`, line: i });
    }
  }
  return out;
}

/** The text of the heading in the note `text` at line `line` (0-based): the
 *  one holding it, or with `exact` only one on that very line. */
export function headingTextAt(text: string, line: number, exact = false): string | null {
  const headings = outlineOf(text);
  return (exact ? headings.find((h) => h.line === line) : headingAtLine(headings, line))?.text ?? null;
}
