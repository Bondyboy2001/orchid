// How code completion draws and inserts a name, as Lapce does: a Lucide icon
// for its kind (function, variable, keyword…) in that kind's colour, the
// letters typed picked out; a function with its brackets where they fit.
// Names only: no details or docs.
import type { Completion, CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import type { EditorState } from "@codemirror/state";
import { ICONS } from "../icons/icons";
import { wordStartAt } from "./completionMatch";
import { openParen, splitTop } from "./signatureLine";

/** Each kind's icon (by name, icons.ts) and colour. */
const KINDS: Record<string, [string, string]> = {
  function: [ICONS.parentheses, "var(--icon-purple)"],
  method: [ICONS.parentheses, "var(--icon-purple)"],
  variable: [ICONS.variable, "var(--icon-blue)"],
  property: [ICONS.wrench, "var(--icon-teal)"],
  class: [ICONS.box, "var(--icon-orange)"],
  namespace: [ICONS.braces, "var(--icon-yellow)"],
  keyword: [ICONS.type, "var(--icon-green)"],
  constant: [ICONS.hash, "var(--icon-blue)"],
  enum: [ICONS.list, "var(--icon-orange)"],
  text: [ICONS["align-left"], "var(--icon-grey)"],
};

/** CodeMirror's kind for each LSP CompletionItemKind. */
const LSP_KINDS: Record<number, string> = {
  1: "text", 2: "method", 3: "function", 4: "function", 5: "property", 6: "variable", 7: "class", 8: "class", 9: "namespace",
  10: "property", 13: "enum", 14: "keyword", 15: "text", 18: "variable", 20: "constant", 21: "constant", 22: "class", 25: "class",
};

export const kindOfLsp = (kind: number | undefined): string | undefined => (kind === undefined ? undefined : LSP_KINDS[kind]);

/** Whether an LSP item names something called (a function, method or constructor). */
export const isCall = (kind: number | undefined) => kind === 2 || kind === 3 || kind === 4;

/** Each kind's icon, made once and copied for each name. */
const icons = new Map<string, SVGSVGElement>();

/** The option's kind icon (none for a kind without one). */
function kindIcon(option: Completion): Node | null {
  const kind = option.type ? KINDS[option.type] : undefined;
  if (!kind) return null;
  let icon = icons.get(option.type!);
  if (!icon) {
    icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    icon.setAttribute("viewBox", "0 0 24 24");
    icon.setAttribute("aria-hidden", "true");
    icon.classList.add("cm-kindIcon");
    icon.style.color = kind[1];
    icon.innerHTML = kind[0];
    icons.set(option.type!, icon);
  }
  return icon.cloneNode(true);
}

/** Autocompletion's options for code's names: the kind icon before each,
 *  and the code's font (`addToOptions` and `optionClass`). */
export const codeNames = {
  addToOptions: [{ render: kindIcon, position: 20 }],
  optionClass: (option: Completion) => (option.type && option.type in KINDS ? "cm-codeName" : ""),
};

/** Where `typed` is in `label`: its start, else where one of its words
 *  does (`frame` in `data_frame`), as completion matches; any case. */
function matchIn(label: string, typed: string): readonly number[] {
  if (!typed) return [];
  const q = typed.toLowerCase();
  if (label.toLowerCase().startsWith(q)) return [0, q.length];
  const at = wordStartAt(label, q);
  return at > 0 ? [at, at + q.length] : [];
}

/** `result` with the letters `typed` picked out in each name. */
export function withMatches(result: CompletionResult, typed: string): CompletionResult {
  return { ...result, getMatch: (option) => matchIn(option.label, typed) };
}

/** A line importing names (`from x import`, `use a::`, `export {`), naming
 *  a Python class's bases (`class Sub(Base`), catching exceptions (`except ...`),
 *  or writing a `def`'s return annotation (`def f() -> ...`). */
const NO_BRACKETS_LINE =
  /^\s*(?:(?:from|import|use|using|export)\s|class\s+[\p{L}_][\p{L}\p{N}_]*(?:\[[^\]]*\])?\s*\([^)]*$|except\*?(?:\s|\()[^:]*$|(?:async\s+)?def\s+[\p{L}_][\p{L}\p{N}_]*(?:\[[^\]]*\])?\([^)]*\)\s*->[^:]*$)/u;

const DEF_OPEN = /^\s*(?:async\s+)?def\s+[\p{L}_][\p{L}\p{N}_]*(?:\[[^\]]*\])?\s*\(/u;
const TYPE_CHECK_CALLEE = /(?:^|[^\p{L}\p{N}_.])(?:isinstance|issubclass)\s*$/u;

function unclosedParen(text: string, open: number): boolean {
  let depth = 0;
  let quote = "";
  for (let i = open; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if ("([{".includes(ch)) {
      depth++;
    } else if (")]}".includes(ch) && --depth === 0) {
      return false;
    }
  }
  return depth > 0;
}

/** Whether `before` is inside a Python `def` parameter's type annotation (`def f(x: T`). */
function inDefAnnotation(before: string): boolean {
  const m = DEF_OPEN.exec(before);
  if (!m || !unclosedParen(before, m[0].length - 1)) return false;
  const param = splitTop(before.slice(m[0].length)).pop() ?? "";
  const colon = param.indexOf(":");
  return colon >= 0 && !param.slice(colon + 1).includes("=");
}

/** Whether `before` is in the 2nd+ argument of `isinstance(` or `issubclass(`. */
function inTypeCheck(before: string): boolean {
  let at = before.length;
  for (let depth = 0; depth < 3; depth++) {
    const open = openParen(before, at);
    if (open < 0) return false;
    const lead = before.slice(0, open);
    if (TYPE_CHECK_CALLEE.test(lead)) return splitTop(before.slice(open + 1)).length >= 2;
    if (!/[,\s(]$/.test(lead)) return false;
    at = open;
  }
  return false;
}

/** Whether a function or class taken at `to` gets brackets: not if a `(`
 *  follows already, nor in imports, class bases, `except`, annotations, or `isinstance`/`issubclass`. */
export const bracketsFit = (state: EditorState, to: number, language: string) => {
  if (language === "lean" || language === "lean4") return false;
  const line = state.doc.lineAt(to);
  if (/^\s*\(/.test(state.sliceDoc(to, line.to))) return false;
  if (language === "rust" || language === "rs") {
    // rust-analyzer reports lint names as functions. Only inspect Rust for attributes.
    const recent = state.sliceDoc(Math.max(0, to - 4096), to);
    const attribute = recent.lastIndexOf("#");
    if (attribute > recent.lastIndexOf("]") && /^#!?\s*\[.*?\(/s.test(recent.slice(attribute))) return false;
  }
  const before = state.sliceDoc(line.from, to);
  return !NO_BRACKETS_LINE.test(before) && (language !== "python" || (!inDefAnnotation(before) && !inTypeCheck(before)));
};

/** For a source still loading its module: a letter typed meanwhile asks again.
 *  An answer for the word as it was (none, say, at one letter) would leave
 *  CodeMirror waiting, with no list. */
export const askAgainOnTyping = (cx: CompletionContext) => cx.addEventListener("abort", () => {}, { onDocChange: true });
