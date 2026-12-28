// Completion in source files, as typed: the language server's (Python's ty,
// rust-analyzer, clangd, gopls, Julia's, Deno's…) once it runs, else what
// CodeMirror's own language knows (HTML's tags, CSS's properties). The list
// opens at the second letter of a word, or after what the server says starts
// one (`.`, `::`, `->`), drawn as Lapce draws it (completionKinds.ts): each
// name's kind icon, the letters typed picked out. Matching is contiguous, as
// in code blocks; Tab or Enter takes the highlighted name. Names only.
//
// The client (languageServer.ts) loads only once a source file opens.
import { acceptCompletion, autocompletion, selectedCompletion, type Completion, type CompletionContext, type CompletionResult, type CompletionSource, completeFromList } from "@codemirror/autocomplete";
import { Compartment, type EditorState, type Extension, Prec } from "@codemirror/state";
import { type EditorView, keymap, ViewPlugin } from "@codemirror/view";
import { SERVER_EXTENSIONS } from "@orchid/shared/gen/languages";
import type { Backend } from "../ipc/backend";
import { lazy } from "../lazy";
import { extensionOf } from "../paths";
import { ACCEPT_AGAIN_MS, enterTypedInFull, matching, plainInsert, typedInFull, WORD_BEFORE, wordStartAt } from "./completionMatch";
import { askAgainOnTyping, codeNames, withMatches } from "./completionKinds";
import { languageServer, loadLanguageServer } from "./lspLoader";
import { signatureLine } from "./signatureLine";
import { typesetKind } from "./typesetScan";

export interface SourceCompletionDeps {
  backend: Backend;
  /** Settings → Code completion. */
  enabled: () => boolean;
  /** Every file path in the vault: TeX and Typst complete paths from it. */
  files?: () => readonly string[];
}

const typesetLists = lazy(() => import("./typesetCompletion"));

/** Whether `path` has a language server: for others, asking would load the
 *  client module for nothing. */
const served = (path: string) => SERVER_EXTENSIONS.includes(extensionOf(path).slice(1).toLowerCase());

const WORD = /^[\p{L}\p{N}_$]*$/u;
const LEAN_WORD = /^[\p{L}\p{N}_$'!?₀-₉ₐ-ₜ]*$/u;

/** Tab: takes the highlighted name (once CodeMirror lets it); else indents. */
function take(view: EditorView): boolean {
  const picked = selectedCompletion(view.state);
  if (!picked) return false;
  if (!acceptCompletion(view)) {
    const doc = view.state.doc;
    setTimeout(() => {
      if (view.state.doc === doc && selectedCompletion(view.state) === picked) acceptCompletion(view);
    }, ACCEPT_AGAIN_MS);
  }
  return true;
}

export function sourceCompletion(path: () => string, deps: SourceCompletionDeps): Extension {
  /** This editor's language server extension, once it's known. */
  const attached = new Compartment();
  const attach = ViewPlugin.define((view) => {
    let live = true;
    if (deps.enabled() && served(path())) {
      void loadLanguageServer()
        .then((m) => m.attach(path(), deps.backend))
        .then((ext) => {
          if (live && ext && attached.get(view.state) !== ext) view.dispatch({ effects: attached.reconfigure(ext) });
        })
        .catch((e: unknown) => console.warn("language server:", e));
    }
    return { destroy: () => (live = false) };
  });
  const python = () => /\.pyi?$/i.test(path());
  const lean = () => /\.lean$/i.test(path());
  // TeX and Typst have no server here: their lists are built in, opening at
  // `\`, `#`, `@`, an argument's `{`, or maths' second letter. Loaded only
  // once such a file opens.
  const typeset = typesetKind(path());
  if (typeset) {
    typesetLists.load().catch(() => {});
    let list: CompletionSource | undefined;
    const ifEnabled: CompletionSource = async (cx) => {
      if (!deps.enabled()) return null;
      if (!typesetLists.value) askAgainOnTyping(cx);
      const { typesetCompletion } = await typesetLists.load();
      list ??= typesetCompletion(typeset, path, deps);
      return cx.aborted ? null : list(cx);
    };
    return [
      enterTypedInFull,
      autocompletion({ override: [ifEnabled], icons: false, activateOnTypingDelay: 0, ...codeNames }),
      Prec.high(keymap.of([{ key: "Tab", run: take }])),
    ];
  }
  return [
    attached.of([]),
    attach,
    enterTypedInFull,
    // The list opens as a word's second letter is typed, as in code blocks,
    // not after CodeMirror's 100 ms pause.
    autocompletion({ override: [source(deps.enabled, python, lean)], icons: false, activateOnTypingDelay: 0, ...codeNames }),
    // What a call takes, above it, while the caret is in its brackets.
    served(path())
      ? signatureLine(async (_state, open, name, view) => {
          const server = languageServer();
          return deps.enabled() && server?.attached(view) ? server.signatureAt(view, open, name) : null;
        })
      : [],
    Prec.high(keymap.of([{ key: "Tab", run: take }])),
  ];
}

function source(enabled: () => boolean, python: () => boolean, lean: () => boolean): CompletionSource {
  return async (cx: CompletionContext) => {
    if (!enabled()) return null;
    const word = WORD_BEFORE.exec(cx.state.sliceDoc(cx.state.doc.lineAt(cx.pos).from, cx.pos))?.[0] ?? "";
    // The list waits for a word's second letter.
    if (!cx.explicit && word.length === 1) return null;
    const server = languageServer();
    const result = server && cx.view && server.attached(cx.view) ? await server.complete(cx) : await builtin(cx);
    if (!result || cx.aborted) return null;
    return refined(result, cx, python(), lean());
  };
}

/** What the file's CodeMirror language completes (HTML's tags, CSS's
 *  properties…), its sources' lists joined. */
async function builtin(cx: CompletionContext): Promise<CompletionResult | null> {
  const sources = cx.state.languageDataAt<CompletionSource | readonly (string | Completion)[]>("autocomplete", cx.pos);
  const results = (await Promise.all(sources.map((s) => (typeof s === "function" ? s(cx) : completeFromList(s)(cx))))).filter((r) => !!r);
  const first = results[0];
  if (!first) return null;
  const seen = new Set<string>();
  const options: Completion[] = [];
  for (const r of results) {
    if (r.from !== first.from) continue;
    for (const o of r.options) {
      if (seen.has(o.label)) continue;
      seen.add(o.label);
      options.push(o.detail || o.info ? { ...o, detail: undefined, info: undefined } : o);
    }
  }
  return { from: first.from, options, validFor: WORD };
}

/** `result`'s options matched contiguously to what's typed, in its order;
 *  Python's private names wait for a `_`. Narrowed as typing goes on when
 *  the list is complete (`validFor`); else asked for again. */
function refined(result: CompletionResult, cx: CompletionContext, python: boolean, lean = false): CompletionResult | null {
  const all = result.options;
  const wordRe = lean ? LEAN_WORD : WORD;
  const pick = (typed: string, state: EditorState, pos: number) => {
    const shown = python && !typed.startsWith("_") ? all.filter((o) => !o.label.startsWith("_")) : all;
    const found = matching(shown, typed, 0, (name, q, lower) => wordStartAt(name, q, lower) > 0);
    return found.length && (!typedInFull(found, typed) || plainInsert.get(found[0]!)?.(state, pos) === false) ? found : null;
  };
  const typed = cx.state.sliceDoc(result.from, cx.pos);
  const options = pick(typed, cx.state, cx.pos);
  if (!options) return null;
  const { from } = result;
  const update = result.validFor
    ? (current: CompletionResult, at: number, _to: number, ucx: CompletionContext): CompletionResult | null => {
        const typed = ucx.pos >= from ? ucx.state.sliceDoc(from, ucx.pos) : "";
        const narrowed = ucx.pos >= from && at === from && wordRe.test(typed) ? pick(typed, ucx.state, ucx.pos) : null;
        return narrowed && withMatches({ ...current, options: narrowed }, typed);
      }
    : undefined;
  return withMatches({ from, options, filter: false, update }, typed);
}
