import { patch } from "../pdf/vite.ts";
import type { Plugin } from "vite";

/** `@codemirror/lang-markdown` statically imports `@codemirror/lang-html`
 *  (which pulls in CSS and JS/TS/JSX/TSX Lezer parsers) for its default
 *  `markdown()` helper. Orchid's `setup.ts` builds Markdown support directly
 *  and lazy-loads `@codemirror/lang-html` only when a note contains HTML, but
 *  Rolldown's `$initial` chunk tagger still follows the unused static import
 *  edge. Pinned at 6.5.3; build fails if upstream changes. */
export function markdownPatches(): Plugin {
  return {
    name: "markdown-patches",
    apply: "build",
    transform(code, id) {
      if (!id.split("?")[0].endsWith("@codemirror/lang-markdown/dist/index.js")) return;
      return patch(
        code,
        [
          ["import { html, htmlCompletionSource } from '@codemirror/lang-html';", ""],
          ["const htmlNoMatch = /*@__PURE__*/html({ matchClosingTags: false });", "const htmlNoMatch = null;"],
        ],
        "markdown-patches",
      );
    },
  };
}

/** CodeMirror 6.13.1 reparses up to the previous partial tree's end on
 *  every edit, including 100k characters of idle lookahead. Keep the visible
 *  text and cursor covered, and let the idle worker restore the rest.
 *  Restart its pause during typing only when the viewport is already parsed. */
export function markdownTypingBudget(): Plugin {
  const from = "if (!newCx.work(20 /* Work.Apply */, upto))";
  const to = `if (upto != null && tr.docChanged && tr.newDoc.length >= 100000 &&
            (tr.isUserEvent("input.type") || tr.isUserEvent("delete") || tr.isUserEvent("format")) &&
            tr.startState.facet(language)?.name === "markdown") {
            const visibleEnd = Math.max(newCx.viewport.to, tr.newSelection.main.head);
            upto = Math.min(upto, visibleEnd + 4000);
        }
        ${from}`;
  return {
    name: "markdown-typing-budget",
    transform(code, id) {
      if (!id.split("?")[0].endsWith("@codemirror/language/dist/index.js")) return;
      return patch(code, [
        [from, to],
        [
          "if (update.docChanged || update.selectionSet) {",
          `if (update.docChanged && this.working && cx.treeLen >= this.view.viewport.to &&
            update.state.doc.length >= 100000 && update.state.facet(language)?.name === "markdown" &&
            typeof requestIdleCallback !== "undefined") {
            this.working();
            this.working = null;
        }
        if (update.docChanged || update.selectionSet) {`,
        ],
      ], "markdown-typing-budget");
    },
  };
}

/** CodeMirror's background parser waits 500 ms before each go where there is no
 *  `requestIdleCallback`, as in WebKit's web views: text scrolled or jumped to,
 *  and code whose language has just loaded, stood uncoloured that long. What's
 *  on screen is parsed at once instead, in short goes; text off screen, and
 *  any text within half a second of an edit, still waits. */
export function promptParsing(): Plugin {
  return {
    name: "prompt-parsing",
    transform(code, id) {
      if (!id.split("?")[0].endsWith("@codemirror/language/dist/index.js")) return;
      return patch(code, [
        [
          "if (cx.updateViewport(update.view.viewport) || this.view.viewport.to > cx.treeLen)\n            this.scheduleWork();",
          `if (update.docChanged)
            this.editedAt = Date.now();
        if (cx.updateViewport(update.view.viewport) || this.view.viewport.to > cx.treeLen)
            this.scheduleWork(!update.docChanged);`,
        ],
        [
          `scheduleWork() {
        if (this.working)
            return;`,
          `scheduleWork(soon = false) {
        soon = soon && typeof requestIdleCallback == "undefined" && !(Date.now() - this.editedAt < 500);
        if (this.working) {
            if (!soon || this.soon)
                return;
            this.working();
            this.working = null;
        }
        this.soon = soon;`,
        ],
        [
          "this.working = requestIdle(this.work);",
          `if (soon) {
                let timeout = setTimeout(this.work, 0);
                this.working = () => clearTimeout(timeout);
            }
            else
                this.working = requestIdle(this.work);`,
        ],
        ["Math.min(this.chunkBudget, 100 /* Work.Slice */,", "Math.min(this.chunkBudget, this.soon ? 25 : 100 /* Work.Slice */,"],
        [
          "if (this.chunkBudget > 0 && !(done && !viewportFirst))\n            this.scheduleWork();",
          "if (this.chunkBudget > 0 && !(done && !viewportFirst))\n            this.scheduleWork(this.soon && !done);",
        ],
        [".then(() => this.scheduleWork())", ".then(() => this.scheduleWork(true))"],
      ], "prompt-parsing");
    },
  };
}

/** CodeMirror waits a fixed 50 ms after `startCompletion` before asking for
 *  the list. A code block's kernel is asked at the keystroke (codeCompletion.ts),
 *  so that wait would be most of the list's delay. @codemirror/autocomplete is
 *  pinned (6.20.3), and the build stops if the code patched isn't as it was. */
export function completionPatches(): Plugin {
  const from = "let delay = this.pendingStart ? 50 : conf.activateOnTypingDelay;";
  const to = "let delay = this.pendingStart ? 0 : conf.activateOnTypingDelay;";
  return {
    name: "completion-patches",
    transform(code, id) {
      if (!id.split("?")[0].endsWith("@codemirror/autocomplete/dist/index.js")) return;
      return patch(code, [[from, to]], "completion-patches");
    },
  };
}

/** Obscure legacy modes in `@codemirror/language-data` (COBOL, MUMPS, Pig,
 *  Sieve, TiddlyWiki, etc.) that add dozens of chunks and metadata to `dist/`
 *  without being needed in Orchid. All modern Lezer languages and common
 *  systems/web/scientific legacy modes stay intact. */
const DROPPED_LEGACY_MODES = new Set([
  "apl", "asciiarmor", "asn1", "asterisk", "brainfuck", "cobol", "coffeescript",
  "crystal", "cypher", "d", "dtd", "dylan", "ebnf", "ecl", "eiffel", "factor",
  "fcl", "forth", "gas", "gherkin", "haxe", "idl", "livescript", "mbox", "mirc",
  "modelica", "mscgen", "mumps", "nsis", "ntriples", "oz", "pascal", "pig",
  "pug", "puppet", "q", "rpm", "sas", "sieve", "smalltalk", "solr", "sparql",
  "spreadsheet", "stylus", "tcl", "textile", "tiddlywiki", "tiki", "troff",
  "ttcn", "ttcn-cfg", "turtle", "vb", "vbscript", "velocity", "webidl",
  "xquery", "yacas", "z80",
]);

export function legacyModesTrim(): Plugin {
  return {
    name: "legacy-modes-trim",
    apply: "build",
    transform(code, id) {
      if (!id.split("?")[0].endsWith("@codemirror/language-data/dist/index.js")) return;
      let removed = 0;
      const next = code.replace(
        /\s*\/\*@__PURE__\*\/LanguageDescription\.of\(\{(?:(?!\/\*@__PURE__\*\/LanguageDescription\.of\()[\s\S])*?\n\s*\}\),?/g,
        (block) => {
          const m = /import\(['"]@codemirror\/legacy-modes\/mode\/([^'"]+)['"]\)/.exec(block);
          if (!m || !DROPPED_LEGACY_MODES.has(m[1])) return block;
          removed++;
          return "";
        },
      );
      if (removed === 0) throw new Error("legacy-modes-trim: matched no entries in @codemirror/language-data; update the plugin.");
      return next;
    },
  };
}

/** A notebook draws its selections itself (codeLayers.ts) and hides
 *  CodeMirror's selection layer, which still measured and drew its boxes on
 *  every move of a drag and every scroll with text selected. In a notebook it
 *  now has none. @codemirror/view is pinned (6.44.2), and the build stops if
 *  the code patched isn't as it was. Only the build: the dev server just
 *  draws the hidden boxes.
 *
 *  Elsewhere, it took the edges of the whole highlight from the first line
 *  drawn: with a quote, code block, callout or properties first, text further
 *  down was highlighted from that line's indent, not its own start. The edges
 *  are now always a plain line's (6px and 2px, CodeMirror's own `.cm-line`
 *  padding; lineEnds.ts ends its highlights at the same place). */
export function selectionLayerPatches(): Plugin {
  const from = "let markers = [], { main, ranges } = view.state.selection;";
  const to = `if (view.dom.classList.contains("cm-notebook")) return [];\n        ${from}`;
  const edges = `let lineElt = content.querySelector(".cm-line"), lineStyle = lineElt && window.getComputedStyle(lineElt);
    let leftSide = contentRect.left +
        (lineStyle ? parseInt(lineStyle.paddingLeft) + Math.min(0, parseInt(lineStyle.textIndent)) : 0);
    let rightSide = contentRect.right - (lineStyle ? parseInt(lineStyle.paddingRight) : 0);`;
  const plainEdges = "let leftSide = contentRect.left + 6, rightSide = contentRect.right - 2;";
  return {
    name: "selection-layer-patches",
    apply: "build",
    transform(code, id) {
      if (!id.split("?")[0].endsWith("@codemirror/view/dist/index.js")) return;
      return patch(code, [[from, to], [edges, plainEdges]], "selection-layer-patches");
    },
  };
}

/** Scrolling, CodeMirror waits until almost no drawn lines are left past the
 *  edge, then builds some 700 px of them in one frame, too much for a 120 Hz
 *  frame. Scrolling fast (over 60 px since the last measure) it now starts
 *  450 px from the edge, so each batch is smaller; slowly, as before, since
 *  many tiny batches cost more than they save. */
export function scrollBatchPatches(): Plugin {
  const margin = (bias: string) => `Math.min(${bias}, 250 /* VP.MaxCoverMargin */)`;
  const sooner = (bias: string) => `(${bias} > 60 ? 450 : ${bias})`;
  return {
    name: "scroll-batch-patches",
    apply: "build",
    transform(code, id) {
      if (!id.split("?")[0].endsWith("@codemirror/view/dist/index.js")) return;
      return patch(code, ["-bias", "bias"].map((bias) => [margin(bias), sooner(bias)]), "scroll-batch-patches");
    },
  };
}
