// What a `.lean` file completes with no Lean on this machine: the names
// defined in it, the other names it uses, tactics, and keywords. With Lean,
// its language server lists instead (sourceCompletion.ts).
import type { Completion, CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import { syntaxTree } from "@codemirror/language";
import type { Text } from "@codemirror/state";

const NAME = "[\\p{L}_][\\p{L}\\p{N}_'!?₀-₉ₐ-ₜ]*";
const DOTTED = `${NAME}(?:\\.${NAME})*`;
const NAMES = new RegExp(DOTTED, "gu");
/** The name, or the start of one, before the caret (`Nat.` too). */
const BEFORE = new RegExp(`(?:${NAME}\\.)*(?:${NAME})?$`, "u");
const DEFINES = "def|theorem|lemma|abbrev|instance|structure|class|inductive|coinductive|opaque|axiom|namespace|section|macro|elab";
const DEFINED = new RegExp(`\\b(?:${DEFINES})\\s+(${DOTTED})`, "gu");
/** Where a name being given is typed: it has no list. */
const GIVING = new RegExp(`\\b(?:${DEFINES})\\s+$`);
/** Comments (one that nests may be cut short) and strings. */
const SKIPPED = /\/-[\s\S]*?(?:-\/|$(?![\s\S]))|--.*|"(?:[^"\\]|\\.)*"/g;

/** The names in `code`: those it defines, then the rest it uses. `at` is
 *  where the one being typed starts, which isn't offered for being there. */
export function leanNames(text: string, at = -1): { defined: string[]; used: string[] } {
  const code = text.replace(SKIPPED, (s) => " ".repeat(s.length));
  const defined = new Set<string>();
  for (const m of code.matchAll(DEFINED)) defined.add(m[1]!);
  const used = new Set<string>();
  for (const m of code.matchAll(NAMES)) if (m.index !== at && m[0].length > 1 && !defined.has(m[0])) used.add(m[0]);
  return { defined: [...defined], used: [...used] };
}

export function leanCompletion(keywords: ReadonlySet<string>, tactics: ReadonlySet<string>) {
  const fixed: Completion[] = [...tactics, ...keywords].map((label) => ({ label, type: "keyword" }));
  let last: { doc: Text; at: number; options: Completion[] } | undefined;
  return (cx: CompletionContext): CompletionResult | null => {
    const line = cx.state.doc.lineAt(cx.pos);
    const before = line.text.slice(0, cx.pos - line.from);
    const typed = BEFORE.exec(before)![0];
    const start = before.slice(0, before.length - typed.length);
    // `\al` is a symbol being typed (`α`), `x.` alone a field only Lean knows.
    if ((!typed && !cx.explicit) || /[\\\p{N}]$/u.test(start) || GIVING.test(start)) return null;
    if (/comment|string/i.test(syntaxTree(cx.state).resolveInner(cx.pos, -1).name)) return null;
    const from = cx.pos - typed.length;
    if (last?.doc !== cx.state.doc || last.at !== from) {
      const { defined, used } = leanNames(cx.state.doc.toString(), from);
      const names: Completion[] = [
        ...defined.map((label) => ({ label, type: "constant" })),
        ...used.filter((n) => !keywords.has(n) && !tactics.has(n)).map((label) => ({ label, type: /^\p{Lu}/u.test(label) ? "class" : "variable" })),
      ];
      last = { doc: cx.state.doc, at: from, options: [...names, ...fixed] };
    }
    // A name with dots is offered from its first part on.
    const options = typed.includes(".") ? last.options.filter((o) => o.label.startsWith(typed.slice(0, typed.lastIndexOf(".") + 1))) : last.options;
    return options.length ? { from, options } : null;
  };
}
