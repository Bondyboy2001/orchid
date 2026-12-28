// Drop-in replacement for CodeMirror's `syntaxHighlighting` that updates only
// the lines entering or leaving a scrolled `codeWindow` instead of re-walking
// the entire viewport with `highlightTree` on every scroll step.
import { type HighlightStyle, syntaxTree } from "@codemirror/language";
import { type Extension, Prec, type Range, type Text } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { type Highlighter, highlightTree } from "@lezer/highlight";
import { type LineSpan, replaceLines, sameOuterViewport, type ScrolledWindow, scrolledLines, windowScrollDelta } from "./codeWindow";

function crossesBoundary(deco: DecorationSet, doc: Text, ranges: readonly LineSpan[]): boolean {
  for (const [a, b] of ranges) {
    const rFrom = doc.line(a).from;
    const rTo = doc.line(b).to;
    let crossed = false;
    deco.between(rFrom, rTo, (dFrom, dTo) => {
      if (dFrom < rFrom || dTo > rTo) {
        crossed = true;
        return false;
      }
    });
    if (crossed) return true;
  }
  return false;
}

function updateScrolledDeco(
  deco: DecorationSet,
  tree: ReturnType<typeof syntaxTree>,
  highlighters: readonly Highlighter[],
  markFor: (cls: string) => Decoration,
  lineCache: Map<number, readonly Range<Decoration>[]>,
  doc: Text,
  oldVp: { from: number; to: number },
  newVp: { from: number; to: number },
  moved: readonly ScrolledWindow[],
): DecorationSet | null {
  let next = deco;
  for (const { gone, shown } of scrolledLines(doc, oldVp, newVp, moved)) {
    // Multi-line token crossing a removed edge: rebuild full viewport for exact spans.
    if (crossesBoundary(next, doc, gone)) return null;

    const add: Range<Decoration>[] = [];
    for (const [a, b] of shown) {
      for (let n = a; n <= b; n++) {
        const line = doc.line(n);
        if (line.from === line.to) continue;
        let cached = lineCache.get(line.from);
        if (!cached) {
          const built: Range<Decoration>[] = [];
          highlightTree(tree, highlighters, (f, t, cls) => {
            built.push(markFor(cls).range(f, t));
          }, line.from, line.to);
          cached = built;
          if (lineCache.size < 512) lineCache.set(line.from, cached);
        }
        for (let i = 0; i < cached.length; i++) add.push(cached[i]);
      }
    }
    next = replaceLines(next, doc, gone, add);
  }
  return next;
}

/** A `syntaxHighlighting` plugin for fixed `HighlightStyle`s that updates
 *  windowed code block scrolls incrementally (O(Δ lines) instead of O(viewport)). */
export function windowedSyntaxHighlighting(styles: readonly HighlightStyle[]): Extension {
  const highlighters: readonly Highlighter[] = styles;
  const styleModules = styles.flatMap((s) => (s.module ? [EditorView.styleModule.of(s.module)] : []));

  const plugin = Prec.high(
    ViewPlugin.fromClass(
      class {
        markCache: Record<string, Decoration> = Object.create(null);
        lineCache = new Map<number, readonly Range<Decoration>[]>();
        tree: ReturnType<typeof syntaxTree>;
        decorations: DecorationSet;
        decoratedTo: number;
        lastViewport: { from: number; to: number };

        constructor(view: EditorView) {
          this.tree = syntaxTree(view.state);
          this.decorations = this.buildDeco(view);
          this.decoratedTo = view.viewport.to;
          this.lastViewport = { from: view.viewport.from, to: view.viewport.to };
        }

        markFor = (cls: string): Decoration =>
          this.markCache[cls] || (this.markCache[cls] = Decoration.mark({ class: cls }));

        buildDeco(view: EditorView): DecorationSet {
          if (!highlighters.length || !this.tree.length) return Decoration.none;
          const out: Range<Decoration>[] = [];
          for (const { from, to } of view.visibleRanges) {
            highlightTree(this.tree, highlighters, (f, t, cls) => {
              out.push(this.markFor(cls).range(f, t));
            }, from, to);
          }
          return Decoration.set(out, true);
        }

        update(u: ViewUpdate) {
          const tree = syntaxTree(u.state);
          const vp = u.view.viewport;
          const decoratedToMapped = u.changes.mapPos(this.decoratedTo, 1);
          if (u.docChanged) this.lineCache.clear();

          if (tree.length < vp.to && tree.type === this.tree.type && decoratedToMapped >= vp.to) {
            this.decorations = this.decorations.map(u.changes);
            this.decoratedTo = decoratedToMapped;
            this.lastViewport = { from: vp.from, to: vp.to };
            return;
          }

          if (this.tryIncremental(u, tree, vp)) return;

          if (tree !== this.tree || u.viewportChanged || u.transactions.some((tr) => tr.reconfigured)) {
            if (tree !== this.tree) this.lineCache.clear();
            this.tree = tree;
            this.decorations = this.buildDeco(u.view);
            this.decoratedTo = vp.to;
          }
          this.lastViewport = { from: vp.from, to: vp.to };
        }

        tryIncremental(u: ViewUpdate, tree: ReturnType<typeof syntaxTree>, vp: { from: number; to: number }): boolean {
          if (tree !== this.tree || u.docChanged || u.transactions.some((tr) => tr.reconfigured)) return false;
          if (!u.viewportChanged) {
            this.lastViewport = { from: vp.from, to: vp.to };
            return true;
          }
          const moved = windowScrollDelta(u.startState, u.state);
          if (moved === null || !sameOuterViewport(u.state, this.lastViewport, vp, moved)) return false;
          const updated = moved.length
            ? updateScrolledDeco(this.decorations, tree, highlighters, this.markFor, this.lineCache, u.state.doc, this.lastViewport, vp, moved)
            : this.decorations;
          if (!updated) return false;
          this.decorations = updated;
          this.decoratedTo = vp.to;
          this.lastViewport = { from: vp.from, to: vp.to };
          return true;
        }
      },
      { decorations: (v) => v.decorations },
    ),
  );

  return [...styleModules, plugin];
}
