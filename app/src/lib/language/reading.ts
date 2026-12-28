// A note being read in a language being learned: a click on a word looks it
// up, and the words already in its list are marked. Marks are highlights over
// the text (CSS.highlights), so the note's own elements never change.
import type { EditorView } from "@codemirror/view";
import { headword, sentenceAt, type Token, wordsIn } from "./text";
import { wordKey } from "./words";

export interface Found {
  word: string;
  sentence: string;
  /** Where in the sentence it is. */
  at: number;
  /** Where it is in the note. */
  range: Range;
  /** The sentence after it, as a word in that one would have it; "" if there's none near. */
  next?(): string;
}

interface Reader {
  code: string;
  /** Lines of the list's words, by `wordKey`. */
  known: ReadonlyMap<string, unknown>;
  onpick(found: Found): void;
  /** The pointer has stopped on a word: it may well be clicked. */
  onrest(found: Found): void;
}

/** What holds a stretch of text: a line, or a table's cell. */
const BLOCK = ".cm-line, td, th";
/** What in one isn't words to read. */
const APART = "code, .cm-inline-code, .cm-codeblock, math, .katex, button, svg, style, .cm-widgetBuffer";
/** What a click already does something else on (a link takes ⌘). */
const TAKEN = `${APART}, a, input, img, video, audio, summary`;
/** How long the pointer rests on a word before it's looked up ahead. */
const REST_MS = 90;

type Mark = "learning" | "word-hover" | "word-shown";
const marks = new Map<Mark, Highlight>();
/** The highlight `name`; null where the browser has none (then nothing is marked). */
function highlight(name: Mark): Highlight | null {
  if (typeof Highlight === "undefined" || !globalThis.CSS?.highlights) return null;
  let made = marks.get(name);
  if (!made) {
    marks.set(name, (made = new Highlight()));
    CSS.highlights.set(name, made);
  }
  return made;
}
function markOnly(name: Mark, range: Range | null) {
  const on = highlight(name);
  on?.clear();
  if (range) on?.add(range);
}
/** Mark the word whose card is showing. */
export const markShown = (range: Range | null) => markOnly("word-shown", range);

interface Text {
  text: string;
  nodes: { node: globalThis.Text; from: number }[];
}

function textOf(block: Element): Text {
  const nodes: Text["nodes"] = [];
  let text = "";
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode() as globalThis.Text | null; node; node = walker.nextNode() as globalThis.Text | null) {
    if (node.parentElement?.closest(APART)) continue;
    nodes.push({ node, from: text.length });
    text += node.data;
  }
  return { text, nodes };
}

function rangeOf({ nodes }: Text, from: number, to: number): Range {
  const range = document.createRange();
  for (const { node, from: start } of nodes) {
    const end = start + node.length;
    if (from >= start && from < end) range.setStart(node, from - start);
    if (to > start && to <= end) range.setEnd(node, to - start);
  }
  return range;
}

/** The words of texts read lately: scrolling comes back to the same lines. */
const segmented = new Map<string, Token[]>();
function words(text: string, code: string): Token[] {
  const key = `${code}\n${text}`;
  let found = segmented.get(key);
  if (!found) {
    if (segmented.size > 2000) segmented.clear();
    segmented.set(key, (found = wordsIn(text, code)));
  }
  return found;
}

/** Lines that start something of their own, not carrying on the one before. */
const STARTS = /^\s*(?:$|[-*+>|]\s?|#{1,6}\s|\d+[.)]\s|```|~~~|\$\$)/;

/** The paragraph `block` is in, and where its own text starts there: a
 *  sentence can run over the note's lines. */
function paragraph(view: EditorView, block: Element, own: string): { text: string; at: number } {
  if (!block.matches(".cm-line")) return { text: own, at: 0 };
  const source = (line: Element) => view.state.doc.lineAt(view.posAtDOM(line)).text;
  const isLine = (el: Element | null): el is Element => !!el?.matches(".cm-line:not(.cm-codeblock)");
  let before = "";
  let after = "";
  for (let el = block; !STARTS.test(source(el)); ) {
    const previous = el.previousElementSibling;
    if (!isLine(previous) || !source(previous).trim() || /^\s*#{1,6}\s/.test(source(previous))) break;
    before = `${textOf(previous).text} ${before}`;
    el = previous;
  }
  if (!/^\s*#{1,6}\s/.test(source(block))) {
    for (let el = block.nextElementSibling; isLine(el) && !STARTS.test(source(el)); el = el.nextElementSibling) after += ` ${textOf(el).text}`;
  }
  return { text: before + own + after, at: before.length };
}

const LETTER = /\p{L}/u;
/** How many lines on the next sentence may be: past a blank one or a rule. */
const NEXT_WITHIN = 6;

/** The sentence after `sentence`, of the paragraph `whole` that `block` is in:
 *  there, or the first of the next one. */
function sentenceAfter(view: EditorView, block: Element, whole: string, sentence: Token, code: string): string {
  if (LETTER.test(whole.slice(sentence.to))) return sentenceAt(whole, sentence.to, code).text;
  let el = block.matches(".cm-line") ? block.nextElementSibling : null;
  for (let i = 0; el && i < NEXT_WITHIN; i++, el = el.nextElementSibling) {
    if (!el.matches(".cm-line:not(.cm-codeblock)")) continue;
    const own = textOf(el).text;
    if (!LETTER.test(own)) continue;
    const { text, at } = paragraph(view, el, own);
    if (text !== whole) return sentenceAt(text, at, code).text;
  }
  return "";
}

/** The text selected in `view`, with the sentence it's in. */
export function selectedIn(view: EditorView, code: string): Found | null {
  const selection = getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  const word = selection.toString().replace(/\s+/g, " ").trim();
  const node = range.startContainer;
  const block = (node instanceof Element ? node : node.parentElement)?.closest(BLOCK);
  if (!word || !block || !view.contentDOM.contains(block)) return null;
  const read = textOf(block);
  const from = read.nodes.find((n) => n.node === node)?.from;
  if (from === undefined) return { word, sentence: word, at: 0, range };
  const whole = paragraph(view, block, read.text);
  const at = whole.at + from + range.startOffset;
  const sentence = sentenceAt(whole.text, at, code);
  return { word, sentence: sentence.text, at: at - sentence.from, range };
}

/** Look words up in `view`, and mark those known, until the function returned is called. */
export function readWith(view: EditorView, { code, known, onpick, onrest }: Reader): () => void {
  const root = view.contentDOM;
  const phrases = [...known.keys()].filter((word) => /\s/.test(word));
  /** Each block's marks, and the blocks changed since they were made: only
   *  those are marked again as the note scrolls. */
  const marked = new Map<Element, Range[]>();
  const changed = new Set<Element>();
  let frame = 0;

  function marksIn(block: Element): Range[] {
    const plain = block.matches(".cm-codeblock") ? "" : (block.textContent ?? "");
    if (!plain.trim()) return [];
    // Only a line with something set apart in it reads otherwise than it is.
    const text = block.querySelector(APART) ? textOf(block).text : plain;
    const at: [number, number][] = [];
    for (const word of words(text, code)) if (known.has(wordKey(word.text))) at.push([word.from, word.to]);
    if (phrases.length) {
      const lower = wordKey(text);
      for (const phrase of phrases) for (let i = lower.indexOf(phrase); i >= 0; i = lower.indexOf(phrase, i + phrase.length)) at.push([i, i + phrase.length]);
    }
    if (!at.length) return [];
    const read = textOf(block);
    return at.map(([from, to]) => rangeOf(read, from, to));
  }
  function mark() {
    frame = 0;
    const on = highlight("learning");
    if (!on) return;
    const clear = (block: Element) => {
      for (const range of marked.get(block) ?? []) on.delete(range);
      marked.delete(block);
    };
    for (const block of marked.keys()) if (!root.contains(block)) clear(block);
    for (const block of changed) {
      clear(block);
      const ranges = root.contains(block) ? marksIn(block) : [];
      if (!ranges.length) continue;
      marked.set(block, ranges);
      for (const range of ranges) on.add(range);
    }
    changed.clear();
  }
  const observer = new MutationObserver((records) => {
    for (const { target, addedNodes } of records) {
      const block = (target instanceof Element ? target : target.parentElement)?.closest(BLOCK);
      if (block) changed.add(block);
      else {
        for (const node of addedNodes) {
          if (!(node instanceof Element)) continue;
          if (node.matches(BLOCK)) changed.add(node);
          else for (const inner of node.querySelectorAll(BLOCK)) changed.add(inner);
        }
      }
    }
    frame ||= requestAnimationFrame(mark);
  });
  if (known.size) {
    observer.observe(root, { childList: true, subtree: true, characterData: true });
    for (const block of root.querySelectorAll(BLOCK)) changed.add(block);
    mark();
  }

  /** The word under the pointer. */
  function at(e: MouseEvent): { found: Found; word: Token } | null {
    if (!(e.target instanceof Element) || e.target.closest(TAKEN)) return null;
    const caret = document.caretRangeFromPoint(e.clientX, e.clientY);
    const node = caret?.startContainer;
    const block = node?.parentElement?.closest(BLOCK);
    if (!caret || !(node instanceof Text) || !block || !root.contains(block)) return null;
    const read = textOf(block);
    const start = read.nodes.find((n) => n.node === node)?.from;
    if (start === undefined) return null;
    const offset = start + caret.startOffset;
    for (const word of words(read.text, code)) {
      if (word.from > offset) break;
      if (word.to < offset) continue;
      const range = rangeOf(read, word.from, word.to);
      const under = [...range.getClientRects()].some((r) => e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom);
      if (!under) continue;
      const whole = paragraph(view, block, read.text);
      const from = whole.at + word.from;
      const sentence = sentenceAt(whole.text, from, code);
      const token = { text: word.text, from: from - sentence.from, to: from - sentence.from + word.text.length };
      return { word, found: { word: headword(token, sentence, code), sentence: sentence.text, at: token.from, range, next: () => sentenceAfter(view, block, whole.text, sentence, code) } };
    }
    return null;
  }

  let rest: ReturnType<typeof setTimeout> | undefined;
  let moved: MouseEvent | null = null;
  let hoverFrame = 0;
  function leave() {
    clearTimeout(rest);
    moved = null;
    markOnly("word-hover", null);
    root.style.cursor = "";
  }
  function hover() {
    hoverFrame = 0;
    if (!moved) return;
    const e = moved;
    clearTimeout(rest);
    const here = e.buttons ? null : at(e);
    markOnly("word-hover", here?.found.range ?? null);
    root.style.cursor = here ? "pointer" : "";
    if (here) rest = setTimeout(() => onrest(here.found), REST_MS);
  }
  function move(e: MouseEvent) {
    moved = e;
    hoverFrame ||= requestAnimationFrame(hover);
  }
  function click(e: MouseEvent) {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    if (getSelection()?.isCollapsed === false) return;
    const here = at(e);
    if (here) onpick(here.found);
  }
  root.addEventListener("click", click);
  root.addEventListener("mousemove", move, { passive: true });
  root.addEventListener("mouseleave", leave);
  return () => {
    root.removeEventListener("click", click);
    root.removeEventListener("mousemove", move);
    root.removeEventListener("mouseleave", leave);
    observer.disconnect();
    cancelAnimationFrame(frame);
    cancelAnimationFrame(hoverFrame);
    leave();
    const on = highlight("learning");
    for (const ranges of marked.values()) for (const range of ranges) on?.delete(range);
  };
}
