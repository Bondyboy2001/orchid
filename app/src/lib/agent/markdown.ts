// Markdown in agent replies, parsed with the editor's own parser (lezer, with
// the vault's Obsidian syntax: maths, [[links]], ==highlights==, callouts) into
// a small tree that Svelte renders as elements. Nothing becomes HTML, so an
// agent's text can't inject markup.
import { TreeFragment, type SyntaxNode, type Tree } from "@lezer/common";
import { type Align, columnAligns } from "../editor/blocks";
import { blockMathTex, orchidMarkdownParser as md, quoteDepth, stripQuotePrefix } from "../editor/syntax";
import { calloutOf, type CalloutHue } from "../callout";
import { taskState, type TaskState } from "../taskBox";
import { BoundedMap } from "../boundedMap";

export type Inline =
  | { t: "text"; v: string }
  | { t: "code"; v: string }
  | { t: "em" | "strong" | "del" | "mark"; c: Inline[] }
  | { t: "link"; href: string; c: Inline[] }
  | { t: "wikilink"; target: string; label: string }
  /** `$x$`; `$$x$$` inside a line is display maths, as in the editor. */
  | { t: "math"; tex: string; display: boolean }
  | { t: "br" };

export type Block =
  | { t: "p"; c: Inline[] }
  | { t: "h"; level: number; c: Inline[] }
  /** `open`: its closing fence hasn't come yet (the reply is still streaming). */
  | { t: "code"; lang: string; v: string; open?: boolean }
  | { t: "list"; ordered: boolean; start: number; items: Block[][] }
  | { t: "task"; state: TaskState; c: Inline[] }
  /** `callout` is the type of a `> [!note]` callout, with its title line, inline title nodes when formatted, colour, icon and whether it starts folded. */
  | { t: "quote"; c: Block[]; callout?: { type: string; title: string; c?: Inline[]; hue: CalloutHue; icon: string[]; folded: boolean } }
  /** `open`: its closing `$$` hasn't come yet (the reply is still streaming). */
  | { t: "math"; tex: string; open?: boolean }
  | { t: "hr" }
  | { t: "table"; align: Align[]; head: Inline[][]; rows: Inline[][][] };

/** Marks are syntax, not content. */
const MARKS = new Set([
  "EmphasisMark", "CodeMark", "LinkMark", "HeaderMark", "QuoteMark", "ListMark", "StrikethroughMark", "TaskMarker", "TableDelimiter",
  "LinkTitle", "LinkLabel", "HighlightMark", "MathMark", "Comment",
]);

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };

function children(node: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let c = node.firstChild; c; c = c.nextSibling) out.push(c);
  return out;
}

class Converter {
  constructor(private src: string) {}

  slice(from: number, to: number) {
    return this.src.slice(from, to);
  }

  blocks(node: SyntaxNode): Block[] {
    return children(node).flatMap((c) => this.block(c));
  }

  /** A table row's cells. The parser leaves out empty ones, so they're counted
   *  by the `|`s; one that opens the row starts no new cell. */
  cells(row: SyntaxNode): Inline[][] {
    const out: Inline[][] = [];
    let cell: Inline[] | null = null;
    children(row).forEach((c, i) => {
      if (c.name === "TableCell") cell = trimInline(this.inline(c));
      else if (c.name === "TableDelimiter" && i > 0) {
        out.push(cell ?? []);
        cell = null;
      }
    });
    if (cell) out.push(cell);
    return out;
  }

  block(node: SyntaxNode): Block[] {
    const name = node.name;
    const heading = /^(?:ATXHeading|SetextHeading)(\d)$/.exec(name);
    if (heading) return [{ t: "h", level: Number(heading[1]), c: trimInline(this.inline(node)) }];
    switch (name) {
      case "Paragraph":
        return [{ t: "p", c: trimInline(this.inline(node)) }];
      case "FencedCode": {
        const info = node.getChild("CodeInfo");
        const v = node.getChildren("CodeText").map((t) => this.slice(t.from, t.to)).join("");
        const code: Block = { t: "code", lang: info ? this.slice(info.from, info.to).trim() : "", v };
        return [node.getChildren("CodeMark").length > 1 ? code : { ...code, open: true }];
      }
      case "CodeBlock": {
        const parts = node.getChildren("CodeText");
        const v = parts.length ? parts.map((t) => this.slice(t.from, t.to)).join("") : this.slice(node.from, node.to).replace(/^ {4}/gm, "");
        return [{ t: "code", lang: "", v }];
      }
      case "BulletList":
      case "OrderedList": {
        const items = children(node).filter((c) => c.name === "ListItem");
        const mark = items[0]?.getChild("ListMark");
        const start = mark ? parseInt(this.slice(mark.from, mark.to), 10) : 1;
        return [{ t: "list", ordered: name === "OrderedList", start: Number.isFinite(start) ? start : 1, items: items.map((i) => this.blocks(i)) }];
      }
      case "Task": {
        const marker = node.getChild("TaskMarker");
        const state = marker ? taskState(this.slice(marker.from, marker.to)) : "open";
        return [{ t: "task", state, c: trimInline(this.inline(node)) }];
      }
      case "Blockquote":
        return [this.quote(node)];
      case "BlockMath": {
        const closed = node.getChildren("MathMark").length !== 1;
        const tex = blockMathTex(node, (from, to) => this.slice(from, to));
        return [closed ? { t: "math", tex } : { t: "math", tex, open: true }];
      }
      case "Frontmatter":
        return [{ t: "code", lang: "yaml", v: this.slice(node.from, node.to).replace(/^---[^\n]*\n?/, "").replace(/\n?(---|\.\.\.)\s*$/, "") }];
      case "HorizontalRule":
        return [{ t: "hr" }];
      case "Table": {
        const header = node.getChild("TableHeader");
        const head = header ? this.cells(header) : [];
        // As wide as the header, whatever a row has.
        const rows = node.getChildren("TableRow").map((r) => {
          const row = this.cells(r);
          return head.map((_, i) => row[i] ?? []);
        });
        const delim = node.getChild("TableDelimiter");
        const align = delim ? columnAligns(this.slice(delim.from, delim.to)) : [];
        return [{ t: "table", align, head, rows }];
      }
      case "ListMark":
      case "QuoteMark":
      case "Comment":
      case "LinkReference":
        return [];
      default: {
        // HTML blocks, comments and the like: their source, as text.
        const text = this.slice(node.from, node.to).trim();
        return text ? [{ t: "p", c: [{ t: "text", v: text }] }] : [];
      }
    }
  }

  /** A blockquote, or a callout: `> [!type] Title` on its first line. */
  quote(node: SyntaxNode): Block {
    const lineEnd = this.src.indexOf("\n", node.from);
    const end = lineEnd < 0 || lineEnd > node.to ? node.to : lineEnd;
    const callout = calloutOf(this.slice(node.from, end));
    if (!callout) return { t: "quote", c: this.blocks(node) };
    const { type, title, titled, hue, icon, folded, markTo } = callout;
    const titleFrom = node.from + markTo;
    const titleNode = titled
      ? children(node).find((child) => child.name === "Paragraph" && child.from <= titleFrom && child.to > titleFrom)
      : undefined;
    const parsedTitle = titleNode ? trimInline(this.inline(titleNode, titleFrom, end)) : undefined;
    const titleC = parsedTitle?.some((i) => i.t !== "text" || i.v !== title) ? parsedTitle : undefined;
    // The body is everything after the title line.
    const c = children(node).flatMap((child) => {
      if (child.to <= end) return [];
      if (child.name !== "Paragraph" || child.from >= end) return this.block(child);
      const rest = trimInline(this.inline(child, end, child.to));
      return rest.length ? [{ t: "p" as const, c: rest }] : [];
    });
    return { t: "quote", c, callout: { type, title, ...(titleC ? { c: titleC } : {}), hue, icon, folded } };
  }

  /** Inline content of `node` between `from` and `to` (default: all of it). */
  inline(node: SyntaxNode, from = node.from, to = node.to): Inline[] {
    const out: Inline[] = [];
    let pos = from;
    for (const child of children(node)) {
      if (child.to <= from || child.from >= to) continue;
      if (child.from > pos) pushText(out, this.slice(pos, child.from));
      for (const piece of this.inlineNode(child)) {
        if (piece.t === "text") pushText(out, piece.v);
        else out.push(piece);
      }
      pos = Math.max(pos, child.to);
    }
    if (pos < to) pushText(out, this.slice(pos, to));
    return out;
  }

  inlineNode(node: SyntaxNode): Inline[] {
    if (MARKS.has(node.name)) return [];
    switch (node.name) {
      case "Emphasis":
        return [{ t: "em", c: this.inline(node) }];
      case "StrongEmphasis":
        return [{ t: "strong", c: this.inline(node) }];
      case "Strikethrough":
        return [{ t: "del", c: this.inline(node) }];
      case "Highlight":
        return [{ t: "mark", c: this.inline(node) }];
      case "WikiLink": {
        const target = node.getChild("WikiLinkTarget");
        const alias = node.getChild("WikiLinkAlias");
        if (!target) return [];
        const t = this.slice(target.from, target.to);
        return [{ t: "wikilink", target: t, label: alias ? this.slice(alias.from, alias.to) : t }];
      }
      case "Embed": {
        const target = node.getChild("WikiLinkTarget");
        if (!target) return [];
        const t = this.slice(target.from, target.to);
        return [{ t: "wikilink", target: t, label: t }];
      }
      case "InlineMath": {
        const mark = node.firstChild;
        const width = mark ? mark.to - mark.from : 1;
        return [{ t: "math", tex: this.slice(node.from + width, node.to - width).trim(), display: this.slice(node.from, node.from + 2) === "$$" }];
      }
      case "InlineCode": {
        const marks = node.getChildren("CodeMark");
        const from = marks[0]?.to ?? node.from;
        const to = marks.length > 1 ? marks[marks.length - 1].from : node.to;
        let v = stripQuotePrefix(this.slice(from, to), quoteDepth(node)).replace(/\n/g, " ");
        if (v.length > 2 && v.startsWith(" ") && v.endsWith(" ")) v = v.slice(1, -1);
        return [{ t: "code", v }];
      }
      case "Link": {
        const url = node.getChild("URL");
        const marks = node.getChildren("LinkMark");
        const label = marks.length >= 2 ? this.inline(node, marks[0].to, marks[1].from) : [];
        // `[text]` with no address (`⌘[ and ⌘]`) is just text, as written.
        if (!url) return node.getChild("LinkLabel") ? label : [{ t: "text", v: this.slice(node.from, node.to) }];
        // `[t](<a b.md>)`: the brackets only allow spaces; they aren't part of it.
        const href = this.slice(url.from, url.to).replace(/^<([^>]*)>$/, "$1");
        return [{ t: "link", href, c: label.length ? label : [{ t: "text", v: href }] }];
      }
      case "Autolink":
      case "URL": {
        const url = node.name === "URL" ? node : node.getChild("URL");
        const href = url ? this.slice(url.from, url.to) : this.slice(node.from, node.to);
        return [{ t: "link", href, c: [{ t: "text", v: href }] }];
      }
      case "Image": {
        const marks = node.getChildren("LinkMark");
        const alt = marks.length >= 2 ? this.slice(marks[0].to, marks[1].from) : "image";
        return [{ t: "text", v: `[${alt}]` }];
      }
      case "HardBreak":
        return [{ t: "br" }];
      case "Escape":
        return [{ t: "text", v: this.slice(node.from + 1, node.to) }];
      case "Entity": {
        const raw = this.slice(node.from, node.to);
        const name = raw.slice(1, -1);
        const num = /^#(x?)([0-9a-f]+)$/i.exec(name);
        const v = ENTITIES[name] ?? (num ? String.fromCodePoint(parseInt(num[2], num[1] ? 16 : 10)) : raw);
        return [{ t: "text", v }];
      }
      default:
        return this.inline(node);
    }
  }
}

/** Add text, joining with the previous text piece. A line break inside a
 *  paragraph is a space, as in rendered Markdown. */
function pushText(out: Inline[], raw: string) {
  const v = raw.replace(/[ \t]*\n[ \t>]*/g, " ");
  if (!v) return;
  const last = out[out.length - 1];
  if (last?.t === "text") last.v += v;
  else out.push({ t: "text", v });
}

function trimInline(c: Inline[]): Inline[] {
  const first = c[0];
  if (first?.t === "text") first.v = first.v.trimStart();
  const last = c[c.length - 1];
  if (last?.t === "text") last.v = last.v.trimEnd();
  return c.filter((i) => i.t !== "text" || i.v !== "");
}

/** Parse `text` (Markdown) into blocks, whole. Replies use MarkdownStream;
 *  this is what its tests check each incremental parse against. */
export function parseMarkdown(text: string): Block[] {
  const tree = md.parse(text);
  return new Converter(text).blocks(tree.topNode);
}

/** `next`, with each part of it that is the same as in `prev` (at the same
 *  place) being `prev`'s object, so Svelte leaves that part alone. */
function share<T>(next: T, prev: unknown): T {
  if (next === prev || typeof next !== "object" || next === null || typeof prev !== "object" || prev === null) return next;
  if (Array.isArray(next) !== Array.isArray(prev)) return next;
  const a = next as Record<string, unknown>;
  const b = prev as Record<string, unknown>;
  const keys = Object.keys(a);
  let same = keys.length === Object.keys(b).length;
  for (const k of keys) {
    a[k] = share(a[k], b[k]);
    if (a[k] !== b[k]) same = false;
  }
  return same ? (prev as T) : next;
}

/** Replies shown before, by text, so showing them again is free. */
const kept = new BoundedMap<string, Block[]>(200);

/** A top-level node of the last parse and the blocks it became. */
interface Top {
  name: string;
  from: number;
  to: number;
  /** Where its blocks start in the message's block list. */
  at: number;
}

/** One message's Markdown as it streams in. Each `parse` of a longer text
 *  reuses the last parse: lezer re-reads only the end, and only the
 *  top-level blocks after the last unchanged one are converted again, the
 *  rest being the same objects as before (so Svelte leaves them alone). A
 *  streamed reply costs about its last block per chunk, not all of it. */
export class MarkdownStream {
  #text = "";
  #tree: Tree | null = null;
  #tops: Top[] = [];
  #blocks: Block[] = [];

  parse(text: string): Block[] {
    if (text === this.#text && (this.#tree || this.#blocks.length)) return this.#blocks;
    const grew = this.#tree !== null && text.startsWith(this.#text);
    if (!grew) {
      const known = kept.get(text);
      if (known) {
        this.#text = text;
        this.#tree = null;
        this.#tops = [];
        this.#blocks = known;
        return known;
      }
    }
    const end = this.#text.length;
    const fragments = grew ? TreeFragment.applyChanges(TreeFragment.addTree(this.#tree!), [{ fromA: end, toA: end, fromB: end, toB: text.length }]) : undefined;
    const tree = md.parse(text, fragments);
    // Walk back from the end to the first node the last parse also had: the
    // text before it didn't change, so neither did the nodes before it.
    const fresh: SyntaxNode[] = [];
    let same = 0;
    for (let node = tree.topNode.lastChild; node; node = node.prevSibling) {
      const i = grew ? this.#find(node) : -1;
      if (i >= 0) {
        same = i + 1;
        break;
      }
      fresh.push(node);
    }
    const before = this.#blocks;
    const tops = this.#tops.slice(0, same);
    const blocks = same ? this.#blocks.slice(0, same < this.#tops.length ? this.#tops[same].at : this.#blocks.length) : [];
    const converter = new Converter(text);
    const from = blocks.length;
    for (const node of fresh.reverse()) {
      tops.push({ name: node.name, from: node.from, to: node.to, at: blocks.length });
      blocks.push(...converter.block(node));
    }
    // The last block grows as it streams: what it had stays the same objects.
    if (grew) for (let i = from; i < blocks.length; i++) blocks[i] = share(blocks[i], before[i]);
    this.#text = text;
    this.#tree = tree;
    this.#tops = tops;
    this.#blocks = blocks;
    return blocks;
  }

  /** The index of the last parse's top-level node that is `node`, or -1. */
  #find(node: SyntaxNode): number {
    const tops = this.#tops;
    let lo = 0;
    let hi = tops.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const top = tops[mid];
      if (top.from < node.from) lo = mid + 1;
      else if (top.from > node.from) hi = mid - 1;
      else return top.to === node.to && top.name === node.name ? mid : -1;
    }
    return -1;
  }

  /** Remember the current blocks for when this text is shown again (the
   *  panel reopened). */
  keep() {
    if (!this.#text) return;
    kept.set(this.#text, this.#blocks);
  }
}
