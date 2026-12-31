// Everything an Orchid editor needs, in one extension list.
import { acceptCompletion, autocompletion, closeBrackets, closeBracketsKeymap, CompletionContext, completionKeymap, selectedCompletion, type CompletionSource } from "@codemirror/autocomplete";
import { historyChanged } from "./active";
import { enterTypedInFull } from "./completionMatch";
import { defaultKeymap, history, historyField, historyKeymap, indentWithTab, insertNewlineAndIndent, moveLineDown, moveLineUp } from "@codemirror/commands";
import { deleteMarkupBackward, insertNewlineContinueMarkupCommand, markdownLanguage, pasteURLAsLink } from "@codemirror/lang-markdown";
import {
  codeFolding, foldAll, foldKeymap, foldService, indentOnInput, indentUnit, Language, LanguageDescription,
  LanguageSupport, ParseContext, syntaxHighlighting, syntaxTree, unfoldAll,
} from "@codemirror/language";
import { parseMixed, type Parser, type SyntaxNode, type SyntaxNodeRef, type Tree } from "@lezer/common";
import type { MarkdownParser } from "@lezer/markdown";
import { Compartment, EditorSelection, EditorState, type Extension, Prec, type Transaction } from "@codemirror/state";
import {
  crosshairCursor, drawSelection, dropCursor, EditorView, keymap, type KeyBinding,
  rectangularSelection, ViewPlugin, type ViewUpdate,
  type Command,
} from "@codemirror/view";
import { LANGUAGES } from "@orchid/shared/gen/languages";
import type { ViewMode } from "../state/workspace.svelte";
import { cellsShown } from "./cellsShown";
import type { EditorDeps, NotebookBundleDeps } from "./deps";

export type { EditorDeps };
import { codeBrackets } from "./codeBrackets";
import { mathPairs } from "./mathPairs";
import { wrapSelection } from "./wrapSelection";
import { indentQuoted, unindentQuoted } from "./quoteIndent";
import { stringBrackets } from "./stringBrackets";
import { folding, headingLevel } from "./folding";
import { embedUrl, knownEmbedUrl } from "../embedUrls";
import { fileName, isNotebook } from "../paths";
import { fences } from "./fences";
import { selectedLineEnds } from "./lineEnds";
import { popupSpace } from "./popupSpace";
import { pastedHtml } from "./htmlPaste";
import { codeClipboard, pastedImages } from "./paste";
import { asterPaste } from "./asterPaste";
import { previewHooks, reading, rendering } from "./livePreview";
import { followLinks, headingCompletion, hoverLinks, tagCompletion, tagMarks, wikilinkCompletion } from "./links";
import { selectionCount } from "./wordCount";
import { fencedMarkdown, noteParser, obsidian } from "./syntax";
import { extraCodeHighlights, noteHighlights, orchidTheme, paneWidth } from "./theme";
import { windowedSyntaxHighlighting } from "./syntaxHighlighter";
import { flashChanges } from "./flash";
import { errorRuler } from "./errorRuler";
import type { CodeCompleter } from "./codeCompletion";
import { codeDocs } from "./codeDocs";
import { codeBlocks, fenceAt, fenceWords, holdsBlocks, languageOf, MAX_PARSED_BLOCK } from "./codeBlocks";
import { isRustFile, magicAt, packageFiles } from "../notebook/cellMagic";
import { isPlainText } from "../notebook/blockLanguages";
import { canonicalLanguage, isPython } from "../notebook/notebook";
import { signatureLine } from "./signatureLine";
import { slashQuery } from "./slashTrigger";
import { lazy } from "../lazy";

/** Code completion (55 KB + Intl.Collator + regex tables), loaded on demand
 *  when the caret enters a fenced code block, or in idle time (App.svelte). */
const codeCompletionCompartment = new Compartment();
const completionMod = lazy(() => import("./codeCompletion"));
const slashMod = lazy(() => import("./slashCommands"));

const lazySlashCompletion: CompletionSource = async (cx) => {
  if (!slashQuery(cx)) return null;
  if (!slashMod.value) askAgainOnTyping(cx);
  const m = slashMod.value ?? (await slashMod.load());
  if (cx.aborted) return null;
  return m.slashCompletion(cx);
};

/** What completes code as it's typed: its names and its calls' signatures. */
const codeCompletionExtensions = (m: typeof import("./codeCompletion"), completer: CodeCompleter): Extension[] => [
  m.codeCompletion(completer),
  signatureLine(async (...args) => (completer.enabled() ? m.codeSignature(...args) : null), (state) => !!fenceAt(state, state.selection.main.head)),
];

function attachCodeCompletion(view: EditorView, m: typeof import("./codeCompletion"), completer: CodeCompleter) {
  const cur = codeCompletionCompartment.get(view.state);
  if (Array.isArray(cur) && cur.length === 0) view.dispatch({ effects: codeCompletionCompartment.reconfigure(codeCompletionExtensions(m, completer)) });
}

/** The languages whose cells have a server. */
const SERVED_LANGUAGES = new Set(LANGUAGES.filter((l) => l.cellServer).map((l) => l.id));

/** rust-analyzer takes over 300 MB, so it waits for the caret to be put in a
 *  Rust block: a note only read doesn't start it. */
const waitsForCaret = (language: string) => canonicalLanguage(language) === "rust";

/** `warm` starts the languages' servers, and returns what lets them go. */
function lazyCodeCompletion(completer: CodeCompleter, warm?: (languages: ReadonlySet<string>) => Promise<() => void>): Extension {
  const loader = ViewPlugin.fromClass(
    class {
      loading = false;
      warmTimer: ReturnType<typeof setTimeout> | null = null;
      releases: (() => void)[] = [];
      destroyed = false;
      rustWarmed = false;
      constructor(view: EditorView) {
        if (warm && completer.enabled()) {
          // Pre-warm cell LSPs (e.g. ty) after first paint so the ~180 ms
          // cold index finishes before the user's first completion keystroke.
          this.warmTimer = setTimeout(() => {
            this.warmTimer = null;
            if (!view.dom.isConnected || !completer.enabled()) return;
            const langs = new Set<string>();
            for (const b of codeBlocks(view.state, syntaxTree(view.state))) {
              if (SERVED_LANGUAGES.has(canonicalLanguage(b.language)) && !waitsForCaret(b.language)) langs.add(b.language);
            }
            this.warmUp(langs);
          }, 1000);
        }
      }
      warmUp(languages: ReadonlySet<string>) {
        if (!warm || !languages.size) return;
        void warm(languages).then((release) => {
          if (this.destroyed) release();
          else this.releases.push(release);
        }, () => {});
      }
      /** Start Rust's server once the user clicks, moves or types in a Rust
       *  block (not when Orchid puts the caret there: a tab restored, a run). */
      warmRust(u: ViewUpdate) {
        if (!warm || this.rustWarmed || !completer.enabled()) return;
        if (!u.transactions.some((tr) => ["select", "input", "delete"].some((event) => tr.isUserEvent(event)))) return;
        const { state } = u;
        const fence = fenceAt(state, state.selection.main.head);
        const language = fence && languageOf(fence, (from, to) => state.sliceDoc(from, to));
        if (!language || !waitsForCaret(language)) return;
        this.rustWarmed = true;
        this.warmUp(new Set([language]));
      }
      attached = false;
      /** The text the user's last typing left, until completion is attached. */
      typedIn: EditorState["doc"] | null = null;
      update(u: ViewUpdate) {
        this.warmRust(u);
        if (!this.attached && u.transactions.some((tr) => tr.docChanged && tr.isUserEvent("input.type"))) this.typedIn = u.state.doc;
        if (this.attached || this.loading || (!u.selectionSet && !u.docChanged)) return;
        if (!completer.enabled() || !fenceAt(u.state, u.state.selection.main.head)) return;
        this.loading = true;
        const view = u.view;
        void completionMod.load().then((m) => {
          this.attached = true;
          if (!view.dom.isConnected) return;
          const { doc } = view.state;
          attachCodeCompletion(view, m, completer);
          // Typed while it loaded: list the names as for the last letter typed.
          if (this.typedIn === doc) view.dispatch({ userEvent: "input.type" });
          this.typedIn = null;
        }, () => (this.loading = false));
      }
      destroy() {
        this.destroyed = true;
        for (const release of this.releases) release();
        if (this.warmTimer !== null) clearTimeout(this.warmTimer);
      }
    },
  );
  return [codeCompletionCompartment.of(completionMod.value ? codeCompletionExtensions(completionMod.value, completer) : []), loader];
}

function lazyCodeCompletionSource(completer: CodeCompleter): CompletionSource {
  return async (cx) => {
    if (!completer.enabled() || !fenceAt(cx.state, cx.pos)) return null;
    if (!completionMod.value) askAgainOnTyping(cx);
    const m = completionMod.value ?? (await completionMod.load());
    if (cx.aborted) return null;
    if (cx.view) {
      attachCodeCompletion(cx.view, m, completer);
      return m.codeCompletionSource(new CompletionContext(cx.view.state, cx.pos, cx.explicit, cx.view));
    }
    return m.codeCompletionSource(cx);
  };
}

function lazyTabComplete(completer: CodeCompleter): Command {
  return (view) => {
    const m = completionMod.value;
    if (m) {
      attachCodeCompletion(view, m, completer);
      return m.tabComplete(view);
    }
    if (selectedCompletion(view.state)) return acceptCompletion(view);
    const { main } = view.state.selection;
    if (!completer.enabled() || !main.empty || !fenceAt(view.state, main.head)) return false;
    void completionMod.load().then((m) => {
      if (!view.dom.isConnected) return;
      attachCodeCompletion(view, m, completer);
      m.tabComplete(view);
    }, () => {});
    return true;
  };
}

/** TeX math completion, loaded when the caret is after `\` or `{` (or explicit ⌃Space). */
const texMod = lazy(() => import("./texCompletion"));
const lazyTexCompletion: CompletionSource = async (cx) => {
  if (!cx.explicit && !cx.matchBefore(/\\[a-zA-Z]*|\{[a-zA-Z0-9:*_-]*$/)) return null;
  if (!texMod.value) askAgainOnTyping(cx);
  const m = texMod.value ?? (await texMod.load());
  return cx.aborted ? null : m.texCompletion(cx);
};

/** The language server client, loaded once a code block asks for it. */
import { loadLanguageServer as lsp } from "./lspLoader";
import { askAgainOnTyping, codeNames } from "./completionKinds";
import { menuSelectAll, selectCodeKey } from "./selectAll";

const searchCompartment = new Compartment();

type SearchBundle = {
  findPanel: typeof import("./findPanel");
  cmSearch: typeof import("@codemirror/search");
};

const search = lazy(async (): Promise<SearchBundle> => {
  const [findPanel, cmSearch] = await Promise.all([import("./findPanel"), import("@codemirror/search")]);
  return { findPanel, cmSearch };
});

/** Load `@codemirror/search` and `findPanel` on demand and attach them to `view`. */
export async function ensureSearch(view: EditorView, source = false): Promise<SearchBundle> {
  const bundle = await search.load();
  const current = searchCompartment.get(view.state);
  if (Array.isArray(current) && current.length === 0) {
    view.dispatch({
      effects: searchCompartment.reconfigure([
        bundle.findPanel.findBar,
        keymap.of(bundle.cmSearch.searchKeymap),
        ...(source ? [bundle.cmSearch.highlightSelectionMatches()] : []),
      ]),
    });
  }
  return bundle;
}

const runSearch = (view: EditorView, source: boolean, fn: (b: SearchBundle) => void) => {
  void ensureSearch(view, source).then(fn);
  return true;
};

export const lazySearchKeymap = (source: boolean): readonly KeyBinding[] => [
  { key: "Mod-f", run: (v) => runSearch(v, source, ({ cmSearch }) => cmSearch.openSearchPanel(v)), scope: "editor search-panel" },
  { key: "Alt-Mod-f", run: (v) => runSearch(v, source, ({ findPanel }) => findPanel.openReplace(v)), scope: "editor search-panel" },
  { key: "F3", run: (v) => runSearch(v, source, ({ cmSearch }) => cmSearch.findNext(v)), shift: (v) => runSearch(v, source, ({ cmSearch }) => cmSearch.findPrevious(v)), scope: "editor search-panel" },
  { key: "Mod-g", run: (v) => runSearch(v, source, ({ cmSearch }) => cmSearch.findNext(v)), shift: (v) => runSearch(v, source, ({ cmSearch }) => cmSearch.findPrevious(v)), scope: "editor search-panel" },
  { key: "Mod-d", run: (v) => runSearch(v, source, ({ cmSearch }) => cmSearch.selectNextOccurrence(v)), scope: "editor" },
  { key: "Mod-Shift-l", run: (v) => runSearch(v, source, ({ cmSearch }) => cmSearch.selectSelectionMatches(v)), scope: "editor" },
];

const extraHighlightCompartment = new Compartment();

function lazyCodeHighlights(): Extension {
  const initial = extraCodeHighlights();
  const build = (styles: ReturnType<typeof extraCodeHighlights>) => styles.map((s) => syntaxHighlighting(s));
  const sync = ViewPlugin.fromClass(
    class {
      count = initial.length;
      pending = false;
      check(view: EditorView) {
        const current = extraCodeHighlights();
        if (current.length === this.count || this.pending) return;
        this.pending = true;
        queueMicrotask(() => {
          this.pending = false;
          if (!view.dom.isConnected) return;
          const next = extraCodeHighlights();
          if (next.length === this.count) return;
          this.count = next.length;
          view.dispatch({ effects: extraHighlightCompartment.reconfigure(build(next)) });
        });
      }
      constructor(view: EditorView) {
        this.check(view);
      }
      update(u: ViewUpdate) {
        if (syntaxTree(u.state) !== syntaxTree(u.startState)) this.check(u.view);
      }
    },
  );
  return [extraHighlightCompartment.of(build(initial)), sync];
}

/** Code language catalog (`@codemirror/language-data` + custom modes), loaded
 *  lazily only when a note contains fenced code blocks or a source file opens. */
const languages = lazy(() => import("./languages").then((m) => m.languages));
export const getLoadedLanguages = () => languages.value ?? null;
export const loadLanguages = () => languages.load();

/** Load the languages a note's code blocks (or a source file) are in, so its
 *  editor's first drawing has their colours rather than gaining them a moment
 *  later. Gives up waiting after `ms`: a language still loading then colours
 *  the editor when it comes, as it would have anyway. Null when they're all
 *  loaded already: nothing to wait for. */
export function preloadLanguages(text: string, path: string, source: boolean, ms = 400): Promise<unknown> | null {
  const infos = source ? null : [...text.matchAll(/^[ \t>]*(?:`{3,}|~{3,})[ \t]*([^\s`~][^\n]*)/gm)].map((m) => m[1]);
  if (infos && !infos.length) return null;
  const collect = (langs: typeof import("./languages").languages) => {
    const wanted = new Set<LanguageDescription>();
    if (source) {
      const found = LanguageDescription.matchFilename(langs, fileName(path));
      if (found) wanted.add(found);
    } else {
      for (const info of infos!) {
        const found = codeLanguage(info, langs);
        if (found instanceof LanguageDescription) wanted.add(found);
      }
    }
    return [...wanted].filter((d) => !d.support).map((d) => d.load().catch(() => {}));
  };
  if (languages.value) {
    const loading = collect(languages.value);
    if (!loading.length) return null;
    return Promise.race([Promise.all(loading), new Promise((r) => setTimeout(r, ms))]);
  }
  const pending = loadLanguages().then((langs) => Promise.all(collect(langs)));
  return Promise.race([pending, new Promise((r) => setTimeout(r, ms))]);
}

/** Heading section folding (matches `@codemirror/lang-markdown`'s `headerIndent`). */
const headerIndent = foldService.of((state, start, end) => {
  for (let node: SyntaxNode | null = syntaxTree(state).resolveInner(end, -1); node; node = node.parent) {
    if (node.from < start) break;
    const level = headingLevel(node.name);
    if (level === null) continue;
    let last = node;
    for (;;) {
      const next = last.nextSibling;
      if (!next) break;
      const nextLevel = headingLevel(next.name);
      if (nextLevel !== null && nextLevel <= level) break;
      last = next;
    }
    if (last.to > end) return { from: end, to: last.to };
  }
  return null;
});

function leftOverSpace(node: SyntaxNode, from: number, to: number) {
  const ranges: { from: number; to: number }[] = [];
  for (let n = node.firstChild, pos = from; ; n = n.nextSibling) {
    const nextPos = n ? n.from : to;
    if (nextPos > pos) ranges.push({ from: pos, to: nextPos });
    if (!n) break;
    pos = n.to;
  }
  return ranges;
}

/** Embedded HTML/CSS/JS parser, loaded on demand only when a note contains HTML. */
const htmlParser = lazy(() => import("@codemirror/lang-html").then((m): Parser => m.html({ matchClosingTags: false }).language.parser));

/** Markdown language support without eagerly pulling `@codemirror/lang-html`
 *  (+ CSS and JS/TS/JSX/TSX Lezer parsers) into the startup bundle. */
function markdownSupport(): LanguageSupport {
  const wrap = parseMixed((node, input) => {
    const name = node.name;
    if (name === "FencedCode" || name === "CodeBlock") {
      if (node.to - node.from > MAX_PARSED_BLOCK) return null;
      let info = "";
      if (name === "FencedCode") {
        const infoNode = node.node.getChild("CodeInfo");
        if (infoNode) info = input.read(infoNode.from, infoNode.to);
      }
      const word = info ? (fenceWords(info)[0] ?? "") : "";
      if (word) {
        let overlay: ((n: SyntaxNodeRef) => boolean) | { from: number; to: number }[] = (n) => n.name === "CodeText";
        const text = name === "FencedCode" ? node.node.getChild("CodeText") : null;
        if (text) {
          const python = isPython(word);
          const header = magicAt((a, b) => input.read(a, b), text.from, text.to, python);
          if (header?.foreign) return null;
          if (header && !python) {
            const from = text.from + header.body;
            if (from >= text.to) return null;
            overlay = [{ from, to: text.to }];
            if (header.packageName !== undefined) {
              overlay = packageFiles(input.read(text.from, text.to), header.body)
                .filter((f) => isRustFile(f) && f.end > f.start)
                .map((f) => ({ from: text.from + f.start, to: text.from + f.end }));
              if (!overlay.length) return null;
            }
          }
        }
        if (!languages.value && !/^(markdown|md)$/i.test(word)) {
          return {
            parser: ParseContext.getSkippingParser(
              loadLanguages().then((langs) => {
                const found = codeLanguage(info, langs);
                return found instanceof LanguageDescription ? found.load() : undefined;
              }),
            ),
            overlay,
            bracketed: name === "FencedCode",
          };
        }
        const found = codeLanguage(info, getLoadedLanguages());
        const parser = found instanceof LanguageDescription
          ? (found.support ? found.support.language.parser : ParseContext.getSkippingParser(found.load()))
          : (found?.parser ?? null);
        if (parser) return { parser, overlay, bracketed: name === "FencedCode" };
      }
    } else if (name === "HTMLBlock" || name === "HTMLTag" || name === "CommentBlock") {
      return {
        parser: htmlParser.value ?? ParseContext.getSkippingParser(htmlParser.load()),
        overlay: leftOverSpace(node.node, node.from, node.to),
      };
    }
    return null;
  });
  // No `:emoji:` codes: the `:https:` of `Link:https://…` would be one, not an address.
  const lang = new Language(markdownLanguage.data, noteParser(markdownLanguage.parser as MarkdownParser, [obsidian, { wrap, remove: ["Emoji"] }]), [], "markdown");
  return new LanguageSupport(lang, [headerIndent, pasteURLAsLink, tightMarkdownKeymapExtension]);
}

const BLANK_QUOTE_LINE = /^[ \t>]*$/;
const LIST_MARKER_START = /^[ \t>]*(?:[-+*] |\d+[.)] )/;
const continueTightList = insertNewlineContinueMarkupCommand({ nonTightLists: false });

function stripLooseListBlank(text: string, lb: string): string | null {
  if (!text.startsWith(lb)) return null;
  const second = text.indexOf(lb, lb.length);
  if (second < lb.length) return null;
  const blank = text.slice(lb.length, second);
  const rest = text.slice(second + lb.length);
  return BLANK_QUOTE_LINE.test(blank) && LIST_MARKER_START.test(rest) ? lb + rest : null;
}

const insertNewlineContinueTight: Command = (target) => {
  let captured: Transaction | null = null;
  const handled = continueTightList({
    state: target.state,
    dispatch: (tr) => { captured = tr; },
  });
  if (!handled || !captured) return false;
  const tr: Transaction = captured;
  const lb = target.state.lineBreak;
  let tightened = false;
  const edits: { from: number; to: number; insert: string }[] = [];
  const cuts: [number, number][] = [];

  tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    const text = inserted.toString();
    const stripped = stripLooseListBlank(text, lb);
    if (stripped !== null) {
      edits.push({ from: fromA, to: toA, insert: stripped });
      cuts.push([fromA, text.length - stripped.length]);
      tightened = true;
      return;
    }
    edits.push({ from: fromA, to: toA, insert: text });
  });

  if (!tightened) {
    target.dispatch(tr);
    return true;
  }

  const ranges = tr.selection?.ranges.map((r, i) => {
    const orig = target.state.selection.ranges[i];
    let cut = 0;
    for (const [pos, delta] of cuts) if (!orig || pos <= orig.from) cut += delta;
    return EditorSelection.range(Math.max(0, r.anchor - cut), Math.max(0, r.head - cut));
  });

  target.dispatch(
    target.state.update({
      changes: target.state.changes(edits),
      selection: ranges ? EditorSelection.create(ranges, tr.selection?.mainIndex ?? 0) : undefined,
      scrollIntoView: true,
      userEvent: "input",
    }),
  );
  return true;
};

const tightMarkdownKeymapExtension = Prec.high(
  keymap.of([
    { key: "Enter", run: insertNewlineContinueTight },
    { key: "Backspace", run: deleteMarkupBackward },
  ]),
);

/** Cached fence language word -> Language / LanguageDescription so parseMixed
 *  doesn't linearly rescan all ~130 languages for every code block. */
const codeLanguages = new Map<string, Language | LanguageDescription | null>();

/** The language a code block's info string names. */
function codeLanguage(info: string, langs: typeof import("./languages").languages | null): Language | LanguageDescription | null {
  // Its first word: the rest (`disabled`) names no language.
  const word = fenceWords(info)[0] ?? "";
  // Not looked up: `text` would match LaTeX's `tex`.
  if (isPlainText(word)) return null;
  if (/^(markdown|md)$/i.test(word)) return fencedMarkdown;
  if (!langs) return null;
  let cached = codeLanguages.get(word);
  if (cached === undefined) {
    // A manim cell is Python.
    const name = /^manim$/i.test(word) ? "python" : word;
    cached = LanguageDescription.matchLanguageName(langs, name, true) ?? LanguageDescription.matchFilename(langs, `x.${name}`);
    codeLanguages.set(word, cached);
  }
  return cached;
}

/** Replacing text all around a selection, without saying where it goes (a
 *  merge, a format), leaves it with its ends swapped in CodeMirror: the next
 *  keystroke throws. It becomes a cursor after what replaced it. */
const selectionInOrder = EditorState.transactionFilter.of((tr) => {
  if (!tr.docChanged || tr.selection) return tr;
  const { ranges, mainIndex } = tr.startState.selection.map(tr.changes);
  if (ranges.every((r) => r.from <= r.to)) return tr;
  const selection = EditorSelection.create(ranges.map((r) => (r.from <= r.to ? r : EditorSelection.cursor(r.from))), mainIndex);
  return [tr, { selection, sequential: true }];
});

/** Folding one section: ⌥⌘[ and ⌥⌘] everywhere, as CodeMirror has them on a
 *  Mac. Its Linux keys (Ctrl+Shift+[ and ]) are Orchid's Fold all headings and
 *  Unfold all headings, as are its own fold-all keys. */
const foldKeys = foldKeymap
  .filter((b) => b.run !== foldAll && b.run !== unfoldAll)
  .map((b) => ({ run: b.run, key: b.mac?.replace("Cmd", "Mod") ?? b.key }));

/** ⌘[ and ⌘] are Go back / Go forward, not indent (Tab and ⇧Tab indent). */
export const editingKeys = defaultKeymap
  .filter((b) => b.key !== "Mod-[" && b.key !== "Mod-]")
  .map((b) => (b.run === moveLineUp || b.run === moveLineDown ? { ...b, run: allCursorsMove(b.run) } : b));

/** ⌥↑ / ⌥↓ with several cursors: if one is already at that end of the note,
 *  CodeMirror makes a selection that isn't one, and throws. Nothing moves. */
function allCursorsMove(run: Command): Command {
  const down = run === moveLineDown;
  return (view) => {
    const { doc, selection } = view.state;
    const atEnd = down ? doc.lineAt(selection.ranges[selection.ranges.length - 1].to).number === doc.lines : doc.lineAt(selection.ranges[0].from).number === 1;
    return selection.ranges.length > 1 && atEnd ? true : run(view);
  };
}

/** Several cursors at once, typing at each: ⌥⌘↑ / ⌥⌘↓ add one above or
 *  below, ⌘D adds the next match of the selection, ⇧⌘L selects every match,
 *  ⌘-click adds one where clicked, ⌥-drag selects a column. Esc goes back to one. */
const severalCursors: Extension = [EditorState.allowMultipleSelections.of(true), rectangularSelection(), crosshairCursor()];

/** Has CodeMirror measure its lines' heights again, which clicks and the
 *  drawn selection go by. CodeMirror (6.43) only does when the content's
 *  height changes, and a short note's content fills the window whatever its
 *  lines do, so it's asked for through its internal flag. */
export function remeasureLines(view: EditorView) {
  (view as unknown as { viewState: { mustMeasureContent: boolean } }).viewState.mustMeasureContent = true;
  view.requestMeasure();
}

/** A block that changes size after it's drawn (a diagram, drawn once its
 *  code loads) isn't seen by CodeMirror, whose heights would then be stale
 *  until the next edit. Each is watched. */
const measureOnResize = ViewPlugin.fromClass(
  class {
    observer: ResizeObserver;
    children: MutationObserver;
    watched = new Map<Element, number>();
    constructor(view: EditorView) {
      this.observer = new ResizeObserver((entries) => {
        if (document.documentElement.classList.contains("sizing-font")) return;
        let changed = false;
        for (const entry of entries) {
          const height = entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height;
          const prev = this.watched.get(entry.target);
          this.watched.set(entry.target, height);
          if (prev !== undefined && prev >= 0 && Math.abs(height - prev) >= 0.5) changed = true;
        }
        if (changed) remeasureLines(view);
      });
      // Text edits inside a line leave the block list alone. Observe just
      // direct children so newly drawn widgets are watched before layout.
      const content = view.contentDOM;
      this.children = new MutationObserver((records) => {
        for (const record of records) {
          for (const node of record.removedNodes) {
            if (node instanceof Element && node.parentNode !== content && this.watched.delete(node)) {
              this.observer.unobserve(node);
            }
          }
          for (const node of record.addedNodes) {
            if (node instanceof Element && node.parentNode === content) this.watch(node);
          }
        }
      });
      this.children.observe(content, { childList: true });
      for (const child of content.children) this.watch(child);
    }
    watch(child: Element) {
      if (
        child.classList.contains("cm-line") ||
        child.classList.contains("cm-code-window-gap") ||
        child.classList.contains("cm-widgetBuffer") ||
        child.classList.contains("cm-cell-host-block") ||
        this.watched.has(child)
      ) return;
      this.watched.set(child, -1);
      this.observer.observe(child);
    }
    destroy() {
      this.children.disconnect();
      this.observer.disconnect();
    }
  },
);

/** CodeMirror's `MouseSelection` auto-scrolls on a 50 ms `setInterval` (20 fps),
 *  which looks stuttery on 60/120 Hz macOS displays when dragging past the top
 *  or bottom edge. Upgrade its active `setScrollSpeed` to a `requestAnimationFrame`
 *  loop at the same px/s speed with subpixel accumulation. It also only extends
 *  a drag when the pointer moves, so a page scrolled by wheel or trackpad
 *  mid-drag left the selection behind until then: a scroll extends it too. */
interface InternalMouseSelection {
  scrollSpeed: { x: number; y: number };
  scrolling: number;
  startEvent: MouseEvent;
  lastEvent: MouseEvent;
  dragging: boolean | null;
  scrollParents: { x: HTMLElement | null; y: HTMLElement | null };
  setScrollSpeed(sx: number, sy: number): void;
  select(event: MouseEvent): void;
  destroy(): void;
}

const patchedMouseSelections = new WeakSet<InternalMouseSelection>();

function upgradeMouseSelection(view: EditorView) {
  const ms = (view as unknown as { inputState?: { mouseSelection?: InternalMouseSelection | null } }).inputState?.mouseSelection;
  if (!ms || patchedMouseSelections.has(ms) || typeof ms.setScrollSpeed !== "function" || typeof ms.select !== "function" || !ms.scrollParents) return;
  patchedMouseSelections.add(ms);
  let follow = 0;
  const onScroll = () => {
    // Once a frame, and only a drag under way: a click isn't one.
    follow ||= requestAnimationFrame(() => {
      follow = 0;
      if (ms.dragging === false && ms.lastEvent !== ms.startEvent) ms.select(ms.lastEvent);
    });
  };
  view.scrollDOM.addEventListener("scroll", onScroll, { passive: true });
  const destroy = ms.destroy;
  ms.destroy = () => {
    view.scrollDOM.removeEventListener("scroll", onScroll);
    cancelAnimationFrame(follow);
    destroy.call(ms);
  };
  if (ms.scrolling > -1) {
    clearInterval(ms.scrolling);
    ms.scrolling = -1;
  }
  let raf = 0;
  let lastTime = 0;
  let remX = 0;
  let remY = 0;
  const step = (now: number) => {
    raf = 0;
    const { x: sx, y: sy } = ms.scrollSpeed;
    if (!sx && !sy) return;
    const dt = lastTime ? Math.min(50, Math.max(4, now - lastTime)) : 16.67;
    lastTime = now;
    const factor = dt / 50;
    remX += sx * factor;
    remY += sy * factor;
    let dx = Math.trunc(remX);
    let dy = Math.trunc(remY);
    remX -= dx;
    remY -= dy;
    let moved = false;
    if (dx && ms.scrollParents.x) {
      const before = ms.scrollParents.x.scrollLeft;
      ms.scrollParents.x.scrollLeft += dx;
      moved ||= ms.scrollParents.x.scrollLeft !== before;
      dx = 0;
    }
    if (dy && ms.scrollParents.y) {
      const before = ms.scrollParents.y.scrollTop;
      ms.scrollParents.y.scrollTop += dy;
      moved ||= ms.scrollParents.y.scrollTop !== before;
      dy = 0;
    }
    if (dx || dy) {
      view.dom.ownerDocument.defaultView?.scrollBy(dx, dy);
      moved = true;
    }
    if (moved && ms.dragging === false) ms.select(ms.lastEvent);
    if (ms.scrollSpeed.x || ms.scrollSpeed.y) raf = requestAnimationFrame(step);
  };
  ms.setScrollSpeed = (sx: number, sy: number) => {
    ms.scrollSpeed = { x: sx, y: sy };
    if (sx || sy) {
      if (!raf) {
        lastTime = 0;
        raf = requestAnimationFrame(step);
      }
    } else if (raf) {
      cancelAnimationFrame(raf);
      raf = 0;
      remX = 0;
      remY = 0;
    }
  };
}

const smoothDragScroll = EditorView.domEventHandlers({
  mousedown(e, view) {
    if (e.button === 0) queueMicrotask(() => upgradeMouseSelection(view));
    return false;
  },
});

/** What note and source editors both have: undo, the selection drawn and
 *  several cursors, auto-indent and closing brackets, find, wrapped lines. */
export function editingBasics(source = false): Extension[] {
  return [
    history(),
    EditorView.updateListener.of(({ view, startState, state }) => {
      if (startState.field(historyField, false) !== state.field(historyField, false)) historyChanged(view);
    }),
    codeClipboard,
    selectionInOrder,
    smoothDragScroll,
    drawSelection(),
    ...(source ? [] : [selectedLineEnds, measureOnResize]),
    severalCursors,
    dropCursor(),
    indentOnInput(),
    // Four spaces, as Python, Julia and Rust indent (CodeMirror's is two).
    indentUnit.of("    "),
    closeBrackets(),
    stringBrackets,
    searchCompartment.of([]),
    EditorView.lineWrapping,
    errorRuler,
  ];
}

/** What makes each view differ; the rest of the editor is the same in all three. */
const viewMode = new Compartment();

const VIEW_EXTENSIONS: Record<ViewMode, Extension> = {
  edit: [rendering, cellsShown.of(true)],
  read: [
    rendering,
    cellsShown.of(true),
    reading.of(true),
    EditorState.readOnly.of(true),
    EditorView.editable.of(false),
    EditorView.editorAttributes.of({ class: "cm-reading" }),
  ],
  raw: EditorView.editorAttributes.of({ class: "cm-raw" }),
};

function viewExtensions(mode: ViewMode): Extension {
  return VIEW_EXTENSIONS[mode];
}

/** `state` (cached from an earlier view) set up for `mode`. */
export function withViewMode(state: EditorState, mode: ViewMode): EditorState {
  const next = viewExtensions(mode);
  if (viewMode.get(state) === next) return state;
  return state.update({ effects: viewMode.reconfigure(next) }).state;
}

/** Show `view` in another view mode, keeping the line at the top in place
 *  (rendering changes how tall everything above it is). */
export function setViewMode(view: EditorView, mode: ViewMode) {
  view.dispatch({ effects: [viewMode.reconfigure(viewExtensions(mode)), view.scrollSnapshot()] });
}

/** Notebook/cell execution, cell selection, and code formatting (~116 KB raw),
 *  loaded when a note is a notebook or contains a fenced code block. Once
 *  loaded, attached synchronously to new editors. */
const notebookCompartment = new Compartment();
const notebookBundle = lazy(() => import("./notebookBundle"));
export const loadNotebookBundle = () => notebookBundle.load();
export const isNotebookBundleLoaded = () => notebookBundle.value !== undefined;

function attachNotebookBundle(view: EditorView, m: typeof import("./notebookBundle"), deps: NotebookBundleDeps) {
  const cur = notebookCompartment.get(view.state);
  if (Array.isArray(cur) && cur.length === 0) {
    view.dispatch({ effects: notebookCompartment.reconfigure(m.buildNotebookExtensions(deps)) });
  }
}

function hasFencedCode(tree: Tree, from?: number, to?: number): boolean {
  let hit = false;
  tree.iterate({
    from,
    to,
    enter: (node) => {
      if (hit) return false;
      if (node.name === "FencedCode") {
        hit = true;
        return false;
      }
      return holdsBlocks(node.name);
    },
  });
  return hit;
}

/** ⇧↵ in a code block pressed before what runs it has loaded: run once it has,
 *  not a new line in the code. After the bundle's own ⇧↵, which goes first. */
function runOnceLoaded(deps: NotebookBundleDeps): Extension {
  let loaded = false;
  const run: Command = (view) => {
    if (loaded || !view.state.facet(cellsShown) || !fenceAt(view.state, view.state.selection.main.head)) return false;
    void Promise.all([loadNotebookBundle(), deps.cells.ensureLoaded?.()]).then(([m]) => {
      loaded = true;
      if (!view.dom.isConnected) return;
      attachNotebookBundle(view, m, deps);
      if (!m.runCellAt(view, view.state.selection.main.head)) insertNewlineAndIndent(view);
    }, () => {});
    return true;
  };
  return keymap.of([{ key: "Shift-Enter", run }]);
}

function lazyNotebook(deps: NotebookBundleDeps): Extension {
  if (notebookBundle.value) return [notebookCompartment.of(notebookBundle.value.buildNotebookExtensions(deps)), runOnceLoaded(deps)];
  const loader = ViewPlugin.fromClass(
    class {
      loaded = false;
      constructor(view: EditorView) {
        if (isNotebook(deps.path()) || hasFencedCode(syntaxTree(view.state))) this.load(view);
      }
      update(u: ViewUpdate) {
        if (this.loaded) return;
        if (!u.docChanged && syntaxTree(u.state) === syntaxTree(u.startState)) return;
        if (isNotebook(deps.path())) {
          this.load(u.view);
          return;
        }
        const tree = syntaxTree(u.state);
        const startTree = syntaxTree(u.startState);
        if (u.docChanged && startTree.length >= u.startState.doc.length && tree.length >= u.state.doc.length) {
          let hit = false;
          u.changes.iterChangedRanges((_fromA, _toA, fromB, toB) => {
            if (hit) return;
            const lineFrom = u.state.doc.lineAt(fromB).from;
            const lineTo = u.state.doc.lineAt(toB).to;
            if (hasFencedCode(tree, lineFrom, lineTo)) hit = true;
          });
          if (hit) this.load(u.view);
        } else if (hasFencedCode(tree)) {
          this.load(u.view);
        }
      }
      load(view: EditorView) {
        this.loaded = true;
        void deps.cells?.ensureLoaded?.();
        void loadNotebookBundle().then(
          (m) => {
            if (view.dom.isConnected) attachNotebookBundle(view, m, deps);
          },
          () => (this.loaded = false),
        );
      }
    },
  );
  return [notebookCompartment.of([]), runOnceLoaded(deps), loader];
}

export function editorExtensions(deps: EditorDeps, mode: ViewMode = "edit"): Extension[] {
  const completer: CodeCompleter = {
    runs: (language) => deps.cells?.runs(language) ?? false,
    enabled: () => deps.codeCompletion?.() ?? true,
    kernel: (language, code, cursor, variables) =>
      deps.cells ? deps.backend.completeCode(deps.path(), language, code, cursor, variables) : Promise.resolve(null),
    arguments: (language, callee) => (deps.cells ? deps.backend.codeArguments(deps.path(), language, callee) : Promise.resolve(null)),
    server: async (language, text, offset) => (deps.cells ? (await lsp()).cellNames(deps.backend, deps.path(), language, text, offset) : null),
    signature: async (language, text, offset, name) => (deps.cells ? (await lsp()).cellSignature(deps.backend, deps.path(), language, text, offset, name) : null),
    docs: async (language, text, offset, keyword, signal) => (deps.cells ? (await lsp()).cellDocs(deps.backend, deps.path(), language, text, offset, keyword, signal) : null),
    unreachable: async (language, text) => (deps.cells ? (await lsp()).cellUnreachable(deps.backend, deps.path(), language, text) : null),
    analyze: (language, codes) => (deps.cells ? deps.backend.analyzeCells(language, codes) : Promise.resolve(codes.map(() => null))),
  };
  return [
    ...editingBasics(),
    fences,
    // No automatic capitalisation: `print` stays `print` in a code block
    // (and a note opens with the words as typed). Spelling correction stays on.
    EditorView.contentAttributes.of({ spellcheck: "true", autocorrect: "on", autocapitalize: "off", writingsuggestions: "false" }),
    markdownSupport(),
    mathPairs,
    wrapSelection,
    codeBrackets,
    windowedSyntaxHighlighting(noteHighlights),
    lazyCodeHighlights(),
    previewHooks.of({
      embedUrl: (target, kind) => embedUrl(deps.backend, deps.path(), target, kind === "markdown", () => deps.filesVersion?.()),
      knownEmbedUrl: (target, kind) => knownEmbedUrl(deps.path(), target, kind === "markdown", deps.filesVersion?.()),
      resolves: (target, kind) =>
        deps.resolves?.(deps.path(), target, kind === "markdown") ?? true,
      follow: deps.onFollow,
      notePath: () => deps.path(),
      renderScene: async (code) =>
        (await deps.backend.renderScene(deps.path(), code)).map((s) => ({ src: deps.backend.mediaUrl(s.path), mime: s.mime })),
    }),
    viewMode.of(viewExtensions(mode)),
    codeFolding({ placeholderText: "…" }),
    folding,
    deps.cells
      ? lazyNotebook({ backend: deps.backend, path: deps.path, cells: deps.cells, askCopilot: deps.askCopilot, chooseLanguage: deps.chooseLanguage, onFollow: deps.onFollow })
      : [],
    enterTypedInFull,
    autocompletion({
      // Code's names get their kind's icon and font (links, headings and tags don't).
      ...codeNames,
      activateOnTypingDelay: 12,
      updateSyncTime: 12,
      override: [
        wikilinkCompletion(deps.backend, deps.notes, deps.path, deps.filesVersion, deps.recent),
        headingCompletion(deps.backend, deps.path, deps.openText, deps.filesVersion),
        tagCompletion(deps.backend, deps.filesVersion),
        lazySlashCompletion,
        lazyTexCompletion,
        lazyCodeCompletionSource(completer),
      ],
      icons: false,
    }),
    lazyCodeCompletion(
      completer,
      deps.cells
        ? async (languages) => {
            const m = await lsp();
            const note = deps.path();
            const held = await Promise.all(Array.from(languages, (lang) => m.warmCellServer(deps.backend, note, lang)));
            return () => held.forEach((release) => release());
          }
        : undefined,
    ),
    deps.cells
      ? codeDocs(
          async (view, pos, signal) => {
            if (!fenceAt(view.state, pos)) return null;
            const [m] = await Promise.all([completionMod.load(), lsp()]);
            if (signal?.aborted) return undefined;
            return m.codeBlockDocs(completer, view.state, pos, signal);
          },
          (url) => void deps.backend.openExternal(url),
          (view, pos) => {
            const fence = fenceAt(view.state, pos);
            const body = fence?.getChild("CodeText");
            return !!body && pos >= body.from && pos < body.to;
          },
        )
      : [],
    tagMarks,
    followLinks(deps.onFollow),
    ...(deps.onHoverLink ? [hoverLinks(deps.onHoverLink, () => deps.hoverPreview?.() ?? true)] : []),
    deps.aster ? asterPaste(deps.path, deps.aster.save, deps.aster.notify) : [],
    deps.onPasteImages ? pastedImages(deps.onPasteImages) : [],
    pastedHtml(deps.backend),
    selectionCount,
    keymap.of([
      ...closeBracketsKeymap,
      ...completionKeymap,
      ...lazySearchKeymap(false),
      ...historyKeymap,
      ...foldKeys,
      { key: "Tab", run: lazyTabComplete(completer) },
      { key: "Tab", run: indentQuoted, shift: unindentQuoted },
      indentWithTab,
      selectCodeKey,
      ...editingKeys,
    ]),
    menuSelectAll,
    flashChanges,
    orchidTheme,
    popupSpace,
    paneWidth,
  ];
}

