// Completion in source files, as typed: the language server's (Python's ty,
// rust-analyzer, clangd, gopls, Julia's, Deno's…) once it runs, else what
// CodeMirror's own language knows (HTML's tags, CSS's properties). The list
// opens at the second letter of a word, or after what the server says starts
// one (`.`, `::`, `->`), drawn as Lapce draws it (completionKinds.ts): each
// name's kind icon, the letters typed picked out. Matching is contiguous, as
// in code blocks; Tab or Enter takes the highlighted name. Names only.
//
// The client (languageServer.ts) loads only once a source file opens.
import { acceptCompletion, autocompletion, pickedCompletion, selectedCompletion, startCompletion, type Completion, type CompletionContext, type CompletionResult, type CompletionSource, completeFromList } from "@codemirror/autocomplete";
import { Compartment, type EditorState, type Extension, Prec, type Text, Transaction } from "@codemirror/state";
import { EditorView, keymap, ViewPlugin } from "@codemirror/view";
import { SERVER_EXTENSIONS } from "@orchid/shared/gen/languages";
import { syntaxTree } from "@codemirror/language";
import type { SyntaxNode } from "@lezer/common";
import type { Backend } from "../ipc/backend";
import { lazy } from "../lazy";
import { extensionOf } from "../paths";
import { ACCEPT_AGAIN_MS, enterTypedInFull, matching, plainInsert, typedInFull, WORD_BEFORE, wordStartAt } from "./completionMatch";
import { askAgainOnTyping, codeNames, withMatches } from "./completionKinds";
import { languageServer, loadLanguageServer } from "./lspLoader";
import { juliaFits, juliaPlace } from "./juliaPlace";
import { blanked, FROM_IMPORT, IMPORT_NEXT, MODULE_HERE, pythonFits, pythonPlace } from "./pythonPlace";
import { rFits, rPlace } from "./rPlace";
import { rustPlace } from "./rustPlace";
import { signatureLine } from "./signatureLine";
import { typesetKind } from "./typesetScan";

export interface SourceCompletionDeps {
  backend: Backend;
  /** Settings → Code completion. */
  enabled: () => boolean;
  /** Every file path in the vault: TeX and Typst complete paths from it. */
  files?: () => readonly string[];
}

/** Python's call arguments, as code blocks list them. */
const blockLists = lazy(() => import("./codeCompletion"));
const typesetLists = lazy(() => import("./typesetCompletion"));

/** Whether `path` has a language server: for others, asking would load the
 *  client module for nothing. */
const served = (path: string) => SERVER_EXTENSIONS.includes(extensionOf(path).slice(1).toLowerCase());

/** The languages whose lists take something of their own. */
const languageAt = (path: string) => extensionOf(path).slice(1).toLowerCase().replace(/^pyi$/, "py");
const OPENS_IN_PLACE = new Set(["rs", "py", "jl", "r"]);

const WORD = /^[\p{L}\p{N}_$]*$/u;
/** R's names have dots: `na.rm`. */
const R_WORD_BEFORE = /[\p{L}\p{N}_.]*$/u;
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
    autocompletion({ override: [source(deps.enabled, path)], icons: false, activateOnTypingDelay: 0, ...codeNames }),
    // A name taken (`derive`) or a new line (in a `match`) may open a list of its own.
    OPENS_IN_PLACE.has(languageAt(path())) ? openInPlace(deps.enabled, path) : [],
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

/** Whether the word at `pos` is where only a few Rust names fit. */
const inPlace = (state: EditorState, pos: number, word = "") =>
  rustPlace(state.sliceDoc(Math.max(0, pos - word.length - 5000), pos - word.length), state.sliceDoc(pos, pos + 200)) !== null;

/** Whether `pos` is in a string or a comment. */
function inText(state: EditorState, pos: number): boolean {
  for (let n: SyntaxNode | null = syntaxTree(state).resolveInner(pos, -1); n; n = n.parent) if (/string|comment/i.test(n.name)) return true;
  return false;
}

/** How far back a call's `(` is looked for. */
const CALL_REACH = 4000;

/** The brackets of a Python file's call that `pos`, with nothing typed, may be in. */
function callText(state: EditorState, pos: number): { code: string; from: number } | null {
  const from = state.doc.lineAt(Math.max(0, pos - CALL_REACH)).from;
  const text = state.sliceDoc(from, pos);
  return /[(,=]\s*$/.test(text) && !inText(state, pos) ? { code: blanked(text), from } : null;
}

/** What the call at `cx` takes there, from the server's signature; null outside one. */
async function callArguments(cx: CompletionContext): Promise<readonly Completion[] | null> {
  const text = callText(cx.state, cx.pos);
  const server = languageServer();
  if (!text || !cx.view || !server?.attached(cx.view)) return null;
  const { argumentOptions, callAt } = await blockLists.load();
  const call = callAt(text.code, text.code.length, 0, false);
  if (!call || cx.aborted) return null;
  const signature = await server.signatureAt(cx.view, text.from + call.open, call.callee ?? call.method);
  return signature ? argumentOptions(signature.params, call, text.code) : [];
}

/** The document an editor's list last opened itself for, unasked. */
const openedFor = new WeakMap<EditorView, Text>();

/** A Python file's word starting at `from`, where only a few names fit: what
 *  they are, or "server" where it alone knows (modules and what they hold). */
function pythonNames(state: EditorState, from: number): readonly Completion[] | "server" | null {
  const line = state.sliceDoc(state.doc.lineAt(from).from, from);
  if (MODULE_HERE.test(line) || FROM_IMPORT.test(line)) return "server";
  if (IMPORT_NEXT.test(line)) return [{ label: "import", type: "keyword", apply: "import " }];
  const place = pythonPlace(state.sliceDoc(0, from));
  return place && pythonFits(place, state.doc.toString()).map((fit): Completion => ({ ...fit }));
}

/** The document without the half-typed word at `from`: no name it uses. */
const withoutWord = (state: EditorState, from: number) => state.sliceDoc(0, from) + state.sliceDoc(from).replace(/^[\w!.]+/, "");

/** The same of a Julia file's word: what fits there. */
function juliaNames(state: EditorState, from: number): readonly Completion[] | null {
  const place = juliaPlace(state.sliceDoc(0, from));
  return place && juliaFits(place, withoutWord(state, from)).map((fit): Completion => ({ ...fit }));
}

/** The same of an R file's word, `typed` or yet to be. */
const rNames = (state: EditorState, from: number, typed: boolean): readonly Completion[] | null => {
  const place = rPlace(state.sliceDoc(0, from));
  return place && (rFits(place, withoutWord(state, from), typed)?.map((fit): Completion => ({ ...fit })) ?? null);
};

/** Those of each language read from the file's own code, by extension. */
const NAMES: Record<string, typeof rNames | typeof pythonNames | undefined> = { py: pythonNames, jl: juliaNames, r: rNames };

/** The names that fit a Python, Julia or R file's word starting at `from`; null
 *  where any may go, or in a string or a comment. */
function fewNames(language: string, state: EditorState, from: number, typed = false): ReturnType<typeof pythonNames> {
  const names = NAMES[language]?.(state, from, typed);
  return names && !inText(state, from) ? names : null;
}

/** Whether a list opens at `pos`, with nothing typed. */
function opensAt(language: string, state: EditorState, pos: number): boolean {
  if (language === "rs") return inPlace(state, pos);
  return !!fewNames(language, state, pos)?.length || (language === "py" && !!callText(state, pos));
}

const openInPlace = (enabled: () => boolean, path: () => string) =>
  EditorView.updateListener.of((u) => {
    const { main } = u.state.selection;
    if (!u.docChanged || !main.empty || !enabled()) return;
    const typed = u.transactions.some((tr) => tr.annotation(pickedCompletion) || tr.annotation(Transaction.userEvent) === "input");
    if (!typed || !opensAt(languageAt(path()), u.state, main.head)) return;
    openedFor.set(u.view, u.state.doc);
    queueMicrotask(() => startCompletion(u.view));
  });

function source(enabled: () => boolean, path: () => string): CompletionSource {
  return async (cx: CompletionContext) => {
    if (!enabled()) return null;
    const language = languageAt(path());
    const word = (language === "r" ? R_WORD_BEFORE : WORD_BEFORE).exec(cx.state.sliceDoc(cx.state.doc.lineAt(cx.pos).from, cx.pos))?.[0] ?? "";
    // R has no server whose names could join.
    const early = word.length < 2 || language === "r" ? fewNames(language, cx.state, cx.pos - word.length, !!word) : null;
    if (early && early !== "server") return earlyList(early, word, cx, language === "r");
    if (language === "py" && !word && !early) {
      const taken = await callArguments(cx);
      if (cx.aborted) return null;
      if (taken?.length) return earlyList(taken, word, cx);
      // Nothing to say here: only a list asked for shows every name.
      if ((taken && !cx.explicit) || (cx.view && openedFor.get(cx.view) === cx.state.doc)) return null;
    }
    // The list waits for a word's second letter, but where only a few names fit.
    if (!cx.explicit && word.length === 1 && !early && !(language === "rs" && inPlace(cx.state, cx.pos, word))) return null;
    const server = languageServer();
    const result = server && cx.view && server.attached(cx.view) ? await server.complete(cx, !!early) : await builtin(cx);
    if (!result || cx.aborted) return null;
    return refined(result, cx, language === "py", language === "lean");
  };
}

/** `options`, till the word's second letter: then the server's names join, unless it's these `alone`. */
function earlyList(options: readonly Completion[], word: string, cx: CompletionContext, alone = false): CompletionResult | null {
  const from = cx.pos - word.length;
  const pick = (typed: string) => matching(options, typed, 0, (name, q, lower) => wordStartAt(name, q, lower) > 0);
  const found = pick(word);
  if (!found.length) return null;
  const update = (current: CompletionResult, at: number, _to: number, ucx: CompletionContext): CompletionResult | null => {
    const typed = ucx.pos >= from ? ucx.state.sliceDoc(from, ucx.pos) : "";
    const narrowed = at === from && (alone ? R_WORD_BEFORE.exec(typed)![0] === typed : typed.length < 2 && WORD.test(typed)) ? pick(typed) : [];
    return narrowed.length ? withMatches({ ...current, options: narrowed }, typed) : null;
  };
  return withMatches({ from, options: found, filter: false, update }, word);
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
