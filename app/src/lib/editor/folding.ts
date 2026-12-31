// Heading folding, as in Obsidian: hover a heading for a toggle in the left
// margin; folding hides everything up to the next heading of the same or a
// higher level. The ranges come from lang-markdown's heading fold service.
// A callout folds its body under a chevron at its title's right end.
import { foldable, foldedRanges, foldEffect, foldService, syntaxTree, unfoldEffect } from "@codemirror/language";
import type { EditorState, Extension, Range, StateEffect } from "@codemirror/state";
import { Decoration, type DecorationSet, type EditorView, ViewPlugin, type ViewUpdate, WidgetType } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { calloutOf, hasFoldedCallout } from "../callout";
import { chevron } from "../icons/lineIcon";
import { holdsBlocks } from "./codeBlocks";
import { pureWindowScroll, sameOuterViewport } from "./codeWindow";
import { parsedToEnd } from "./syntax";
import { renderedChanged, renderedRanges } from "./rendered";

const HEADING = /^(ATX|Setext)Heading(\d)$/;

/** Heading level of a Lezer Markdown heading node, or null. */
export function headingLevel(name: string): number | null {
  const m = HEADING.exec(name);
  return m ? +m[2] : null;
}

/** O(1) check for whether a heading node has a foldable section body,
 *  avoiding `@codemirror/lang-markdown`'s O(N) sibling walk to EOF. */
function headingHasBody(state: EditorState, node: SyntaxNode, level: number, lineEnd: number, lineFrom: number): boolean {
  if (node.to > lineEnd) return true;
  const next = node.nextSibling;
  if (next) {
    const nextLevel = headingLevel(next.name);
    if ((nextLevel === null || nextLevel > level) && next.to > lineEnd) return true;
  }
  if (node.parent?.name === "Document") return false;
  return foldable(state, lineFrom, lineEnd) !== null;
}

/** The fold hanging off the end of `line`, if it is folded. */
function foldedAfter(state: EditorState, lineEnd: number): { from: number; to: number } | null {
  let found: { from: number; to: number } | null = null;
  foldedRanges(state).between(lineEnd, lineEnd, (from, to) => {
    if (from === lineEnd) found = { from, to };
  });
  return found;
}

/** The effect that folds (or unfolds) the section of the heading on `pos`'s line. */
export function foldToggleAt(state: EditorState, pos: number): StateEffect<unknown> | null {
  const line = state.doc.lineAt(pos);
  const folded = foldedAfter(state, line.to);
  if (folded) return unfoldEffect.of(folded);
  const range = foldable(state, line.from, line.to);
  return range ? foldEffect.of(range) : null;
}

/** The effects that fold every heading's section (or unfold them all). */
export function allHeadingFolds(state: EditorState, fold: boolean): StateEffect<unknown>[] {
  const out: StateEffect<unknown>[] = [];
  if (fold) {
    // Fast O(B) monotonic stack for top-level Document headings; nested
    // headings fall back to `foldToggleAt`.
    const tree = syntaxTree(state);
    const stack: { level: number; lineEnd: number; outIdx: number }[] = [];
    let lastTo = 0;
    const closeAbove = (level: number, endPos: number) => {
      while (stack.length > 0 && stack[stack.length - 1].level >= level) {
        const open = stack.pop()!;
        if (endPos > open.lineEnd) {
          out[open.outIdx] = foldEffect.of({ from: open.lineEnd, to: endPos });
        }
      }
    };
    const root = tree.topNode;
    if (root.name === "Document") {
      for (let child = root.firstChild; child; child = child.nextSibling) {
        const level = headingLevel(child.name);
        if (level !== null) {
          closeAbove(level, lastTo);
          const line = state.doc.lineAt(child.from);
          if (foldedAfter(state, line.to) === null) {
            const idx = out.length;
            out.push(null as unknown as StateEffect<unknown>);
            stack.push({ level, lineEnd: line.to, outIdx: idx });
          }
          lastTo = child.to;
        } else {
          if (holdsBlocks(child.name)) {
            tree.iterate({
              from: child.from,
              to: child.to,
              enter: (node) => {
                if (!HEADING.test(node.name)) return holdsBlocks(node.name);
                const effect = foldToggleAt(state, node.from);
                if (effect?.is(foldEffect)) out.push(effect);
                return false;
              },
            });
          }
          lastTo = child.to;
        }
      }
      closeAbove(0, lastTo);
      return out.filter(Boolean);
    }
  }
  syntaxTree(state).iterate({
    enter: (node) => {
      if (!HEADING.test(node.name)) return holdsBlocks(node.name);
      const effect = foldToggleAt(state, node.from);
      if (effect?.is(foldEffect) === fold) out.push(effect);
      return false;
    },
  });
  return out;
}

/** Fold (or unfold) every heading in `view`'s note, parsed to the end first. */
export function foldAllHeadings(view: EditorView, fold: boolean) {
  const effects = allHeadingFolds(parsedToEnd(view.state, 1000), fold);
  if (effects.length) view.dispatch({ effects });
}

/** The lines (from 1) whose ranges are folded, to fold again next launch. */
export function foldedLines(state: EditorState): number[] {
  const out = new Set<number>();
  foldedRanges(state).between(0, state.doc.length, (from) => void out.add(state.doc.lineAt(from).number));
  return [...out].sort((a, b) => a - b);
}

/** The effects that fold `lines` again, where each still folds something. */
export function foldsAtLines(state: EditorState, lines: readonly number[]): StateEffect<unknown>[] {
  const out: StateEffect<unknown>[] = [];
  for (const n of lines) {
    if (n > state.doc.lines) continue;
    const line = state.doc.line(n);
    const range = foldable(state, line.from, line.to);
    if (range) out.push(foldEffect.of(range));
  }
  return out;
}

class FoldToggle extends WidgetType {
  constructor(readonly folded: boolean, readonly kind: "heading" | "callout" = "heading") {
    super();
  }
  eq(other: FoldToggle) {
    return other.folded === this.folded && other.kind === this.kind;
  }
  describe() {
    return `fold ${this.folded ? "closed" : "open"}`;
  }
  toDOM(view: EditorView) {
    const el = document.createElement("span");
    el.className = `${this.kind === "callout" ? "cm-callout-toggle" : "cm-fold-toggle"}${this.folded ? " folded" : ""}`;
    el.append(chevron());
    el.setAttribute("aria-label", `${this.folded ? "Unfold" : "Fold"} ${this.kind}`);
    el.addEventListener("mousedown", (e) => {
      e.preventDefault();
      const effect = foldToggleAt(view.state, view.posAtDOM(el));
      if (!effect) return;
      view.dispatch({ effects: effect.is(unfoldEffect) ? [effect, view.scrollSnapshot()] : effect });
    });
    return el;
  }
  ignoreEvent() {
    return true;
  }
}

const headingLine = Decoration.line({ class: "cm-heading-line" });

/** The deepest callout whose title is the line `lineStart`–`lineEnd`, if any. */
function calloutAt(state: EditorState, lineStart: number, lineEnd: number): SyntaxNode | null {
  if (!calloutOf(state.sliceDoc(lineStart, lineEnd))) return null;
  let found: SyntaxNode | null = null;
  syntaxTree(state).iterate({
    from: lineStart,
    to: lineEnd,
    enter: (node) => {
      if (node.name === "Blockquote" && state.doc.lineAt(node.from).from === lineStart) found = node.node;
    },
  });
  return found;
}

/** The outermost enclosing callout ancestor of `node`, if any. */
function outerCalloutOf(state: EditorState, node: SyntaxNode): SyntaxNode | null {
  let outer: SyntaxNode | null = null;
  for (let p = node.parent; p; p = p.parent) {
    if (p.name === "Blockquote" && calloutOf(state.doc.lineAt(p.from).text)) outer = p;
  }
  return outer;
}

/** What a callout's title line folds: the rest of the callout, if it has more lines. */
function calloutBody(state: EditorState, lineStart: number, lineEnd: number): { from: number; to: number } | null {
  const node = calloutAt(state, lineStart, lineEnd);
  const last = node && state.doc.lineAt(node.to);
  return last && last.from > lineEnd ? { from: lineEnd, to: last.to } : null;
}

const CALLOUT_CONTAINERS = /^(Document|BulletList|OrderedList|ListItem|Blockquote)$/;

const foldedCallout = Decoration.line({ class: "cm-callout-folded" });
const foldedNestedCallout = Decoration.line({ class: "cm-callout-nested-folded" });
const foldedNestedLastCallout = Decoration.line({ class: "cm-callout-nested-folded cm-callout-last" });

/** The folds a note opens with: each callout written `[!type]-` (including nested). */
export function startingFolds(state: EditorState, text = state.sliceDoc()): StateEffect<unknown>[] {
  if (!hasFoldedCallout(text)) return [];
  // Parsed to the end as the note opened (parsedToEnd).
  const tree = syntaxTree(state);
  const out: StateEffect<unknown>[] = [];
  tree.iterate({
    enter: (node) => {
      if (node.name !== "Blockquote") return CALLOUT_CONTAINERS.test(node.name);
      const line = state.doc.lineAt(node.from);
      if (calloutOf(line.text)?.folded) {
        const last = state.doc.lineAt(node.to);
        if (last.from > line.to) {
          out.push(foldEffect.of({ from: line.to, to: last.to }));
          return false;
        }
      }
      return true;
    },
  });
  return out;
}

/** The toggles for headings and callouts in `ranges`, from one walk of the tree. */
export function allFoldToggles(state: EditorState, ranges: readonly { from: number; to: number }[]): DecorationSet {
  const out: Range<Decoration>[] = [];
  // Multiple viewport ranges (e.g. split across a fold) can overlap the same
  // enclosing Blockquote; emit at most one toggle per line.
  const seen = new Set<number>();
  for (const { from, to } of ranges) {
    syntaxTree(state).iterate({
      from,
      to,
      enter: (node) => {
        const level = headingLevel(node.name);
        if (level !== null) {
          const line = state.doc.lineAt(node.from);
          if (!seen.has(line.from)) {
            const folded = foldedAfter(state, line.to) !== null;
            if (folded || headingHasBody(state, node.node, level, line.to, line.from)) {
              seen.add(line.from);
              out.push(headingLine.range(line.from));
              out.push(Decoration.widget({ widget: new FoldToggle(folded), side: -1 }).range(line.from));
            }
          }
          return false;
        }
        if (node.name === "Blockquote") {
          const line = state.doc.lineAt(node.from);
          const folded = foldedAfter(state, line.to) !== null;
          if (!seen.has(line.from) && calloutOf(line.text) && (folded || state.doc.lineAt(node.to).from > line.to)) {
            seen.add(line.from);
            const outer = outerCalloutOf(state, node.node);
            if (folded) {
              const deco = outer
                ? state.doc.lineAt(node.to).number === state.doc.lineAt(outer.to).number
                  ? foldedNestedLastCallout
                  : foldedNestedCallout
                : foldedCallout;
              out.push(deco.range(line.from));
            }
            out.push(Decoration.widget({ widget: new FoldToggle(folded, "callout"), side: -1 }).range(line.from));
          }
          return !folded;
        }
        return holdsBlocks(node.name);
      },
    });
  }
  return Decoration.set(out, true);
}

/** Line prefixes that can create or change a heading, callout, fence, or setext underline. */
const FOLD_LINE = /^[ \t]*(?:#|>|`|~|\$\$|\\\[|\\begin|[-=]+\s*$)/;

/** Whether `u` only edits non-empty body lines without touching heading, callout,
 *  fence, or setext syntax, so fold toggles only need position mapping. */
function foldEditIsPlain(u: ViewUpdate): boolean {
  if (!u.docChanged || renderedChanged(u) || foldedRanges(u.state) !== foldedRanges(u.startState)) return false;
  if (
    syntaxTree(u.state).length < u.view.viewport.to ||
    syntaxTree(u.startState).length < u.view.viewport.to - (u.state.doc.length - u.startState.doc.length)
  ) {
    return false;
  }
  let ok = true;
  u.changes.iterChanges((fromA, toA, fromB, _toB, inserted) => {
    if (!ok) return;
    if (u.startState.sliceDoc(fromA, toA).includes("\n") || inserted.toString().includes("\n")) {
      ok = false;
      return;
    }
    const lineBefore = u.startState.doc.lineAt(fromA);
    const lineAfter = u.state.doc.lineAt(fromB);
    if (
      lineBefore.number === 1 ||
      lineBefore.text.trim().length === 0 ||
      lineAfter.text.trim().length === 0 ||
      FOLD_LINE.test(lineBefore.text) ||
      FOLD_LINE.test(lineAfter.text)
    ) {
      ok = false;
    }
  });
  return ok;
}

export const folding: Extension = [
  foldService.of(calloutBody),
  ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      lastViewport: { from: number; to: number };
      constructor(view: EditorView) {
        this.decorations = allFoldToggles(view.state, renderedRanges(view));
        this.lastViewport = { from: view.viewport.from, to: view.viewport.to };
      }
      update(u: ViewUpdate) {
        const vp = u.view.viewport;
        const moved = pureWindowScroll(u);
        if (moved !== null && sameOuterViewport(u.state, this.lastViewport, vp, moved)) {
          this.lastViewport = { from: vp.from, to: vp.to };
          return;
        }
        if (foldEditIsPlain(u)) {
          this.decorations = this.decorations.map(u.changes);
          this.lastViewport = { from: vp.from, to: vp.to };
          return;
        }
        if (
          u.docChanged || renderedChanged(u) ||
          foldedRanges(u.state) !== foldedRanges(u.startState) ||
          syntaxTree(u.state) !== syntaxTree(u.startState)
        ) {
          this.decorations = allFoldToggles(u.state, renderedRanges(u.view));
        }
        this.lastViewport = { from: vp.from, to: vp.to };
      }
    },
    { decorations: (v) => v.decorations },
  ),
];
