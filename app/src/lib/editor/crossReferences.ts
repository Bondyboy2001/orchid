import type { ChangeDesc, Range, Text } from "@codemirror/state";
import { Decoration, EditorView } from "@codemirror/view";
import { blankCode, fenceReader, hasFence } from "../noteText";
import { isFollowClick } from "../platform";
import { blockTargetStart } from "../state/navigation";
import { isTextWasmReady, preloadTextWasm, tryScanReferencesWasm } from "../wasm/textWasm";
import { flashRange } from "./flash";
import { carriedIndex, changedLines, firstIndex, mapped } from "./mapped";
import { closeAt, opensMathBlock } from "./syntax";

interface Target {
  from: number;
  to: number;
  title: string;
  first?: Mention;
  firstIndex?: number;
  mathEnd?: number;
}

interface Mention {
  from: number;
  to: number;
  key: string;
}

interface ReferenceIndex {
  targets: Map<string, Target>;
  /** The targets with a mark of their own, in order. */
  targetList: { key: string; target: Target }[];
  /** How far any target up to each one of `targetList` reaches. */
  prefixMaxEnd: number[];
  mentions: Mention[];
  maxMentionLen: number;
}

const origins = new WeakMap<Target, WeakMap<EditorView, Mention>>();

/** `line` with its code, maths and links blanked out, positions kept. */
const proseOf = (line: string) => line.replace(/(`+)[^`]*?\1|\$[^$\n]+\$|!?\[[^\]]*\]\((?!#\))[^)]*\)|\[\[[^\]]*\]\]/g, (s) => " ".repeat(s.length));

function lineDefinesTarget(line: string): boolean {
  const prose = proseOf(line);
  return Boolean(captionCallout.exec(prose) ?? caption.exec(prose) ?? boxTarget.exec(prose));
}

/** Add the mentions in `line`, which starts at `start`; in its prose, only those from `proseFrom` on. */
function scanLineMentions(line: string, start: number, out: Pick<ReferenceCollector, "mention">, prose = proseOf(line), proseFrom = 0) {
  for (const m of prose.matchAll(mention)) {
    if (m.index < proseFrom) continue;
    const to = start + m.index + m[0].length;
    if (m[1]) {
      const kind = m[1].toLowerCase().startsWith("table") ? "T" : "F";
      const label = m[3].trim();
      const from = m[2] ? to - label.length : start + m.index;
      out.mention(keyOf(kind, label), from, to);
      if (/s$/i.test(m[1])) {
        moreMentions.lastIndex = m.index + m[0].length;
        for (let item; (item = moreMentions.exec(prose)); ) {
          const end = start + moreMentions.lastIndex;
          out.mention(keyOf(kind, item[1]), end - item[1].length, end);
        }
      }
    } else if (m[4] || m[5]) {
      out.mention(keyOf("E", m[4] ?? m[5]), start + m.index, to);
    } else if (m[6]) {
      out.mention(boxKey(m[6], m[7]), start + m.index, to);
    } else if (m[8]) {
      out.mention(keyOf("S", m[9]), start + m.index, to);
    }
  }
  if (line.includes("\\eqref{")) {
    const noCode = blankCode(line);
    for (const m of noCode.matchAll(eqRef)) {
      out.mention(labelKey(m[1]), start + m.index, start + m.index + m[0].length);
    }
  }
}

function sameLineMentions(before: string, startA: number, after: string, startB: number, changes: ChangeDesc): boolean {
  if (before.includes("\n") || after.includes("\n")) return false;
  if (lineDefinesTarget(before) || lineDefinesTarget(after)) return false;
  const [found, now] = [new ReferenceCollector(), new ReferenceCollector()];
  scanLineMentions(before, startA, found);
  scanLineMentions(after, startB, now);
  const [a, b] = [found.mentions, now.mentions];
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].key !== b[i].key) return false;
    if (changes.mapPos(a[i].from, 1) !== b[i].from || changes.mapPos(a[i].to, -1) !== b[i].to) return false;
  }
  return true;
}

/** The first of `mentions` starting at or after `pos`. */
const firstMention = (mentions: readonly Mention[], pos: number, desc: ChangeDesc | null = null) =>
  firstIndex(mentions.length, (i) => mapped(desc, mentions[i].from, 1) >= pos);

/** The mention over the character at `at` (of `key`, if given). */
function mentionAt({ mentions, maxMentionLen }: ReferenceIndex, at: number, key?: string): Mention | undefined {
  for (let i = firstMention(mentions, Math.max(0, at - maxMentionLen)); i < mentions.length && mentions[i].from <= at; i++) {
    if (at < mentions[i].to && (key === undefined || mentions[i].key === key)) return mentions[i];
  }
  return undefined;
}

export const hasCrossReference = (text: string) =>
  /\b(?:figures?|tables?|theorems?|definitions?|lemmas?|propositions?|corollary|examples?|sections?|chapters?)[ \t]+\[?(?:[FTE]\.?[A-Z\d]+\.\d|[A-Z\d]+\.\d|\d)|\((?:E\.?)?(?:[A-Z]|\d+)\.\d|\b(?:Eq\.|Equation)\s*\(\d|\\eqref\{/i.test(text);
const moreMentions = /(?: \((?:left|right|center|middle)\))?(?:,\s+(?:(?:and|or)\s+)?|\s+(?:and|or)\s+|[–—-])(\d+(?:\.\d+)*[a-z]?)\b/iy;
const caption = /^[ \t>#]*(?:\*\*)?((Figure|Table)\s+([FT]\.?[A-Z\d]+\.\d+[a-z]?|\d+(?:\.\d+)*[a-z]?))(?=\*\*|:|\.\s)/i;
const captionCallout = /^[ \t>]*\[!(?:figure|table)\][ \t]+(?:\*\*)?((Figure|Table)\s+([FT]\.?[A-Z\d]+\.\d+[a-z]?|\d+(?:\.\d+)*[a-z]?))(?=\*\*|:|\.\s|\s|$)/i;
const boxTarget = /^[ \t>]*(?:\[![^\]]+\][ \t]+)?(?:\*\*)?((Theorem|Definition|Lemma|Proposition|Corollary|Example)\s+(\d+(?:\.\d+)*[a-z]?))(?=\*\*|:|\.\s|\s|$)/i;
const headingNum = /^[ \t]*#{1,6}[ \t]+(?:(?:Chapter|Section)\s+)?(\d+(?:\.\d+)*)(?=[.:)\s—–|-]|$)(.*)$/i;
const mention = /\b(Figures?|Tables?)[ \t]+(\[?)([FT E]\.?[A-Z\d]+\.\d+[a-z]?|\d+(?:\.\d+)*[a-z]?)\b|\b(?:Eq\.|Equation)\s*\((\d+(?:\.\d+)*)\)|\((E\.?[A-Z\d]+\.\d+|(?:[A-Z]|\d+)\.\d+)\)|\b(Theorem|Definition|Lemma|Proposition|Corollary|Example)[ \t]+(\d+(?:\.\d+)*[a-z]?)\b|\b(Section|Chapter)[ \t]+(\d+(?:\.\d+)*)\b/gi;
const equation = /\\tag\*?\{((?:E\.?)?[A-Z\d]+\.\d+|\d+(?:\.\d+)*)\}|\(\\text\{(E\.?[A-Z\d]+\.\d+)\}\)/i;
const eqLabel = /\\label\{([^}\s]+)\}/g;
const eqRef = /\$?\\eqref\{([^}\s]+)\}\$?/g;
const keyOf = (kind: "F" | "T" | "E" | "S", label: string) => kind + label.toUpperCase().replace(/^[FTE]\.?/, "");
const boxKey = (kind: string, label: string) => `B:${kind.toUpperCase()}:${label.toUpperCase()}`;
const labelKey = (label: string) => "L:" + label;

/** Collects targets (the first of each key counts) and mentions as a scan meets them. */
export class ReferenceCollector {
  readonly targets = new Map<string, Target>();
  readonly mentions: Mention[] = [];
  /** The target of the display formula being read. */
  #formula: Target | undefined;

  target(key: string, from: number, to: number, title: string) {
    if (!this.targets.has(key)) this.targets.set(key, { from, to, title });
  }
  mention(key: string, from: number, to: number) {
    this.mentions.push({ from, to, key });
  }
  /** The formula opened at `math` is numbered `label`. */
  formulaTag(math: number, label: string) {
    const key = keyOf("E", label);
    if (this.targets.has(key)) return;
    this.#formula = { from: math, to: math + 2, title: "Equation " + label };
    this.targets.set(key, this.#formula);
  }
  /** …and has `\label{label}`. */
  formulaLabel(math: number, label: string) {
    const key = labelKey(label);
    if (this.targets.has(key)) return;
    this.#formula ??= { from: math, to: math + 2, title: "Equation " + label };
    this.targets.set(key, this.#formula);
  }
  formulaEnd(at: number) {
    if (this.#formula) this.#formula.mathEnd = at;
    this.#formula = undefined;
  }
}

// Read past the editor's partial syntax tree so early references can reach
// later chapters. Positions are UTF-16 offsets in the original Markdown.
function scanReferences(doc: Text): ReferenceIndex {
  const found = new ReferenceCollector();
  if (doc.length < 8192 || !isTextWasmReady() || !scanWithWasm(doc.toString(), found)) {
    if (doc.length >= 8192) void preloadTextWasm();
    scanLines(doc.iterLines(), found);
  }
  const { targets, mentions } = found;
  mentions.sort((a, b) => a.from - b.from);
  let maxMentionLen = 0;
  for (let i = 0; i < mentions.length; i++) {
    const ref = mentions[i];
    maxMentionLen = Math.max(maxMentionLen, ref.to - ref.from);
    if (!targets.has(ref.key) && ref.key.startsWith("F")) ref.key = ref.key.replace(/[A-Z]$/, "");
    const target = targets.get(ref.key);
    if (target && target.first === undefined) {
      target.first = ref;
      target.firstIndex = i;
    }
  }
  const targetList = [...targets]
    .filter(([key]) => /^(?:[FT]|B:)/.test(key))
    .map(([key, target]) => ({ key, target }))
    .sort((a, b) => a.target.from - b.target.from);
  return { targets, targetList, prefixMaxEnd: prefixMaxEnds(targetList), mentions, maxMentionLen };
}

function prefixMaxEnds(list: ReferenceIndex["targetList"]): number[] {
  let max = -1;
  return list.map(({ target }) => (max = Math.max(max, target.mathEnd ?? target.to)));
}

/** The rules; `crates/orchid-text-wasm/src/references.rs` repeats them for long notes. */
export function scanLines(lines: Iterable<string>, found: ReferenceCollector) {
  const fenced = fenceReader();
  let offset = 0;
  let math = -1;
  for (const line of lines) {
    const start = offset;
    offset += line.length + 1;
    if (fenced(line)) continue;
    const opening = /^[ \t>]*\$\$/.exec(line);
    const opens = math < 0 && !!opening && opensMathBlock(line, opening[0].length - 2);
    if (opens) math = start + opening[0].length - 2;
    if (math >= 0) {
      const tag = equation.exec(line);
      if (tag) found.formulaTag(math, tag[1] ?? tag[2]);
      for (const m of line.matchAll(eqLabel)) found.formulaLabel(math, m[1]);
      const close = closeAt(line, opens ? opening[0].length : 0);
      if (close >= 0) {
        found.formulaEnd(start + close);
        math = -1;
      }
      continue;
    }
    const hNum = headingNum.exec(line);
    if (hNum) found.target(keyOf("S", hNum[1]), start, start + line.length, line.replace(/^[ \t]*#{1,6}[ \t]+/, "").trim());
    if (!hasCrossReference(line)) continue;
    const prose = proseOf(line);
    const heading = captionCallout.exec(prose) ?? caption.exec(prose);
    const own = heading ?? boxTarget.exec(prose);
    if (own) {
      const key = heading ? keyOf(own[2].toLowerCase() === "table" ? "T" : "F", own[3]) : boxKey(own[2], own[3]);
      found.target(key, start + own[0].length - own[1].length, start + own[0].length, own[1]);
    }
    scanLineMentions(line, start, found, prose, hNum ? Infinity : (own?.[0].length ?? 0));
  }
}

/** The records `references.rs` writes: a number for its kind, then positions. */
const enum Found {
  EquationTag = 1,
  EquationLabel,
  MathEnd,
  Heading,
  FigureOrTable,
  Box,
  FigureOrTableMention,
  EquationMention,
  BoxMention,
  SectionMention,
  LabelMention,
}

/** As `scanLines`, in WebAssembly; false if it isn't loaded. */
export function scanWithWasm(text: string, found: ReferenceCollector): boolean {
  const raw = tryScanReferencesWasm(text);
  if (!raw) return false;
  let i = 0;
  const next = () => raw[i++]!;
  const slice = () => text.slice(next(), next());
  const kind = () => (next() === 1 ? "T" : "F");
  while (i < raw.length) {
    const record: Found = next();
    switch (record) {
      case Found.EquationTag:
        found.formulaTag(next(), slice());
        break;
      case Found.EquationLabel:
        found.formulaLabel(next(), slice());
        break;
      case Found.MathEnd:
        found.formulaEnd(next());
        break;
      case Found.Heading: {
        const [from, to, number, title] = [next(), next(), slice(), slice()];
        found.target(keyOf("S", number), from, to, title);
        break;
      }
      case Found.FigureOrTable: {
        const [k, from, to, title, label] = [kind(), next(), next(), slice(), slice()] as const;
        found.target(keyOf(k, label), from, to, title);
        break;
      }
      case Found.Box: {
        const [from, to, title, box, label] = [next(), next(), slice(), slice(), slice()];
        found.target(boxKey(box, label), from, to, title);
        break;
      }
      case Found.FigureOrTableMention: {
        const [k, from, to, label] = [kind(), next(), next(), slice()] as const;
        found.mention(keyOf(k, label), from, to);
        break;
      }
      case Found.BoxMention: {
        const [from, to, box, label] = [next(), next(), slice(), slice()];
        found.mention(boxKey(box, label), from, to);
        break;
      }
      case Found.EquationMention:
      case Found.SectionMention:
      case Found.LabelMention: {
        const [from, to, label] = [next(), next(), slice()];
        found.mention(record === Found.LabelMention ? labelKey(label) : keyOf(record === Found.SectionMention ? "S" : "E", label), from, to);
      }
    }
  }
  return true;
}

const headingNumLine = /^[ \t]*#{1,6}[ \t]+(?:(?:Chapter|Section)\s+)?(\d+(?:\.\d+)*)(?=[.:)\s—–|-]|$)/im;

const references = carriedIndex({
  scan: scanReferences,
  touches(edit) {
    const { before, after } = changedLines(edit);
    const mayAffectStructure = (text: string) =>
      hasFence(text) || text.includes("$$") || (text.includes("#") && headingNumLine.test(text)) || text.includes("\\label{");
    if (mayAffectStructure(before.text) || mayAffectStructure(after.text)) return true;
    if (
      (hasCrossReference(before.text) || hasCrossReference(after.text)) &&
      !sameLineMentions(before.text, before.from, after.text, after.from, edit.tr.changes)
    ) return true;
    const { targetList, prefixMaxEnd } = edit.index;
    const last = firstIndex(targetList.length, (i) => mapped(edit.pending, targetList[i].target.from, 1) > edit.toA) - 1;
    return last >= 0 && mapped(edit.pending, prefixMaxEnd[last], -1) >= edit.fromA;
  },
  move(prev, changes) {
    const mentions = prev.mentions.map(({ from, to, key }) => ({ from: changes.mapPos(from, 1), to: changes.mapPos(to, -1), key }));
    const targets = new Map<string, Target>();
    for (const [key, t] of prev.targets) {
      targets.set(key, {
        from: changes.mapPos(t.from, 1),
        to: changes.mapPos(t.to, -1),
        title: t.title,
        first: t.firstIndex !== undefined ? mentions[t.firstIndex] : undefined,
        firstIndex: t.firstIndex,
        mathEnd: t.mathEnd !== undefined ? changes.mapPos(t.mathEnd, -1) : undefined,
      });
    }
    const targetList = prev.targetList.map(({ key }) => ({ key, target: targets.get(key)! }));
    return { targets, targetList, prefixMaxEnd: prefixMaxEnds(targetList), mentions, maxMentionLen: prev.maxMentionLen };
  },
  empty: ({ targets, mentions }) => !targets.size && !mentions.length,
});

export function referenceAt(doc: Text, pos: number, side: -1 | 1) {
  if (!hasCrossReference(doc.lineAt(pos).text)) return null;
  const index = references.of(doc);
  const ref = mentionAt(index, side < 0 ? pos - 1 : pos);
  const target = ref && index.targets.get(ref.key);
  return ref && target ? { ref, target } : null;
}

export function crossReferenceMarks(doc: Text, from: number, to: number) {
  if (!hasCrossReference(doc.sliceString(from, to))) return [];
  const { index: { targets, targetList, mentions }, pending: desc } = references.raw(doc);
  const marks: Range<Decoration>[] = [];
  const add = (start: number, end: number, key: string) => {
    // Inclusive around an `\eqref`, to go around the number drawn in its place.
    marks.push(Decoration.mark({ class: "cm-cross-reference", attributes: { "data-cross-reference": key }, inclusive: key.startsWith("L:") }).range(start, end));
  };
  const mStart = Math.max(0, firstMention(mentions, from, desc) - 4);
  for (let i = mStart; i < mentions.length; i++) {
    const ref = mentions[i];
    const rFrom = mapped(desc, ref.from, 1);
    if (rFrom >= to) break;
    const rTo = mapped(desc, ref.to, -1);
    if (rTo <= from) continue;
    const target = targets.get(ref.key);
    if (target) add(rFrom, rTo, ref.key);
  }
  const tStart = Math.max(0, firstIndex(targetList.length, (i) => mapped(desc, targetList[i].target.from, 1) >= from) - 4);
  for (let i = tStart; i < targetList.length; i++) {
    const { key, target } = targetList[i];
    const tFrom = mapped(desc, target.from, 1);
    if (tFrom >= to) break;
    if (target.first !== undefined) {
      const tTo = mapped(desc, target.to, -1);
      if (tTo > from) add(tFrom, tTo, key);
    }
  }
  return marks;
}

export function placeholderFigure(doc: Text, from: number, label: string) {
  if (!/^(?:[FE]\.?[A-Z\d]+\.\d+|\d+(?:\.\d+)*)[a-z]?$/i.test(label)) return false;
  const { index: { targets, mentions }, pending: desc } = references.raw(doc);
  for (let i = firstMention(mentions, from, desc); i < mentions.length; i++) {
    const m = mentions[i];
    const mFrom = mapped(desc, m.from, 1);
    if (mFrom !== from) break;
    if (targets.has(m.key)) return true;
  }
  return false;
}

function back(view: EditorView, target: Target) {
  const ref = origins.get(target)?.get(view) ?? target.first;
  if (ref) flashRange(view, ref.from, ref.to, [EditorView.scrollIntoView(ref.from, { y: "center" })]);
}

const isReferenceClick = (e: MouseEvent) => isFollowClick(e) && !e.shiftKey && !e.altKey;

/** Whether `event` is a click that follows the reference it's on. */
export const followsReference = (event: Event) =>
  event.type === "mousedown" && isReferenceClick(event as MouseEvent) && !!(event.target as Element).closest("[data-cross-reference]");

export const crossReferenceClicks = EditorView.domEventHandlers({
  mousedown(event, view) {
    if (!isReferenceClick(event)) return false;
    const el = (event.target as Element)?.closest?.<HTMLElement>("[data-cross-reference]");
    if (!el || !view.contentDOM.contains(el)) return false;
    const doc = view.state.doc;
    const key = el.dataset.crossReference!;
    const index = references.of(doc);
    const target = index.targets.get(key);
    if (!target) return false;
    const pos = view.posAtDOM(el);
    event.preventDefault();
    if (pos >= target.from && pos < target.to) {
      back(view, target);
    } else {
      const ref = mentionAt(index, pos, key);
      if (!ref) return false;
      const history = origins.get(target) ?? new WeakMap<EditorView, Mention>();
      history.set(view, ref);
      origins.set(target, history);
      const scrollPos = key.startsWith("F:") ? figureTopPos(doc, target.from) : target.from;
      flashRange(view, target.from, target.to, [EditorView.scrollIntoView(scrollPos, { y: "center" })]);
    }
    return true;
  },
});

/** When a figure caption sits below its image/visual block (or inside a
 *  `> [!figure]` callout), return the top position of that figure so jumping
 *  to it keeps the image in view. */
export function figureTopPos(doc: Text, targetFrom: number): number {
  const line = doc.lineAt(targetFrom);
  // If the caption is inside a blockquote/callout, walk up to its opening line.
  if (/^\s*>/.test(line.text)) {
    let top = line.number;
    while (top > 1 && /^\s*>/.test(doc.line(top - 1).text)) top--;
    return doc.line(top).from;
  }
  // Inspect up to 80 lines above the caption without splitting the entire document.
  const first = Math.max(1, line.number - 80);
  const windowLines: string[] = [];
  for (let n = first; n <= line.number; n++) windowLines.push(doc.line(n).text);
  const { start, hasFigure } = blockTargetStart(windowLines, windowLines.length - 1);
  return hasFigure ? doc.line(first + start).from : targetFrom;
}

export function equationReturn(view: EditorView, box: HTMLElement, el: HTMLElement, tex: string) {
  const keys: string[] = [];
  const tag = equation.exec(tex);
  if (tag) keys.push(keyOf("E", tag[1] ?? tag[2]));
  for (const m of tex.matchAll(eqLabel)) keys.push(labelKey(m[1]));
  if (keys.length === 0) return;
  const findTarget = (resolved: boolean) => {
    const targets = resolved ? references.of(view.state.doc).targets : references.raw(view.state.doc).index.targets;
    return keys.map(k => targets.get(k)).find(t => t?.first);
  };
  // CodeMirror can keep a formula mounted when its references change.
  const refresh = () => {
    const linked = !!findTarget(false);
    el.classList.toggle("cm-equation-return", linked);
  };
  refresh();
  el.addEventListener("mouseenter", refresh);
  el.addEventListener("mousedown", event => {
    if (!isReferenceClick(event)) return;
    const current = findTarget(true);
    // By line: in a callout the block drawn starts at the line's `>`.
    const lineOf = (pos: number) => view.state.doc.lineAt(pos).from;
    if (!current?.first || lineOf(current.from) !== lineOf(view.posAtDOM(box))) return;
    event.preventDefault();
    back(view, current);
  });
}
