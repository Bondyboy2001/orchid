import { closeBracketsKeymap } from "@codemirror/autocomplete";
import { historyKeymap, indentWithTab } from "@codemirror/commands";
import { bracketMatching, foldGutter, foldKeymap, LanguageDescription, syntaxHighlighting } from "@codemirror/language";
import { Compartment, type Extension } from "@codemirror/state";
import { EditorView, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { extensionOf, fileName } from "../paths";
import { runKind } from "../notebook/run";
import { isPython } from "../notebook/notebook";
import { sourceBuiltins } from "./builtins";
import { flashChanges } from "./flash";
import { chevron } from "../icons/lineIcon";
import { menuSelectAll } from "./selectAll";
import { editingBasics, editingKeys, ensureSearch, getLoadedLanguages, lazySearchKeymap, loadLanguages } from "./setup";
import { sourceCompletion, type SourceCompletionDeps } from "./sourceCompletion";
import { popupSpace } from "./popupSpace";
import { codeHighlight, sourceTheme } from "./theme";
import { typesetEditing } from "./typesetEditing";
import { typesetKind } from "./typesetScan";
import { selectionCount } from "./wordCount";

const PROSE_SOURCES = /\.(html?|typ|tex|txt)$/i;
const SELECTING_ATTR: Record<string, string> = { class: "cm-selecting" };
const EMPTY_ATTR: Record<string, string> = {};

/** A fold gutter marker: a drawn chevron in a box one line tall, centred on
 *  the line's first row (a text glyph sits on its baseline, below the numbers).
 *  It points down when the range is open and right when folded. */
export function foldMarker(open: boolean): HTMLElement {
  const box = document.createElement("span");
  box.className = open ? "cm-foldMarker open" : "cm-foldMarker";
  box.append(chevron());
  return box;
}

/** A code editor for source files (HTML, Python…): line numbers, folding,
 *  wrapped lines, the language picked from the file name, loaded on demand,
 *  and completion (its language server's). */
export function sourceExtensions(
  path: () => string,
  completion?: SourceCompletionDeps,
  runFile?: (path: string) => void,
): Extension[] {
  const language = new Compartment();
  const loadedLanguages = getLoadedLanguages();
  // Loaded already (`preloadLanguages`), it colours the very first drawing.
  const loaded = loadedLanguages ? LanguageDescription.matchFilename(loadedLanguages, fileName(path()))?.support : undefined;
  const load = ViewPlugin.define((view) => {
    let live = true;
    const apply = (langs: typeof import("./languages").languages) => {
      const found = LanguageDescription.matchFilename(langs, fileName(path()));
      if (!found) return;
      if (found.support) {
        if (live && !loaded) view.dispatch({ effects: language.reconfigure(found.support) });
        return;
      }
      void found.load().then((support) => {
        if (live) view.dispatch({ effects: language.reconfigure(support) });
      });
    };
    const cur = getLoadedLanguages();
    if (cur) apply(cur);
    else void loadLanguages().then(apply);
    return { destroy: () => (live = false) };
  });
  const loadSearchMatches = ViewPlugin.define((view) => {
    let live = true;
    if (!view.state.selection.main.empty) {
      void ensureSearch(view, true);
    }
    return {
      update(u: ViewUpdate) {
        if (live && u.selectionSet && !u.state.selection.main.empty) {
          void ensureSearch(u.view, true);
        }
      },
      destroy: () => {
        live = false;
      },
    };
  });
  return [
    // The empty line after a file's final newline is the end of the file,
    // not a line of it: no number, so it doesn't read as a blank line left over.
    lineNumbers({
      formatNumber: (n, state) => (n > 1 && n === state.doc.lines && state.doc.line(n).length === 0 ? "" : String(n)),
    }),
    highlightActiveLineGutter(),
    highlightActiveLine(),
    // The line's background is drawn over the selection: while text is
    // selected the theme hides it, so the selection shows in full.
    EditorView.editorAttributes.compute(["selection"], (state) =>
      state.selection.ranges.some((r) => !r.empty) ? SELECTING_ATTR : EMPTY_ATTR,
    ),
    foldGutter({ markerDOM: foldMarker }),
    ...editingBasics(true),
    // ⌘F / ⌥⌘F and selection match highlights load lazily via ensureSearch.
    loadSearchMatches,
    bracketMatching(),
    language.of(loaded ?? []),
    load,
    syntaxHighlighting(codeHighlight),
    sourceBuiltins(() => isPython(extensionOf(path()).slice(1))),
    completion ? sourceCompletion(path, completion) : [],
    typesetEditing(typesetKind(path())),
    // A click on a Typst or LaTeX file's pages flashes the text it shows.
    typesetKind(path()) ? flashChanges : [],
    // There a click shows its spot on the pages: ⌘-click does the same, rather than adding a caret.
    typesetKind(path()) ? EditorView.clickAddsSelectionRange.of(() => false) : [],
    EditorView.contentAttributes.of({ spellcheck: "false", autocorrect: "off", autocapitalize: "off" }),
    runFile ? keymap.of([{
      key: "Shift-Enter",
      run: () => {
        const file = path();
        if (!runKind(file)) return false;
        runFile(file);
        return true;
      },
    }]) : [],
    menuSelectAll,
    keymap.of([...closeBracketsKeymap, ...lazySearchKeymap(true), ...historyKeymap, ...foldKeymap, indentWithTab, ...editingKeys]),
    // Counts where the words are prose (a cover letter, a paper), not code.
    PROSE_SOURCES.test(path()) ? selectionCount : [],
    sourceTheme,
    popupSpace,
  ];
}
