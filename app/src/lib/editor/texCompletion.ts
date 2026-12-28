// TeX completion in math: `\cmd` with the commands Temml typesets (`\frac`
// puts the caret in its first `{}`, Tab goes to the next), `\begin{` with
// environments and their `\end`, and `\eqref{` / `\ref{` with the note's
// `\label`s. Matching is contiguous, as everywhere: `\vp` finds `\varphi`
// only as `\vp…`, never by scattered letters.
import {
  type Completion, type CompletionContext, type CompletionResult, type CompletionSource, snippet, startCompletion,
} from "@codemirror/autocomplete";
import { syntaxTree } from "@codemirror/language";
import type { EditorState, Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { labelMatcher } from "../wasm/textWasm";
import { withMatches } from "./completionKinds";
import { matching, typedInFull } from "./completionMatch";
import { TEX_COMMANDS, TEX_ENVIRONMENTS } from "./texCommands";

/** The math node holding `pos` (not its dollars), or null. */
function mathAt(state: EditorState, pos: number): SyntaxNode | null {
  for (let n: SyntaxNode | null = syntaxTree(state).resolveInner(pos, -1); n; n = n.parent) {
    if (n.name === "MathMark") return null;
    if (n.name === "InlineMath" || n.name === "BlockMath") return n;
  }
  return null;
}

/** Commands whose argument is completed too: choosing one opens its list. */
const COMPLETES_ARGUMENT = new Set(["begin", "eqref", "ref"]);

/** A `name` or `name:args` entry as an option: a command taking arguments
 *  puts the caret in its first `{}` (Tab to the next), one in `opensList`
 *  types `{}` and opens its argument's list. Kinds draw the list's icons:
 *  a symbol is a constant, a command taking arguments a function. */
export function commandOption(entry: string, opensList: ReadonlySet<string> = COMPLETES_ARGUMENT): Completion {
  const [name, args] = entry.split(":");
  const label = `\\${name}`;
  if (opensList.has(name)) {
    return {
      label,
      type: "function",
      apply: (view: EditorView, _: Completion, from: number, to: number) => {
        view.dispatch({ changes: { from, to, insert: `${label}{}` }, selection: { anchor: from + label.length + 1 }, userEvent: "input.complete" });
        startCompletion(view);
      },
    };
  }
  const n = Number(args ?? 0);
  if (!n) return { label, type: "constant" };
  const fields = Array.from({ length: n }, (_, i) => `{\${${i + 1}}}`).join("");
  return { label, type: "function", apply: snippet(`${label}${fields}\${0}`) };
}

const commands: Completion[] = TEX_COMMANDS.split(" ").map((entry) => commandOption(entry));

const matchCommands = labelMatcher(commands, 1);

/** Where an argument's completion ends: past the closer already after the
 *  cursor (`}` or `"`, closed as its opener was typed), so it isn't doubled. */
export const pastCloser = (cx: CompletionContext, closer = "}") => (cx.state.sliceDoc(cx.pos, cx.pos + 1) === closer ? cx.pos + 1 : cx.pos);

/** `all` matched to what's typed from `from`, drawn with the typed letters
 *  picked out; null when nothing matches or it's typed in full (Enter is
 *  then a new line). */
export function listed(
  cx: CompletionContext,
  from: number,
  all: readonly Completion[],
  to = cx.pos,
  matcher?: (query: string) => Completion[] | null,
): CompletionResult | null {
  const typed = cx.state.sliceDoc(from, cx.pos);
  const options = (matcher && typed ? matcher(typed) : null) ?? matching(all, typed, 0);
  if (!options.length || typedInFull(options, typed)) return null;
  return withMatches({ from, to, options, filter: false }, typed);
}

/** `\cmd` before the cursor matched to `all`. */
export function commandList(
  cx: CompletionContext,
  all: readonly Completion[],
  matcher?: (query: string) => Completion[] | null,
): CompletionResult | null {
  const m = cx.matchBefore(/\\[a-zA-Z]*\*?$/);
  // A lone `\` waits for a letter unless asked for (⌃Space): `\\`, `\{`, `\,`.
  if (!m || (m.text === "\\" && !cx.explicit)) return null;
  // `\\` then letters is a line break before a word, not a command.
  if (cx.state.sliceDoc(m.from - 1, m.from) === "\\") return null;
  const query = m.text.slice(1);
  const fast = matcher ?? (all === commands ? matchCommands : undefined);
  const options = (fast ? fast(query) : null) ?? matching(all, query, 1);
  if (!options.length || typedInFull(options, m.text)) return null;
  return withMatches({ from: m.from, options, filter: false }, m.text);
}

/** What a new environment holds: its arguments after `\begin{env}`, and its
 *  body's lines (`$0` where the caret goes). */
const ENVIRONMENT_BODIES: Record<string, [string, string[]]> = {
  itemize: ["", ["\\item ${0}"]],
  enumerate: ["", ["\\item ${0}"]],
  description: ["", ["\\item[${1}] ${0}"]],
  figure: ["[htbp]", ["\\centering", "\\includegraphics[width=\\linewidth]{${1}}", "\\caption{${2}}", "\\label{fig:${3}}"]],
  table: ["[htbp]", ["\\centering", "\\caption{${1}}", "\\label{tab:${2}}", "\\begin{tabular}{${3:l l}}", "\t${0}", "\\end{tabular}"]],
  tabular: ["{${1:l l}}", ["${0}"]],
  tabularx: ["{\\linewidth}{${1:X X}}", ["${0}"]],
  minipage: ["{${1:0.5\\linewidth}}", ["${0}"]],
  frame: ["{${1}}", ["${0}"]],
  column: ["{${1:0.5\\linewidth}}", ["${0}"]],
  thebibliography: ["{9}", ["\\bibitem{${1}} ${0}"]],
};

/** `env` as an option after `\begin{`: its arguments, its body (on lines of
 *  its own in a `block`; the snippet keeps the line's indent) and `\end`. */
export function environmentOption(env: string, block = true): Completion {
  const [args, body] = ENVIRONMENT_BODIES[env.replace(/\*$/, "")] ?? [/array$/.test(env) ? "{${1:c}}" : "", ["${0}"]];
  const inside = block ? `\n${body.map((l) => `\t${l}`).join("\n")}\n` : "${0}";
  return { label: env, type: "class", apply: snippet(`${env}}${args}${inside}\\end{${env}}`) };
}

const labelsCache = new WeakMap<Text, string[]>();

/** The `\label`s in `doc`, each once. */
export function labelsOf(doc: Text): string[] {
  let cached = labelsCache.get(doc);
  if (!cached) {
    cached = [...new Set([...doc.toString().matchAll(/\\label\{([^{}\s]+)\}/g)].map((l) => l[1]))];
    labelsCache.set(doc, cached);
  }
  return cached;
}

const blockEnvironments = TEX_ENVIRONMENTS.split(" ").map((env) => environmentOption(env));
const inlineEnvironments = TEX_ENVIRONMENTS.split(" ").map((env) => environmentOption(env, false));

function environmentCompletion(cx: CompletionContext, block: boolean): CompletionResult | null {
  const m = cx.matchBefore(/\\begin\{[a-zA-Z*]*$/);
  if (!m) return null;
  return listed(cx, m.from + "\\begin{".length, block ? blockEnvironments : inlineEnvironments, pastCloser(cx));
}

function labelCompletion(cx: CompletionContext): CompletionResult | null {
  const m = cx.matchBefore(/\\(?:eq)?ref\{[^{}\s]*$/);
  if (!m) return null;
  const options = labelsOf(cx.state.doc).map((label): Completion => ({ label, apply: `${label}}`, type: "variable" }));
  return listed(cx, m.text.indexOf("{") + 1 + m.from, options, pastCloser(cx));
}

export const texCompletion: CompletionSource = (cx) => {
  const math = mathAt(cx.state, cx.pos);
  if (!math) return null;
  return labelCompletion(cx) ?? environmentCompletion(cx, math.name === "BlockMath") ?? commandList(cx, commands);
};
