// Editor look: readable measure, Obsidian-like live preview styling. Colours
// come from the CSS variables in app.css.
import { markdownLanguage } from "@codemirror/lang-markdown";
import { HighlightStyle } from "@codemirror/language";
import { EditorView, ViewPlugin } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";
import { GUTTER, LINE_HEIGHT, TABLE } from "./noteLayout";
import { fencedMarkdown } from "./syntax";

/** The note's own Markdown styling. Every lang-markdown language shares the
 *  scope, so it covers the note but not code blocks (Markdown in one has a
 *  language of its own; see setup.ts). */
export const orchidHighlight = HighlightStyle.define([
  { tag: t.strong, fontWeight: "700", color: "var(--md-bold)" },
  { tag: t.emphasis, fontStyle: "italic", color: "var(--md-italic)" },
  { tag: t.strikethrough, textDecoration: "line-through" },
  { tag: t.link, class: "cm-md-link" },
  { tag: t.url, color: "var(--fg-muted)" },
  { tag: t.processingInstruction, class: "cm-md-mark" },
  // Frontmatter.
  { tag: t.meta, color: "var(--fg)" },
  { tag: t.monospace, fontFamily: "var(--font-mono)", fontVariantLigatures: "none" },
  { tag: t.quote, class: "cm-md-quote" },
  { tag: t.comment, color: "var(--fg-muted)" },
  { tag: t.keyword, color: "var(--code-keyword)" },
  { tag: t.string, color: "var(--code-string)" },
  { tag: t.number, color: "var(--code-number)" },
  { tag: [t.function(t.variableName), t.definition(t.variableName)], color: "var(--code-function)" },
], { scope: markdownLanguage });

/** Markdown inside a fenced code block, scoped to `fencedMarkdown` so it
 *  never touches the note's own Markdown (or Raw view) and stays identical in
 *  both the editor and `CodeBlock.svelte`. */
const fencedMarkdownHighlight = HighlightStyle.define([
  ...([t.heading1, t.heading2, t.heading3, t.heading4, t.heading5, t.heading6] as const).map((tag, i) => ({
    tag, color: `var(--h${i + 1})`, fontWeight: "var(--heading-weight)",
  })),
  { tag: t.strong, fontWeight: "700", color: "var(--md-bold)" },
  { tag: t.emphasis, color: "var(--md-italic)" },
  { tag: t.strikethrough, textDecoration: "line-through" },
  { tag: t.link, color: "var(--accent)" },
  { tag: t.url, color: "var(--fg-muted)" },
  { tag: t.monospace, color: "var(--code-string)", fontFamily: "var(--font-mono)", fontVariantLigatures: "none" },
  { tag: t.quote, color: "var(--fg-muted)" },
], { scope: fencedMarkdown });

/** Code colours for source files and fenced code blocks, as Cursor's own
 *  themes give them: a function in one colour where it's defined and where
 *  it's called, macros and decorators with it; types, constants and fields in
 *  another; operators plain. Nothing in code is slanted. */
export const codeHighlight = HighlightStyle.define([
  { tag: [t.keyword, t.controlKeyword, t.moduleKeyword, t.operatorKeyword, t.definitionKeyword, t.modifier], color: "var(--code-keyword)", fontWeight: "var(--code-keyword-weight)" },
  { tag: t.self, color: "var(--code-self)" },
  // Built-in names emitted by StreamLanguage modes (Shell, R, Zig, Stan,
  // Octave/MATLAB, Scheme, PowerShell…), matching Python's `.cm-builtin`.
  { tag: t.standard(t.variableName), color: "var(--code-function)" },
  // Types (`i32`, `String`, `Vec<T>`), constants (`true`, `None`), CSS class
  // selectors (`.box`), Rust's lifetimes and labels, a shell's `$name`.
  { tag: [t.typeName, t.className, t.definition(t.className), t.namespace, t.bool, t.null, t.atom, t.labelName, t.special(t.variableName)], color: "var(--code-type, var(--code-property))" },
  {
    tag: [t.operator, t.compareOperator, t.logicOperator, t.arithmeticOperator, t.bitwiseOperator, t.updateOperator, t.definitionOperator],
    color: "var(--code-operator)", fontWeight: "var(--code-operator-weight)",
  },
  { tag: [t.string, t.special(t.string), t.regexp, t.character], color: "var(--code-string)" },
  { tag: [t.escape], color: "var(--code-escape)" },
  // `t.unit` (`px`, `%`) inherits from `t.keyword` in @lezer/highlight, so
  // override it here to stay uniform with its number; `t.color` handles `#hex`.
  { tag: [t.number, t.unit, t.color], color: "var(--code-number)" },
  // Functions and macros (`println!`), defined or called.
  { tag: [t.function(t.variableName), t.function(t.definition(t.variableName)), t.function(t.propertyName), t.macroName], color: "var(--code-function)" },
  { tag: t.propertyName, color: "var(--code-property)" },
  { tag: t.attributeName, color: "var(--code-attribute)" },
  { tag: t.tagName, color: "var(--code-tag)" },
  { tag: t.angleBracket, color: "var(--code-escape)" },
  { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], color: "var(--code-comment, var(--fg-muted))" },
  { tag: [t.meta, t.processingInstruction, t.annotation], color: "var(--code-meta)" },
  { tag: t.inserted, color: "var(--success)" },
  { tag: t.deleted, color: "var(--danger)" },
  { tag: t.changed, color: "var(--warn, var(--code-meta))" },
  { tag: t.invalid, color: "var(--danger)" },
]);

/** A note's colours, its code's too, but for those of `extraCodeHighlights`. */
export const noteHighlights = [orchidHighlight, fencedMarkdownHighlight, codeHighlight];

/** Extra scoped HighlightStyles registered by languages whose grammars need
 *  rules outside `codeHighlight` (fenced Markdown, Typst, Lean, and
 *  StreamLanguage modes whose `def` tag marks declarations). */
const scopedCodeStyles = new Map<string, HighlightStyle>([["Markdown", fencedMarkdownHighlight]]);

export function registerCodeHighlight(name: string, style: HighlightStyle) {
  scopedCodeStyles.set(name, style);
}

export function codeHighlightsFor(name: string): readonly HighlightStyle[] {
  const extra = scopedCodeStyles.get(name);
  return extra ? [extra, codeHighlight] : [codeHighlight];
}

export function extraCodeHighlights(): readonly HighlightStyle[] {
  const out: HighlightStyle[] = [];
  for (const [name, style] of scopedCodeStyles) {
    if (name !== "Markdown") out.push(style);
  }
  return out;
}

/** Python's built-in names, Rust's types and IPython magics (`%%time`, builtins.ts). */
const builtinStyle = {
  ".cm-builtin, .cm-builtin *": { color: "var(--code-function)" },
  // Over what the grammar says: `Some(x)` is no function.
  ".cm-type, .cm-type *": { color: "var(--code-type, var(--code-property))" },
  ".cm-keyword, .cm-keyword *": { color: "var(--code-keyword)" },
  ".cm-number, .cm-number *": { color: "var(--code-number)" },
  ".cm-self, .cm-self *": { color: "var(--code-self)" },
  ".cm-magic, .cm-magic *": { color: "var(--code-meta)", fontWeight: "var(--code-keyword-weight)" },
};

/** The text's width: readable, unless NoteView sets `--measure` to the
 *  pane's for Readable line length off. */
const MEASURE = "var(--measure, 56rem)";
/** `--pane`: the width between the gutters, for what spans the pane (a wide
 *  table, a notebook slider). Measured, not `cqw`: WebKit, laying out a
 *  scroller inside a size container, loses its scroll position (scrolling
 *  jumps back near a note's end, and split view's sides drift apart). */
export const paneWidth = ViewPlugin.define((view) => {
  const scroller = view.scrollDOM;
  let width = -1;
  const observer = new ResizeObserver(() => {
    const style = getComputedStyle(scroller);
    const next = scroller.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    if (next === width) return;
    width = next;
    scroller.style.setProperty("--pane", `${next}px`);
  });
  observer.observe(scroller);
  return { destroy: () => observer.disconnect() };
});

/** The completion list (and any tooltip): a raised card of interface-font rows. */
const completionList = {
  ".cm-tooltip": {
    border: "1px solid var(--border)", backgroundColor: "var(--bg-raised)", borderRadius: "var(--radius-lg)",
    boxShadow: "var(--shadow-menu)", overflow: "hidden",
    // Beside a live website (`popupSpace.ts`), only the room it leaves.
    boxSizing: "border-box", maxWidth: "var(--popup-room, none)",
  },
  // As specific as CodeMirror's own rules for it (monospace, no padding), to win.
  ".cm-tooltip.cm-tooltip-autocomplete > ul": {
    padding: "var(--list-pad)", fontFamily: "var(--font-ui)",
    maxHeight: "calc(var(--row) * var(--ui-scale) * 8 + 2 * var(--list-pad))",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li": {
    display: "flex", alignItems: "center", minHeight: "calc(var(--row) * var(--ui-scale))",
    padding: "0 var(--row-pad)", borderRadius: "var(--radius-md)",
  },
  ".cm-tooltip-autocomplete > ul > li[aria-selected]": { backgroundColor: "var(--accent-soft)", color: "var(--fg)" },
  // Code's names, as Lapce lists them: a kind icon, the letters typed picked out.
  ".cm-kindIcon": {
    width: "var(--icon-size)", height: "var(--icon-size)", flexShrink: "0", marginRight: "var(--gap)",
    fill: "none", stroke: "currentColor", strokeWidth: "1.75", strokeLinecap: "round", strokeLinejoin: "round",
  },
  // The letters typed in a name, and the parameter being written: picked out.
  ".cm-completionMatchedText, .cm-signature-active": { textDecoration: "none", color: "var(--accent)", fontWeight: "700" },
  // What a call takes, above it: its parameters in the code's font, the one
  // being written picked out.
  ".cm-tooltip.cm-tooltip-above:has(> .cm-signature)": { marginTop: "-4px" },
  ".cm-signature": {
    fontFamily: "var(--font-mono)", fontVariantLigatures: "none", fontSize: "0.9em", padding: "4px var(--row-pad)",
    color: "var(--fg-muted)", whiteSpace: "pre-wrap", maxWidth: "min(80ch, 90vw)",
  },
  // A name's docs, with ⌥ held (codeDocs.ts).
  ".cm-code-docs-target": {
    textDecoration: "underline dotted color-mix(in srgb, var(--accent) 65%, transparent)",
    textUnderlineOffset: "2px",
    cursor: "pointer",
  },
  ".cm-code-docs": {
    boxSizing: "border-box", width: "max-content", maxWidth: "min(620px, 92vw, var(--popup-room, 92vw))", maxHeight: "min(46vh, 420px)",
    overflow: "auto", overscrollBehavior: "contain", padding: "10px 14px",
    fontFamily: "var(--font-ui)", fontSize: "var(--code-size)", lineHeight: "1.5", color: "var(--fg)",
    whiteSpace: "normal", overflowWrap: "anywhere", userSelect: "text", WebkitUserSelect: "text", cursor: "auto",
  },
  ".cm-code-docs :is(p, pre, h4, ul, ol, table, blockquote)": { margin: "0 0 8px" },
  ".cm-code-docs > :last-child, .cm-code-docs li > :last-child": { marginBottom: "0" },
  ".cm-code-docs h4": { marginTop: "12px", fontSize: "1em", fontWeight: "600" },
  ".cm-code-docs :is(ul, ol)": { paddingLeft: "20px" },
  ".cm-code-docs blockquote": { paddingLeft: "12px", color: "var(--fg-muted)" },
  ".cm-code-docs td": { padding: "2px 12px 2px 0", verticalAlign: "top" },
  ".cm-code-docs :is(pre, code)": { fontFamily: "var(--font-mono)", fontVariantLigatures: "none", fontSize: "1em" },
  ".cm-code-docs pre": { whiteSpace: "pre-wrap", lineHeight: "1.45" },
  // Examples, set apart from the signature at the top.
  ".cm-code-docs pre:not(:first-child)": { padding: "8px 10px", borderRadius: "var(--radius-md)", backgroundColor: "var(--bg-alt)" },
  ".cm-code-docs a": { color: "var(--accent)", textDecoration: "none", cursor: "pointer" },
  ".cm-code-docs a:hover": { textDecoration: "underline" },
  // What's wrong where the pointer rests (languageServer.ts).
  ".cm-lsp-hover": {
    maxWidth: "460px", maxHeight: "220px", overflow: "auto", padding: "6px 10px",
    fontFamily: "var(--font-ui)", fontSize: "var(--code-size)", lineHeight: "1.45",
    color: "var(--fg)", backgroundColor: "var(--bg-alt)",
    display: "flex", flexDirection: "column", gap: "6px",
  },
  ".cm-lsp-hover-code": {
    margin: "0", whiteSpace: "pre-wrap", fontFamily: "var(--font-mono)", fontVariantLigatures: "none",
    fontSize: "var(--code-size)", lineHeight: "1.4",
  },
  ".cm-lsp-hover-diag": {
    whiteSpace: "pre-wrap", padding: "3px 6px", borderRadius: "4px", lineHeight: "1.4",
  },
  ".cm-lsp-hover-diag-error": {
    color: "var(--danger)", backgroundColor: "color-mix(in srgb, var(--danger) 10%, transparent)",
  },
  ".cm-lsp-hover-diag-warning": {
    color: "var(--fg)", backgroundColor: "color-mix(in srgb, var(--accent) 12%, transparent)",
  },
  ".cm-lsp-hover-diag-info": {
    color: "var(--fg)", backgroundColor: "color-mix(in srgb, var(--fg) 7%, transparent)",
    fontFamily: "var(--font-mono)", fontVariantLigatures: "none",
  },
  ".cm-lsp-diag-error": {
    textDecoration: "underline wavy var(--danger)", textUnderlineOffset: "2px",
  },
  ".cm-lsp-diag-warning": {
    textDecoration: "underline wavy var(--accent)", textUnderlineOffset: "2px",
  },
  ".cm-lsp-diag-info": {
    textDecoration: "underline dotted var(--fg-muted)", textUnderlineOffset: "2px",
  },
  // Code's names in the code's font, as in Lapce (links and tags keep the interface's).
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li.cm-codeName": { fontFamily: "var(--font-mono)", fontVariantLigatures: "none" },
};

/** The bracket at the caret and its partner, in a source file or a code block. */
const matchingBracket = {
  "&.cm-focused .cm-matchingBracket": { backgroundColor: "color-mix(in srgb, var(--fg) 12%, transparent)" },
};

/** Source files: monospace, full width, line numbers. */
export const sourceTheme = EditorView.theme({
  "&": { height: "100%", fontSize: "var(--code-size)", backgroundColor: "var(--bg)", color: "var(--fg)" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: "var(--font-mono)", fontVariantLigatures: "none", lineHeight: "1.55" },
  ".cm-content": { padding: "0.75rem 0", caretColor: "var(--accent)" },
  ".cm-cursor": { borderLeftColor: "var(--accent)", borderLeftWidth: "2px" },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground": { backgroundColor: "var(--selection) !important" },
  ".cm-gutters": { backgroundColor: "var(--bg)", color: "var(--fg-muted)", border: "0", paddingLeft: "0.5rem" },
  ".cm-activeLine": { backgroundColor: "color-mix(in srgb, var(--bg-alt) 70%, transparent)" },
  "&.cm-selecting .cm-activeLine": { backgroundColor: "transparent" },
  ".cm-activeLineGutter": { backgroundColor: "transparent", color: "var(--fg)" },
  ".cm-foldGutter .cm-gutterElement": { cursor: "pointer", padding: "0 4px", color: "var(--fg-faint)" },
  ".cm-foldGutter .cm-gutterElement:hover": { color: "var(--fg)" },
  // One line tall (the scroller's line height), so the chevron is level with the number.
  ".cm-foldMarker": { display: "flex", alignItems: "center", justifyContent: "center", width: "var(--icon-size)", height: "1.55em" },
  ".cm-foldMarker svg": { width: "var(--icon-size)", height: "var(--icon-size)", fill: "none", stroke: "currentColor", strokeWidth: "1.75", strokeLinecap: "round", strokeLinejoin: "round", transition: "transform 0.1s" },
  ".cm-foldMarker.open svg": { transform: "rotate(90deg)" },
  // Folded code stands out: a plum chevron and a plum "…" you can click to unfold.
  ".cm-foldMarker:not(.open)": { color: "var(--accent)" },
  // A folded range is just its "…", in the accent colour: click it to unfold.
  // (CodeMirror's own placeholder draws a grey box: clear it.)
  ".cm-foldPlaceholder": {
    backgroundColor: "transparent", border: "0", borderRadius: "0", padding: "0",
    color: "var(--accent)", margin: "0 0.2em", cursor: "pointer",
  },
  ...matchingBracket,
  ...completionList,
  ...builtinStyle,
});

export const orchidTheme = EditorView.theme({
  ...matchingBracket,
  "&": { height: "100%", fontSize: "var(--text-size)", backgroundColor: "var(--bg)", color: "var(--fg)" },
  "&.cm-focused": { outline: "none" },
  // The side gutter is on the scroller: CodeMirror draws whole-line
  // selection from the content's edge, so padding there would show as
  // highlight beside the text. It also holds a heading's fold toggle, which
  // hangs 26px off the text: any less and it juts out of a narrow pane.
  ".cm-scroller": { fontFamily: "var(--font-text)", lineHeight: `${LINE_HEIGHT}`, padding: `0 ${GUTTER}rem` },
  ".cm-content": { maxWidth: MEASURE, margin: "0 auto", padding: "2rem 0", caretColor: "var(--accent)" },
  ".cm-cursor": { borderLeftColor: "var(--accent)", borderLeftWidth: "2px" },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-cell-editing::selection, .cm-cell-editing ::selection": { backgroundColor: "var(--selection) !important" },
  ".cm-h1": { fontSize: "var(--h1-size)", lineHeight: "1.3", paddingTop: "0.4em", letterSpacing: "-0.02em", color: "var(--h1)" },
  ".cm-h2": { fontSize: "var(--h2-size)", lineHeight: "1.3", paddingTop: "0.3em", letterSpacing: "-0.01em", color: "var(--h2)" },
  ".cm-h3": { fontSize: "var(--h3-size)", color: "var(--h3)" },
  ".cm-h4": { fontSize: "var(--h4-size)", color: "var(--h4)" },
  ".cm-h5": { fontSize: "var(--h5-size)", color: "var(--h5)" },
  ".cm-h6": { fontSize: "var(--h6-size)", color: "var(--h6)" },
  // Bold and italic in a heading keep its colour (only weight and slant change).
  ".cm-h1, .cm-h2, .cm-h3, .cm-h4, .cm-h5, .cm-h6": { fontWeight: "var(--heading-weight)", "--md-bold": "currentColor", "--md-italic": "currentColor", "--math": "currentColor" },
  // Links: lighter than the heavy body text, with a clear thin underline, so
  // they never read as bold.
  ".cm-wikilink, .cm-link, .cm-citation, .cm-cross-reference": {
    color: "var(--accent)", cursor: "pointer", fontWeight: "400",
    textDecoration: "underline", textDecorationColor: "color-mix(in srgb, var(--accent) 55%, transparent)",
    textDecorationThickness: "1px", textUnderlineOffset: "3px",
  },
  ":is(.cm-h1, .cm-h2, .cm-h3, .cm-h4, .cm-h5, .cm-h6) :is(.cm-wikilink, .cm-link)": { fontWeight: "inherit" },
  ".cm-hashtag": { color: "var(--accent)", cursor: "pointer" },
  // Links to files that don't exist (yet): faded, as in Obsidian.
  ".cm-wikilink.cm-unresolved, .cm-link.cm-unresolved": { opacity: "0.6", textDecorationStyle: "dotted" },
  // A footnote's raised number, and the same number before its definition.
  ".cm-footnote-ref": { color: "var(--accent)", cursor: "pointer", fontSize: "0.72em", lineHeight: "0", verticalAlign: "super", padding: "0 0.02em 0 0.08em", fontVariantNumeric: "tabular-nums" },
  ".cm-footnote-ref.cm-unresolved": { opacity: "0.6", cursor: "default" },
  ".cm-footnote-num": { color: "var(--accent)", cursor: "pointer", fontVariantNumeric: "tabular-nums", marginRight: "0.45em" },
  // Block IDs (`^some-id`) on headings and paragraphs: always the same small
  // muted monospace look (sized from `--text-size`, not `em`, so heading IDs
  // stay as small as paragraph ones).
  ".cm-block-id": {
    fontFamily: "var(--font-mono)",
    fontSize: "calc(var(--text-size) * 0.72)",
    fontWeight: "400",
    fontStyle: "normal",
    letterSpacing: "0",
    color: "var(--fg-faint)",
    verticalAlign: "middle",
  },
  ".cm-highlight": { backgroundColor: "var(--mark)", borderRadius: "2px" },
  ".cm-sub": { fontSize: "0.75em", lineHeight: "0", verticalAlign: "sub" },
  ".cm-sup": { fontSize: "0.75em", lineHeight: "0", verticalAlign: "super" },
  ".cm-underline": { textDecoration: "underline", textUnderlineOffset: "2px" },
  ".cm-strike": { textDecoration: "line-through" },
  ".cm-strong": { fontWeight: "700", color: "var(--md-bold)" },
  ".cm-em": { fontStyle: "italic", color: "var(--md-italic)" },
  ".cm-kbd": {
    fontFamily: "var(--font-mono)", fontSize: "0.85em",
    padding: "0.1em 0.35em", borderRadius: "4px",
    border: "1px solid var(--border)", backgroundColor: "var(--bg-alt)",
    boxShadow: "0 1px 0 var(--border)",
  },
  ".cm-comment": { color: "var(--fg-muted)", opacity: "0.7" },
  // Over the syntax colour of the comment token inside it (teal, as in code).
  ".cm-comment *": { color: "inherit" },
  // A chip in the theme's code colours, a hair smaller than the text
  // (monospace runs wide). The edge is a shadow, so it adds no width. A chip
  // that wraps keeps its ends on both lines.
  ".cm-inline-code": {
    fontFamily: "var(--font-mono)",
    fontVariantLigatures: "none",
    fontSize: "0.93em",
    color: "var(--code-inline-fg)",
    // Translucent, like every background on the text: CodeMirror draws the
    // selection behind the text, so an opaque one would hide it.
    backgroundColor: "var(--code-inline-bg)",
    boxShadow: "inset 0 0 0 1px var(--code-inline-border)",
    borderRadius: "var(--code-inline-radius)",
    padding: "0.14em 0.4em",
    boxDecorationBreak: "clone",
    WebkitBoxDecorationBreak: "clone",
  },
  // Its backticks, shown while the cursor is on the line: in the note's ink,
  // a touch heavy (a backtick is a thin glyph), as plain as Obsidian's.
  ".cm-inline-code .cm-md-mark": { color: "var(--fg)", fontWeight: "700" },
  // Fenced code, one line decoration per line: left and right edges are plain
  // borders (lighter to rasterize in WKWebView than inset shadows on every
  // interior line); top/bottom edges and the block's drop shadow live
  // only on the block's first and last lines.
  ".cm-codeblock": {
    "--cb-edge": "var(--code-block-border)",
    "--cb-top": "0 0 transparent",
    "--cb-bottom": "0 0 transparent",
    "--cb-drop": "0 0 transparent",
    // Room for line numbers up to 99, and a gap after them.
    "--code-gutter": "3.5ch",
    fontFamily: "var(--font-mono)",
    // No code ligatures (as in every code view: each sets it, since the
    // `font` shorthand resets it): == != -> >= stay two characters.
    fontVariantLigatures: "none",
    fontSize: "var(--code-size)",
    backgroundColor: "var(--code-block-bg)",
    borderLeft: "1px solid var(--cb-edge)",
    borderRight: "1px solid var(--cb-edge)",
    paddingLeft: "calc(var(--code-block-inset) - 1px)",
    paddingRight: "calc(var(--code-block-inset) - 1px)",
    boxShadow: "none",
  },
  // Its selection is drawn over the text with a translucent tint (codeLayers.ts).
  // No mix-blend-mode: on macOS WKWebView, blending a growing overlay over
  // shadowed code lines forces full-area backdrop compositing on every drag step.
  ".cm-code-selection-layer": { pointerEvents: "none" },
  ".cm-code-selection-group": { position: "absolute", left: "0", top: "0" },
  ".cm-code-selection": { position: "absolute", backgroundColor: "var(--selection)" },
  // The fences, away from the cursor: there, but not seen.
  ".cm-fence-hidden, .cm-fence-hidden *": { color: "transparent !important" },
  ".cm-codeblock-first": {
    paddingTop: "var(--code-block-pad)",
    borderTopLeftRadius: "var(--code-block-radius)",
    borderTopRightRadius: "var(--code-block-radius)",
    "--cb-top": "inset 0 1px var(--cb-edge)",
    boxShadow: "inset 0 1px var(--cb-edge)",
  },
  ".cm-codeblock-last": {
    paddingBottom: "var(--code-block-pad)",
    borderBottomLeftRadius: "var(--code-block-radius)",
    borderBottomRightRadius: "var(--code-block-radius)",
    "--cb-bottom": "inset 0 -1px var(--cb-edge)",
    "--cb-drop": "var(--code-block-drop)",
    boxShadow: "inset 0 -1px var(--cb-edge), var(--code-block-drop)",
  },
  ".cm-codeblock-first.cm-codeblock-last": {
    boxShadow: "inset 0 1px var(--cb-edge), inset 0 -1px var(--cb-edge), var(--code-block-drop)",
  },
  // Output joins its block: square corners where they meet, and no drop:
  // the output's well shades its own top (CellOutput.svelte).
  ".cm-codeblock-last.cm-cell-has-output": {
    borderBottomLeftRadius: "0",
    borderBottomRightRadius: "0",
    "--cb-drop": "0 0 transparent",
    boxShadow: "inset 0 -1px var(--cb-edge)",
  },
  ".cm-codeblock-first.cm-codeblock-last.cm-cell-has-output": {
    boxShadow: "inset 0 1px var(--cb-edge), inset 0 -1px var(--cb-edge)",
  },
  ...builtinStyle,
  // Code lines carry their numbers in a gutter inside the block's inset: drawn
  // by CSS, so they can't be selected, copied or typed into.
  ".cm-code-numbered": { position: "relative", paddingLeft: "calc(var(--code-block-inset) + var(--code-gutter) - 1px)" },
  ".cm-cell-error-line.cm-code-numbered::before": { color: "var(--danger)" },
  ".cm-code-numbered::before": {
    content: "attr(data-ln)",
    position: "absolute",
    left: "calc(var(--code-block-inset) - 1px)",
    width: "calc(var(--code-gutter) - 1ch)",
    textAlign: "right",
    color: "var(--fg-faint)",
    fontStyle: "normal",
    fontWeight: "normal",
    userSelect: "none",
    pointerEvents: "none",
  },
  // Code that doesn't wrap (codeScroll.ts): each line runs on and is clipped
  // inside the box's edges, which are borders here (a shadow is drawn under
  // the text, which would cover it); the padding gives back their pixel. Its
  // number covers the gutter the text scrolls under, in the line's own colour.
  // Its width is the note's, never its text's: a long line would otherwise
  // hold the note open past a narrow pane.
  ".unwrapped-code & .cm-code-numbered": {
    contain: "inline-size",
    whiteSpace: "pre",
    overflowWrap: "normal",
    wordBreak: "normal",
    overflowX: "clip",
    borderLeft: "1px solid var(--cb-edge)",
    borderRight: "1px solid var(--cb-edge)",
    paddingLeft: "calc(var(--code-block-inset) + var(--code-gutter) - 1px)",
    paddingRight: "calc(var(--code-block-inset) - 1px)",
    isolation: "isolate",
  },
  ".unwrapped-code & .cm-code-numbered.cm-codeblock-first, .unwrapped-code & .cm-code-numbered.cm-codeblock-last": {
    boxShadow: "var(--cb-top), var(--cb-bottom), var(--cb-drop)",
  },
  ".unwrapped-code & .cm-code-numbered::before": {
    left: "0",
    top: "0",
    bottom: "0",
    boxSizing: "border-box",
    width: "calc(var(--code-block-inset) + var(--code-gutter) - 1px)",
    // Over the code, whose transform would otherwise paint it on top.
    zIndex: "1",
    paddingTop: "inherit",
    paddingRight: "1ch",
    backgroundColor: "inherit",
    borderTopLeftRadius: "inherit",
    borderBottomLeftRadius: "inherit",
  },
  ".unwrapped-code & .cm-code-numbered.cm-codeblock-first::before, .unwrapped-code & .cm-code-numbered.cm-codeblock-last::before": {
    // The box's top or bottom edge, on a line that has one: not its drop,
    // which this, drawn over the code, would cast onto it.
    boxShadow: "var(--cb-top), var(--cb-bottom)",
  },
  // A box, so it can be moved by a transform (codeScroll.ts).
  ".unwrapped-code & .cm-code-run": { display: "inline-block" },
  ".cm-cursor-away .cm-cursorLayer": { visibility: "hidden" },
  // The cursor or selection on code past a block's edge is clipped there:
  // drawn past the editor's, it would let the whole note scroll sideways.
  ".unwrapped-code & .cm-layer": { right: "0", overflowX: "clip" },
  // The cursor blinks by its visibility, not CodeMirror's opacity: WebKit
  // draws an opacity animation on a layer of its own, which that clip (on a
  // box with no height) then hides whole, the cursor with it.
  "@keyframes cm-blink": { "0%": {}, "50%": { visibility: "hidden" }, "100%": {} },
  "@keyframes cm-blink2": { "0%": {}, "50%": { visibility: "hidden" }, "100%": {} },
  // The fence lines are the code's size, their info string a faint label,
  // indented past the numbers' gutter so fences and code start level.
  ".cm-fence": {
    color: "var(--fg-faint)",
    paddingLeft: "calc(var(--code-block-inset) + var(--code-gutter) - 1px)",
    paddingRight: "calc(var(--code-block-inset) - 1px)",
  },
  // A code block's controls sit at its first line's right edge,
  // always in view. Just the icons: no
  // button box at rest to draw attention away from the code; hover tints them
  // as it does every other icon button, and focus keeps a ring.
  ".cm-cell-first": { position: "relative" },
  // The widget itself takes no room at the block's first position (so it
  // doesn't move the caret there); the controls inside it are placed at the
  // line's right edge.
  ".cm-cell-host": { display: "inline-block", width: "0", height: "0" },
  // A notebook cell's: a block of no height right over its first line of code.
  ".cm-cell-host-block": { display: "block", width: "auto", position: "relative", zIndex: "2" },
  // A notebook cell has no fence line for its controls to sit on (a note's
  // block does), so its box opens with a line's room for them: a bar over the
  // code that they never cover.
  ".cm-cell-bar": { paddingTop: "calc(var(--code-block-pad) + 1lh + var(--code-bar-gap))" },
  // A note's block: the same room, under the fence line they sit on.
  ".cm-fence.cm-codeblock-first:not(.cm-codeblock-last)": { paddingBottom: "var(--code-bar-gap)" },
  // Sized with the code, not the note's text: they sit on a line of code,
  // and its font makes the pad and 1lh the code line's.
  ".cm-cell-button": { "--ui-scale": "var(--code-scale)", fontFamily: "var(--font-mono)", fontSize: "var(--code-size)", position: "absolute", top: "var(--code-block-pad)", right: "6px", maxWidth: "calc(100% - 12px)", height: "1lh", display: "flex", alignItems: "center", gap: "4px" },
  ".cm-cell-button button": {
    display: "flex", alignItems: "center", justifyContent: "center", width: "calc(22px * var(--ui-scale))", height: "calc(22px * var(--ui-scale))", padding: "0",
    border: "0", borderRadius: "4px", background: "none", color: "var(--fg-muted)", cursor: "pointer",
  },
  ".cm-cell-button button:hover": { color: "var(--fg)" },
  // Reading view can't change the note: no Delete or language there.
  "&.cm-reading .cm-cell-button .cell-delete, &.cm-reading .cm-cell-button .cell-language": { display: "none" },
  ".cm-cell-button .cell-run.busy": { color: "var(--danger)" },
  ".cm-cell-button .cell-copy.copied": { color: "var(--success)" },
  // A language's logo has its own colours.
  ".cm-cell-button .logo": { display: "block", width: "var(--icon-size, 16px)", height: "var(--icon-size, 16px)", flexShrink: "0" },
  ".cm-cell-button .icon, .cm-cell-output .icon": {
    display: "block", width: "var(--icon-size, 16px)", height: "var(--icon-size, 16px)",
    flexShrink: "0", fill: "none", stroke: "currentColor", strokeWidth: "1.75",
    strokeLinecap: "round", strokeLinejoin: "round",
  },
  // The editor's pre-wrapped white space would show the component's own as
  // blank lines. flow-root keeps the output's margin inside the box
  // CodeMirror measures.
  ".cm-cell-output": { display: "flow-root", padding: "0", whiteSpace: "normal" },
  ".cm-slider": { display: "inline-block", padding: "2px 0" },
  // Quotes look as app.css `.quote` has them; the indent is here to outrank
  // the line's own padding. Their `>`s hang in it, seen only on the cursor's
  // line (livePreview.ts).
  ".quote": { paddingLeft: "var(--quote-indent)" },
  // The drawn “ makes way for the `>`, in the same place.
  ".quote-raw::before": { content: "none" },
  ".cm-quote-marked": { textIndent: "calc(-0.9em * var(--quote-marks) - var(--hang, 0em))" },
  // The indent is the line's alone: a box on it (a callout's icon and name)
  // would inherit it and draw its text that far left, over what's before it.
  ".cm-quote-marked > *, .cm-list-line > *": { textIndent: "0" },
  // `pre`: a font whose "> " is wider than this would break it over two lines.
  ".cm-quote-mark": { display: "inline-block", width: "0.9em", textIndent: "0", fontStyle: "normal", whiteSpace: "pre" },
  ".cm-quote-mark, .cm-quote-mark *": { color: "transparent !important" },
  ".cm-quote-mark-on, .cm-quote-mark-on *": { color: "var(--fg-faint) !important" },
  ".quote .cm-md-quote, .cm-callout .cm-md-quote": { color: "inherit" },
  ".cm-callout": {
    "--callout": "var(--icon-blue)", "--callout-ink": "color-mix(in srgb, var(--callout) 60%, var(--fg))",
    backgroundColor: "color-mix(in srgb, var(--callout-ink) 8%, transparent)", padding: "0 20px",
  },
  // Code in a quote or callout keeps a code block's own insets and type.
  ".cm-codeblock:is(.quote, .cm-callout)": { fontStyle: "normal", fontSize: "var(--code-size)", paddingLeft: "calc(var(--code-block-inset) - 1px)" },
  ".cm-code-numbered:is(.quote, .cm-callout)": { paddingLeft: "calc(var(--code-block-inset) + var(--code-gutter) - 1px)" },
  ".cm-callout-teal": { "--callout": "var(--icon-teal)" },
  ".cm-callout-green": { "--callout": "var(--icon-green)" },
  ".cm-callout-yellow": { "--callout": "var(--icon-yellow)" },
  ".cm-callout-orange": { "--callout": "var(--icon-orange)" },
  ".cm-callout-red": { "--callout": "var(--icon-red)" },
  ".cm-callout-purple": { "--callout": "var(--icon-purple)" },
  ".cm-callout-pink": { "--callout": "var(--icon-pink)" },
  ".cm-callout-grey": { "--callout": "var(--icon-grey)" },
  ".cm-callout-title": {
    position: "relative", borderRadius: "14px 14px 0 0", padding: "14px 48px 10px 20px", fontWeight: "600", color: "var(--callout-ink)",
    "--md-bold": "currentColor", "--md-italic": "currentColor",
  },
  ".cm-callout-title .cm-cross-reference": { color: "inherit", fontWeight: "inherit", textDecoration: "none" },
  ".cm-callout-title .cm-cross-reference:hover": { textDecoration: "underline" },
  ".cm-callout-last, .cm-callout-folded": { borderBottomLeftRadius: "14px", borderBottomRightRadius: "14px", paddingBottom: "18px" },
  ".cm-callout-title.cm-callout-last, .cm-callout-folded": { paddingBottom: "14px" },
  ".cm-callout-mark": { display: "inline-flex", alignItems: "center", gap: "7px", marginRight: "7px", verticalAlign: "top", height: "1lh" },
  ".cm-callout-icon": {
    width: "var(--icon-size)", height: "var(--icon-size)", flex: "none", fill: "none",
    stroke: "currentColor", strokeWidth: "1.75", strokeLinecap: "round", strokeLinejoin: "round",
  },
  // The chevron at the title's right end; its "…" would only repeat it.
  ".cm-callout-toggle": {
    position: "absolute", right: "18px", top: "14px", width: "22px", height: "1lh", display: "flex", alignItems: "center",
    justifyContent: "center", borderRadius: "4px", cursor: "pointer", userSelect: "none",
    color: "var(--fg-muted)",
  },
  ".cm-callout-toggle svg": {
    width: "var(--icon-size)", height: "var(--icon-size)", fill: "none", stroke: "currentColor", strokeWidth: "1.75",
    strokeLinecap: "round", strokeLinejoin: "round", transform: "rotate(90deg)", transition: "transform 0.15s",
  },
  ".cm-callout-toggle.folded svg": { transform: "none" },
  ".cm-callout-toggle:hover": { color: "var(--fg)" },
  ".cm-callout-title .cm-foldPlaceholder": { display: "none" },
  // Nested callouts (`> > [!proof]` inside `> [!theorem]`): outer box stays
  // continuous on the `.cm-line` while `::before` draws the rounded inner box.
  ".cm-callout-nested": {
    position: "relative", padding: "0 36px", zIndex: "0",
    "--inner-callout": "var(--icon-blue)",
    "--inner-callout-ink": "color-mix(in srgb, var(--inner-callout) 60%, var(--fg))",
  },
  ".cm-callout-nested::before": {
    content: '""', position: "absolute", inset: "0 16px",
    backgroundColor: "color-mix(in srgb, var(--inner-callout-ink) 9%, transparent)",
    borderLeft: "1px solid color-mix(in srgb, var(--inner-callout-ink) 14%, transparent)",
    borderRight: "1px solid color-mix(in srgb, var(--inner-callout-ink) 14%, transparent)",
    pointerEvents: "none", zIndex: "-1",
  },
  ".cm-callout-inner-teal": { "--inner-callout": "var(--icon-teal)" },
  ".cm-callout-inner-green": { "--inner-callout": "var(--icon-green)" },
  ".cm-callout-inner-yellow": { "--inner-callout": "var(--icon-yellow)" },
  ".cm-callout-inner-orange": { "--inner-callout": "var(--icon-orange)" },
  ".cm-callout-inner-red": { "--inner-callout": "var(--icon-red)" },
  ".cm-callout-inner-purple": { "--inner-callout": "var(--icon-purple)" },
  ".cm-callout-inner-pink": { "--inner-callout": "var(--icon-pink)" },
  ".cm-callout-inner-grey": { "--inner-callout": "var(--icon-grey)" },
  ".cm-callout-nested-title": {
    padding: "12px 60px 8px 36px", fontWeight: "600", color: "var(--inner-callout-ink)",
  },
  ".cm-callout-nested-title::before": {
    top: "2px", borderTopLeftRadius: "10px", borderTopRightRadius: "10px",
    borderTop: "1px solid color-mix(in srgb, var(--inner-callout-ink) 14%, transparent)",
  },
  ".cm-callout-nested-last, .cm-callout-nested-folded": { paddingBottom: "14px" },
  ".cm-callout-nested-last::before, .cm-callout-nested-folded::before": {
    bottom: "2px", borderBottomLeftRadius: "10px", borderBottomRightRadius: "10px",
    borderBottom: "1px solid color-mix(in srgb, var(--inner-callout-ink) 14%, transparent)",
  },
  ".cm-callout-nested-title:is(.cm-callout-nested-last, .cm-callout-nested-folded)": { paddingBottom: "12px" },
  ".cm-callout-last:is(.cm-callout-nested-last, .cm-callout-nested-folded)": { paddingBottom: "26px" },
  ".cm-callout-last:is(.cm-callout-nested-last, .cm-callout-nested-folded)::before": { bottom: "14px" },
  ".cm-callout-nested-title .cm-callout-toggle": { right: "28px", top: "12px" },
  ".cm-callout-nested-title .cm-foldPlaceholder": { display: "none" },
  // Code in a callout is a box of its own, level with the callout's text. The
  // line keeps the callout's tint from edge to edge; its side borders, which
  // show that tint, stand the code in (and clip what doesn't wrap), and
  // `::after` draws the box between them. In the page's colour: a code
  // block's own is too near the tint to be seen on it.
  ".cm-codeblock.cm-callout": {
    "--code-block-bg": "var(--bg)", "--code-side": "20px", "--code-below": "0px",
    position: "relative", isolation: "isolate", borderRadius: "0", boxShadow: "none",
    borderLeft: "var(--code-side) solid transparent", borderRight: "var(--code-side) solid transparent",
    paddingRight: "calc(var(--code-block-inset) - 1px)",
  },
  ".cm-codeblock.cm-callout::after": {
    content: '""', position: "absolute", inset: "0 0 var(--code-below)", zIndex: "-1",
    backgroundColor: "var(--code-block-bg)", pointerEvents: "none",
  },
  ".cm-codeblock-first.cm-callout::after": { borderTopLeftRadius: "var(--code-block-radius)", borderTopRightRadius: "var(--code-block-radius)" },
  ".cm-codeblock-last.cm-callout::after": { borderBottomLeftRadius: "var(--code-block-radius)", borderBottomRightRadius: "var(--code-block-radius)" },
  // The block's own room over and under its code, which the callout's padding clears.
  ".cm-codeblock-first.cm-callout": { paddingTop: "var(--code-block-pad)" },
  ".cm-fence.cm-codeblock-first.cm-callout:not(.cm-codeblock-last)": { paddingBottom: "var(--code-bar-gap)" },
  ".cm-fence.cm-callout": { paddingLeft: "calc(var(--code-block-inset) + var(--code-gutter) - 1px)" },
  ".cm-codeblock-last.cm-callout": { paddingBottom: "calc(var(--code-block-pad) + var(--code-below))" },
  // The numbers' cover is the box's colour, not the tint over it again.
  ".unwrapped-code & .cm-code-numbered.cm-callout::before": { backgroundColor: "var(--code-block-bg)" },
  // Closing the callout, it leaves the callout's own room under it.
  ".cm-codeblock.cm-callout-last": { "--code-below": "18px", borderBottomLeftRadius: "14px", borderBottomRightRadius: "14px" },
  ".cm-codeblock.cm-callout-nested": { "--code-side": "36px" },
  ".cm-codeblock.cm-callout-nested-last": { "--code-below": "14px" },
  ".cm-codeblock.cm-callout-last.cm-callout-nested-last": { "--code-below": "26px" },
  ".cm-codeblock.cm-callout:is(.cm-callout-last, .cm-callout-nested-last)": { paddingBottom: "calc(var(--code-block-pad) + var(--code-below))" },
  // The inner callout's box, measured from inside those borders. A numbered
  // line's `::before` is its number, so there the line's background draws it.
  ".cm-codeblock.cm-callout-nested::before": { left: "-20px", right: "-20px" },
  ".cm-code-numbered.cm-callout-nested": {
    "--inner-edge": "color-mix(in srgb, var(--inner-callout-ink) 14%, transparent)",
    "--inner-fill": "color-mix(in srgb, var(--inner-callout-ink) 9%, transparent)",
    backgroundImage: "linear-gradient(to right, var(--inner-edge) 1px, transparent 1px calc(100% - 1px), var(--inner-edge) calc(100% - 1px)), linear-gradient(var(--inner-fill), var(--inner-fill))",
    backgroundOrigin: "border-box", backgroundPosition: "center", backgroundSize: "calc(100% - 32px) 100%", backgroundRepeat: "no-repeat",
  },
  ".cm-code-numbered.cm-callout-nested::before": {
    content: "attr(data-ln)", inset: "auto", left: "calc(var(--code-block-inset) - 1px)",
    border: "0", backgroundColor: "transparent", zIndex: "auto",
  },
  ".unwrapped-code & .cm-code-numbered.cm-callout-nested::before": { inset: "0 auto 0 0", zIndex: "1" },
  ".cm-figure-media:has(.cm-embed-img)": { textAlign: "center" },
  ".cm-hr": { color: "var(--fg-muted)" },
  // A note's frontmatter: one outline round its lines, its `---`s' lines
  // the room above and below. Its names are a column, and long values wrap beside it.
  ".cm-frontmatter": { position: "relative", padding: "0 18px" },
  ".cm-frontmatter::before": {
    content: '""', position: "absolute", inset: "0", pointerEvents: "none",
    border: "0 solid var(--frontmatter-line)", borderLeftWidth: "1.5px", borderRightWidth: "1.5px",
    "--frontmatter-line": "color-mix(in srgb, var(--fg-faint) 45%, transparent)",
  },
  ".cm-frontmatter-start::before": { top: "0.1em", borderTopWidth: "1.5px", borderTopLeftRadius: "10px", borderTopRightRadius: "10px" },
  ".cm-frontmatter-end": { paddingBottom: "0.75em" },
  ".cm-frontmatter-end::before": { bottom: "0.85em", borderBottomWidth: "1.5px", borderBottomLeftRadius: "10px", borderBottomRightRadius: "10px" },
  // While it is edited it is plain text: no outline, on the same lines.
  ".cm-frontmatter-raw::before": { display: "none" },
  ".cm-prop": { paddingLeft: "calc(18px + 4.25em)", textIndent: "-4.25em" },
  ".cm-prop > *": { textIndent: "0" },
  ".cm-prop-name": { display: "inline-block", minWidth: "4em", textIndent: "0" },
  ".cm-prop-name, .cm-prop-name *": { color: "var(--fg-faint)" },
  ".cm-prop-colon, .cm-prop-colon *": { color: "transparent" },
  ".cm-prop-icon": { width: "var(--icon-size)", height: "var(--icon-size)", marginRight: "8px", verticalAlign: "-0.15em", cursor: "pointer" },
  ".cm-link.cm-prop-file, .cm-link.cm-prop-file *": { color: "var(--fg)", fontWeight: "inherit", textDecoration: "none" },
  // A note's HTML, rendered (html.ts): it wraps as a page does, not as the
  // editor's pre-wrapped text. A <details> opens on its summary.
  ".cm-html": { position: "relative", whiteSpace: "normal", padding: "0.2em 0" },
  // Room for its <> button: a block that draws little or nothing still has
  // something to hover, and the button never covers what it draws.
  "&:not(.cm-reading) .cm-html": {
    minHeight: "calc(var(--icon-button) * var(--ui-scale) + 12px)", paddingRight: "calc(var(--icon-button) * var(--ui-scale) + 6px)", boxSizing: "border-box",
  },
  ".cm-html summary": { cursor: "pointer", fontWeight: "600" },
  ".cm-html details > summary ~ *": { marginTop: "0.4em" },
  ".cm-html-body": { paddingLeft: "1.1em" },
  ".cm-html img": { maxWidth: "100%" },
  ".cm-html > :is(img, svg, picture, canvas, video)": { display: "block", maxWidth: "100%", height: "auto", margin: "0 auto" },
  ".cm-html > figure": { textAlign: "center", marginInline: "0" },
  // A picture's gutter for its <> button: on both sides, so it stays centred,
  // and in reading too, so it keeps its size.
  ".cm-embed:has(> .cm-embed-img), .cm-html:has(> img, > figure img)": { "--embed-gutter": "calc(var(--icon-button) * var(--ui-scale) + 4px)" },
  "&:is(.cm-editor) .cm-html:has(> img, > figure img)": { paddingInline: "var(--embed-gutter)", boxSizing: "border-box" },
  ".cm-html > figure :is(img, svg, canvas, video)": { display: "block", maxWidth: "100%", height: "auto", margin: "0 auto" },
  ".cm-html:has(> svg + svg)": { display: "flex", alignItems: "flex-start", justifyContent: "center", gap: "12px" },
  ".cm-html:has(> svg + svg) > svg": { flex: "1 1 0 !important", minWidth: "0", width: "100%", height: "auto" },
  ".cm-html-frame": { display: "block", width: "100%", border: "0", background: "transparent", overflow: "hidden" },
  // A thematic break, drawn as a rule through the middle of its line, as
  // wide as the text.
  ".cm-hr-rule": { background: "linear-gradient(var(--fg-faint), var(--fg-faint)) center / 100% 1px no-repeat content-box" },
  // Not selectable: WebKit would put the cursor on a right-clicked image,
  // turning its line to raw Markdown under the Delete image menu.
  ".cm-embed-img": { maxWidth: "100%", maxHeight: "min(46rem, 75vh)", verticalAlign: "middle", borderRadius: "6px", userSelect: "none", WebkitUserSelect: "none" },
  // An image, PDF, diagram, maths or HTML block, with its "Edit Markdown" button at the top right on hover.
  ".cm-embed": { position: "relative", display: "inline-block", maxWidth: "100%", verticalAlign: "middle" },
  ".cm-embed:has(> .cm-embed-pdf)": { display: "block" },
  ".cm-line:has(> .cm-embed-solo > .cm-embed-img)": { paddingInline: "4px" },
  ".cm-embed-solo:has(> .cm-embed-img)": {
    display: "block", width: "min(100%, min(40rem, 100vh) + 2 * var(--embed-gutter))", marginInline: "auto", paddingInline: "var(--embed-gutter)", boxSizing: "border-box",
  },
  ".cm-figure-media .cm-embed:has(> .cm-embed-img)": { paddingInline: "var(--embed-gutter)", boxSizing: "border-box" },
  "&:not(.cm-reading) .cm-embed:not(.cm-embed-solo):has(> .cm-embed-img)": { paddingRight: "var(--embed-gutter)", boxSizing: "border-box" },
  ".cm-embed-solo > .cm-embed-img, .cm-html > img, .cm-html > figure img": {
    display: "block", width: "min(100%, 40rem, 100vh)", height: "auto", aspectRatio: "4 / 3",
    objectFit: "contain", objectPosition: "center", marginInline: "auto",
  },
  ".cm-embed > .cm-embed-img": { display: "block" },
  ".cm-embed-pdf": {
    position: "relative", display: "flex", flexDirection: "column", gap: "var(--page-gap)", width: "100%", height: "36rem", boxSizing: "border-box",
    padding: "var(--page-gap)", overflowY: "auto", border: "1px solid var(--border)", borderRadius: "6px", background: "var(--bg-alt)",
  },
  ".pdf-embed-page": { display: "block", width: "100%", flexShrink: "0", background: "var(--page-canvas)", boxShadow: "var(--page-shadow)" },
  ".pdf-embed-notice": { margin: "auto", color: "var(--fg-muted)" },
  // An embed's or diagram's buttons (app icon buttons), at its top right,
  // on the page's colour over what it's on: always shown while editing, on
  // hover in reading.
  ".cm-embed-actions": {
    position: "absolute", top: "6px", right: "6px", display: "flex", gap: "2px", transition: "opacity 120ms",
  },
  ".cm-embed-actions .icon-button": { background: "var(--bg)" },
  // The <> that shows a block's code: always the bare icon, never on a fill.
  // A diagram's expand button beside it is bare too.
  ".cm-embed-actions .icon-button:is(.cm-embed-source, .cm-embed-bare), .cm-embed-actions .icon-button:is(.cm-embed-source, .cm-embed-bare):hover": { background: "none" },
  ".cm-embed-actions .icon-button:is(.cm-embed-source, .cm-embed-bare):hover": { color: "var(--fg)" },
  // A picture's sit just outside its painted right edge (not that of its 4:3
  // frame), in the gutter kept for them, so they never cover it.
  ".cm-embed:has(> .cm-embed-img) > .cm-embed-actions, .cm-html:has(> img, > figure img) > .cm-embed-actions": {
    top: "var(--embed-inset-y, 0px)",
    right: "calc(var(--embed-inset-x, var(--embed-gutter)) - var(--embed-gutter))",
  },
  ".cm-embed-actions svg": {
    width: "var(--icon-size)", height: "var(--icon-size)", fill: "none", stroke: "currentColor", strokeWidth: "1.75", strokeLinecap: "round", strokeLinejoin: "round",
  },
  "&.cm-reading .cm-embed-actions": { opacity: "0" },
  ".cm-embed:hover .cm-embed-actions, .cm-diagram:hover .cm-embed-actions, .cm-html:hover .cm-embed-actions, .cm-math-block:hover .cm-embed-actions, .cm-embed-actions:focus-within": { opacity: "1" },
  "&.cm-selecting .cm-embed-actions": { display: "none" },
  // CodeMirror's selection layer already covers what they draw; WebKit's own
  // selection on top would paint them a second time, in boxes of its own.
  // What's in them isn't selectable (descendant ::selection rules would be
  // matched against every selected element on each paint, slowing a drag);
  // the blocks themselves, selected whole, are marked clear.
  ".cm-math, .cm-diagram, .cm-html, .cm-embed": { userSelect: "none", WebkitUserSelect: "none" },
  ".cm-math-block::selection, .cm-diagram::selection, .cm-html::selection, .cm-embed::selection": { backgroundColor: "transparent !important" },
  // Beside a missing file's name rather than over it.
  ".cm-embed:has(> .cm-embed-missing) .cm-embed-actions": { position: "static", display: "inline-flex", verticalAlign: "middle", marginLeft: "4px" },
  // Reading: nothing to edit, but a PDF still opens.
  "&.cm-reading .cm-embed-source": { display: "none" },
  ".cm-embed-note, .cm-embed-missing": { color: "var(--fg-muted)", border: "1px dashed var(--border)", borderRadius: "6px", padding: "0 0.4em" },
  ".cm-embed-note": { cursor: "pointer" },
  ".cm-embed-note:hover": { color: "var(--accent)", borderColor: "var(--accent)" },
  ".cm-embed-note.cm-unresolved": { opacity: "0.6" },
  ".cm-tooltip:has(> .cm-reference-preview > .cm-reference-media)": {
    width: "0",
    height: "0",
    backgroundColor: "transparent",
    border: "0",
    borderRadius: "0",
    boxShadow: "none",
    overflow: "visible",
    pointerEvents: "none",
  },
  ".cm-reference-preview": {
    boxSizing: "border-box", maxWidth: "min(640px, 92vw)", maxHeight: "min(46vh, 520px)", overflow: "auto", overscrollBehavior: "contain",
    scrollbarWidth: "none",
    padding: "12px 15px", color: "var(--fg)", fontFamily: "var(--font-text)", lineHeight: "1.5", whiteSpace: "normal",
  },
  ".cm-reference-preview::-webkit-scrollbar, .cm-reference-formula::-webkit-scrollbar, .cm-reference-grid::-webkit-scrollbar, .cm-reference-caption::-webkit-scrollbar": { display: "none" },
  ".cm-reference-preview:has(> .cm-reference-formula)": { width: "max-content", maxWidth: "min(960px, 92vw, var(--popup-room, 92vw))" },
  ".cm-reference-preview:has(> .cm-reference-media)": {
    display: "flex", flexDirection: "column", alignItems: "center", gap: "8px",
    width: "max-content", maxWidth: "min(92vw, 1200px, var(--popup-room, 92vw))", maxHeight: "90vh", padding: "0", overflow: "visible",
    transform: "translate(-50%, -50%)",
  },
  ".cm-reference-preview:has(> .cm-reference-media) > .cm-reference-label": { display: "none" },
  ".cm-reference-label": { color: "var(--fg-muted)", font: "600 13px var(--font-ui)", marginBottom: "8px" },
  ".cm-reference-media .cm-embed-img": {
    display: "block", width: "auto !important", height: "auto !important",
    maxWidth: "min(92vw, 1200px, var(--popup-room, 92vw))", maxHeight: "90vh !important",
    objectFit: "contain", margin: "0 auto", borderRadius: "var(--radius-md)", boxShadow: "var(--shadow-menu)",
  },
  ".cm-reference-preview:has(> .cm-reference-caption) .cm-reference-media .cm-embed-img": { maxHeight: "min(65vh, calc(90vh - 5rem)) !important" },
  ".cm-reference-caption": { fontSize: "14px", marginTop: "8px", overflowWrap: "anywhere", scrollbarWidth: "none" },
  ".cm-reference-preview > .cm-reference-caption:first-child": { marginTop: "0" },
  ".cm-reference-preview:has(> .cm-reference-media) > .cm-reference-caption": {
    marginTop: "0", maxWidth: "min(760px, 90vw, var(--popup-room, 90vw))", maxHeight: "22vh", overflow: "auto", scrollbarWidth: "none", boxSizing: "border-box", padding: "8px 14px",
    borderRadius: "var(--radius-md)", backgroundColor: "var(--bg-raised)", boxShadow: "var(--shadow-menu)",
  },
  ".cm-reference-formula": { fontSize: "var(--text-size)", padding: "4px 0", overflowX: "auto", scrollbarWidth: "none" },
  ".cm-reference-grid": { maxHeight: "25vh", overflow: "auto", scrollbarWidth: "none", maxWidth: "100%" },
  ".cm-reference-preview table": { borderCollapse: "collapse", fontSize: "14px" },
  ".cm-reference-preview td": { padding: "4px 10px", border: "1px solid var(--border)" },
  ".cm-reference-preview tr:first-child": { fontWeight: "600" },
  ".cm-equation-return": { cursor: "pointer" },
  ".cm-equation-return:hover": { color: "var(--accent)" },
  ".cm-math-block": { position: "relative", textAlign: "center", padding: "0.5em 0" },
  ".cm-math-block > .cm-math, .cm-math.cm-math-block": { overflowX: "auto", overflowY: "hidden", scrollbarWidth: "thin" },
  // A letter reaches a little below its formula's box (`c^2`), which the overflow would cut off.
  ".cm-math-block > .cm-math": { padding: "0.25em 0", margin: "-0.25em 0" },
  ".cm-math-block.cm-callout": { padding: "0.5em 20px" },
  ".cm-math-block.cm-callout-nested": { padding: "0.5em 36px" },
  ".cm-math-block.cm-callout.cm-callout-last": { paddingBottom: "18px" },
  ".cm-math-block.cm-callout-last:is(.cm-callout-nested-last, .cm-callout-nested-folded)": { paddingBottom: "26px" },
  ".cm-diagram": { position: "relative", padding: "0.5em 0", textAlign: "center" },
  ".cm-diagram > div > svg": { display: "block", maxWidth: "100%", height: "auto", margin: "0 auto" },
  // A ```manim block's pictures, centred (videos are MediaPlayer's).
  ".cm-scene img": { display: "block", maxWidth: "100%", margin: "0 auto", borderRadius: "var(--code-block-radius)" },
  // Its button inside the video's top-right corner: the bare icon, never on a
  // fill (white, shadowed, so the video doesn't swallow it). The box is as
  // wide as the video, or the column while it is a frame (rendering).
  ".cm-scene": { "--player-radius": "var(--code-block-radius)" },
  ".cm-scene-box": { position: "relative", width: "fit-content", maxWidth: "100%", margin: "0 auto" },
  ".cm-scene-box:has(.cm-scene-rendering, .player.loading)": { width: "100%" },
  ".cm-scene .cm-embed-actions": { top: "8px", right: "8px" },
  ".cm-scene .cm-embed-actions .icon-button, .cm-scene .cm-embed-actions .icon-button:hover": {
    background: "none", color: "rgba(255, 255, 255, 0.8)", filter: "drop-shadow(0 1px 2px rgba(0, 0, 0, 0.6))",
  },
  ".cm-scene .cm-embed-actions .icon-button:hover": { color: "#fff" },
  // On the frame, in the page's colours: white would vanish on a light one.
  ".cm-scene-box:has(.cm-scene-rendering, .player.loading) .cm-embed-actions .icon-button": { color: "var(--fg-muted)", filter: "none" },
  ".cm-scene-box:has(.cm-scene-rendering, .player.loading) .cm-embed-actions .icon-button:hover": { color: "var(--fg)" },
  // A frame of their shape while they render.
  ".cm-scene-rendering": { display: "flex", alignItems: "center", justifyContent: "center", aspectRatio: "16 / 9", borderRadius: "var(--code-block-radius)", backgroundColor: "var(--code-block-bg)" },
  ".cm-line .render-error": { float: "right", marginLeft: "1em" },
  ".cm-cell-button .render-error": { float: "none", minWidth: "0", marginRight: "4px" },
  // Link text and syntax marks as highlighted (orchidHighlight), except in
  // brackets that aren't a link (livePreview.ts), which read as plain text.
  ".cm-md-link": { color: "var(--accent)" },
  ".cm-md-mark": { color: "var(--fg-muted)" },
  ".cm-md-quote": { color: "var(--fg-muted)" },
  ".cm-bare-link .cm-md-link, .cm-bare-link .cm-md-mark": { color: "inherit" },
  // A list line hangs its marker (and a task's box) in `--hang`
  // (livePreview.ts), on top of the line's own padding, so wrapped lines
  // start under the text.
  // `--list-edge`: where the line's own padding ends, for its text and guides.
  ".cm-list-line, .cm-list-guides": { "--list-edge": "6px" },
  ".cm-callout.cm-list-line, .cm-callout.cm-list-guides": { "--list-edge": "20px" },
  ".cm-callout-nested.cm-list-line, .cm-callout-nested.cm-list-guides": { "--list-edge": "36px" },
  ".quote.cm-list-line, .quote.cm-list-guides": { "--list-edge": "var(--quote-indent)" },
  ".cm-list-line, .cm-callout.cm-list-line, .quote.cm-list-line": { paddingLeft: "calc(var(--list-edge) + var(--hang) + var(--list-indent, 0em))" },
  ".cm-list-line": { textIndent: "calc(-0.9em * var(--quote-marks, 0) - var(--hang))" },
  // A line down each list a nested line is in, under its parent's marker
  // (livePreview.ts places them). Painted behind the text: it moves nothing.
  ".cm-list-guides": {
    "--list-guide": "color-mix(in srgb, var(--fg-faint) 55%, transparent)",
    backgroundSize: "1px 100%", backgroundRepeat: "no-repeat",
  },
  // Not into the box's bottom padding.
  ".cm-callout-last.cm-list-guides": { backgroundSize: "1px calc(100% - 18px)" },
  // The box and its gap make TASK_EM (livePreview.ts); its look is app.css.
  ".cm-task": { cursor: "pointer" },
  ".cm-task:hover": { borderColor: "var(--accent)" },
  ".cm-task:active": { transform: "scale(0.88)" },
  // A done task's links and code fade and strike with it (app.css
  // `.task-struck`, which their own colours would otherwise outrank).
  ".task-struck :is(.cm-wikilink, .cm-link, .cm-inline-code)": { color: "inherit", textDecorationLine: "line-through", textDecorationColor: "inherit" },
  // Panels (find and replace has its own look: findPanel.ts).
  ".cm-panels": { backgroundColor: "var(--bg-alt)", color: "var(--fg)", fontFamily: "var(--font-ui)", fontSize: "calc(var(--type-md) * var(--ui-scale))" },
  ".cm-panels.cm-panels-top": { borderBottom: "none" },
  ".cm-panels.cm-panels-bottom": { borderTop: "none" },
  ".cm-searchMatch": { backgroundColor: "var(--find-match)", borderRadius: "2px" },
  ".cm-searchMatch.cm-searchMatch-selected": { backgroundColor: "var(--find-match-current)" },
  ".cm-list-mark": { display: "inline-block", textIndent: "0", textAlign: "right", paddingRight: "0.5em", boxSizing: "border-box", color: "var(--md-list)", userSelect: "none" },
  ".cm-list-typed, .cm-list-typed *": { color: "var(--md-list)", fontVariantNumeric: "tabular-nums" },
  ".cm-list-dot": { position: "relative" },
  ".cm-list-dot, .cm-list-dot *": { color: "transparent" },
  ".cm-list-dot::after": {
    content: "''", position: "absolute", left: "50%", top: "50%", width: "0.32em", height: "0.32em",
    transform: "translate(-50%, -50%)", borderRadius: "50%", backgroundColor: "var(--md-list)", pointerEvents: "none",
  },
  ".cm-list-bullet": { fontSize: "1.05em", lineHeight: "1" },
  ".cm-list-ordered": { fontVariantNumeric: "tabular-nums", fontWeight: "600" },
  ".cm-list-task": { paddingRight: "0" },
  // Block widgets (tables, display math) take no vertical
  // margin: CodeMirror measures their height without it, so the lines below
  // would sit lower than it thinks and clicks would land a line off.
  // A table is centred in the pane, which it can span: the space either
  // side gives way first when it's wide, then its columns wrap, and only
  // then does it scroll.
  // (The wrap spans the pane: 50% is the text's width, --pane the pane's.)
  ".cm-table-wrap": {
    display: "flex", width: "var(--pane, 100%)", marginLeft: "calc(50% - var(--pane, 100%) / 2)",
    overflowX: "auto", padding: "0.4em 0", cursor: "text",
  },
  ".cm-table-wrap.cm-callout": { width: "100%", boxSizing: "border-box", marginLeft: "0", paddingInline: "20px" },
  ".cm-table-wrap::before, .cm-table-wrap::after": { content: '""', flex: "1 1 0" },
  ".cm-table-wrap > .cm-table": { flex: "0 1 auto" },
  // Short one-word cells (dates, IDs, statuses) don't break at their hyphens.
  ".cm-table .cm-cell-word": { whiteSpace: "nowrap" },
  // CodeMirror wraps lines with `overflow-wrap: anywhere`, which would let columns shrink to one letter.
  ".cm-table": { borderCollapse: "collapse", fontSize: `${TABLE.font}em`, lineHeight: `${TABLE.line}`, overflowWrap: "normal", wordBreak: "normal" },
  ".cm-table strong": { color: "var(--md-bold)" },
  ".cm-table em": { color: "var(--md-italic)" },
  ".cm-table th, .cm-table td": { border: "1px solid var(--border)", padding: `${TABLE.padY}em ${TABLE.padX}em`, verticalAlign: "top", textAlign: "center" },
  ".cm-table th": { backgroundColor: "var(--bg-alt)", fontWeight: "600" },
  ".cm-table[aria-rowcount] td, .cm-table[aria-rowcount] th": { whiteSpace: "nowrap" },
  ".cm-table[aria-rowcount] th::after": { content: '""', display: "block", width: "var(--cm-column-width)", height: "0" },
  ".cm-table thead th": { willChange: "transform" },
  // The column a table is shown sorted by (tables.ts): an arrow after its name.
  ".cm-sort-mark": { display: "inline-flex", verticalAlign: "-0.15em", marginLeft: "0.3em", color: "var(--fg-muted)" },
  ".cm-sort-mark svg": { width: "var(--icon-size)", height: "var(--icon-size)", fill: "none", stroke: "currentColor", strokeWidth: "1.75", strokeLinecap: "round", strokeLinejoin: "round" },
  // Sorted, a table is for reading: its cells don't open for typing.
  ".cm-table-sorted .cm-table th, .cm-table-sorted .cm-table td": { cursor: "default" },
  // An empty header row folds away, unless a cell of it is being typed in (tables.ts).
  ".cm-table thead.cm-head-empty:not(:focus-within) th": { height: "0", padding: "0", lineHeight: "0", borderTop: "none" },
  // A header row held at the top (tables.ts) leaves its collapsed borders
  // behind with the table: it draws its own edges, over the rows' links
  // (faded ones paint in layers of their own).
  ".cm-table thead.cm-stuck th": { position: "relative", zIndex: "1", boxShadow: "inset 1px 1px 0 var(--border), inset 0 -1px 0 var(--border)" },
  ".cm-table thead.cm-stuck th:last-child": { boxShadow: "inset 1px 1px 0 var(--border), inset -1px -1px 0 var(--border)" },
  ".cm-table td": { scrollMarginTop: "var(--cm-table-head, 0px)" },
  ".cm-table tbody tr:nth-child(even) td": { backgroundColor: "color-mix(in srgb, var(--bg-alt) 45%, transparent)" },
  // The cell being edited shows its Markdown, outlined. Spaces are kept as
  // typed (WebKit would otherwise type a trailing one as a no-break space).
  ".cm-table .cm-cell-editing": { outline: "2px solid var(--accent)", outlineOffset: "-2px", caretColor: "var(--accent)", whiteSpace: "pre-wrap" },
  // Picked cells: tinted over their own background (rows are striped), the
  // block edged in the accent as a cell being edited is. The edge is drawn
  // over the cells' borders, so the lines between them don't break it.
  ".cm-table .cm-cell-selected": {
    position: "relative",
    backgroundImage: "linear-gradient(var(--cell-pick), var(--cell-pick))",
    "--cell-pick": "color-mix(in srgb, var(--accent) 12%, transparent)",
  },
  ".cm-table .cm-cell-selected::after": {
    content: '""', position: "absolute", inset: "-1px", pointerEvents: "none",
    borderStyle: "solid", borderColor: "var(--accent)", borderWidth: "0",
  },
  ".cm-table .cm-pick-top::after": { borderTopWidth: "2px" },
  ".cm-table .cm-pick-right::after": { borderRightWidth: "2px" },
  ".cm-table .cm-pick-bottom::after": { borderBottomWidth: "2px" },
  ".cm-table .cm-pick-left::after": { borderLeftWidth: "2px" },
  // The text a drag goes over in a cell not yet edited (tables.ts).
  "::highlight(cm-cell-drag)": { backgroundColor: "var(--selection)" },
  ".cm-table-wrap:focus": { outline: "none" },
  ".cm-table-row": { fontFamily: "var(--font-mono)", fontVariantLigatures: "none", fontSize: "0.9em" },
  // Left of the heading, one line tall from where the text starts (below any
  // padding), so the chevron is centred on the first row at every level.
  ".cm-fold-toggle": {
    position: "absolute", left: "-26px", width: "20px", height: "1lh", display: "flex", alignItems: "center",
    justifyContent: "center", borderRadius: "4px", color: "var(--fg-faint)", cursor: "pointer", userSelect: "none",
    opacity: "0", transition: "opacity 120ms",
  },
  ".cm-fold-toggle svg": {
    width: "var(--icon-size)", height: "var(--icon-size)", fill: "none", stroke: "currentColor", strokeWidth: "1.75",
    strokeLinecap: "round", strokeLinejoin: "round", transform: "rotate(90deg)", transition: "transform 0.1s",
  },
  ".cm-fold-toggle.folded svg": { transform: "none" },
  ".cm-line:hover .cm-fold-toggle, .cm-fold-toggle.folded": { opacity: "1" },
  ".cm-fold-toggle:hover": { color: "var(--fg)" },
  ".cm-fold-toggle.folded": { color: "var(--accent)" },
  ".cm-heading-line, .quote, .cm-callout": { position: "relative" },
  // A folded range is just its "…", in the accent colour: click it to unfold.
  // (CodeMirror's own placeholder draws a grey box: clear it.)
  ".cm-foldPlaceholder": {
    backgroundColor: "transparent", border: "0", borderRadius: "0", padding: "0",
    color: "var(--accent)", margin: "0 0.3em", cursor: "pointer",
  },
  ...completionList,
  ".cm-completionDetail": { color: "var(--fg-muted)", marginLeft: "0.75em", fontStyle: "normal" },
  // Raw view: the Markdown as written, in monospace.
  "&.cm-raw": { fontSize: "calc(var(--text-size) - 1px)" },
  "&.cm-raw .cm-scroller": { fontFamily: "var(--font-mono)", fontVariantLigatures: "none", lineHeight: "1.6" },
  // Reading view: nothing to click into to edit.
  "&.cm-reading .cm-content, &.cm-reading .cm-table-wrap": { cursor: "auto" },
});
