// Commands a note defines (`\newcommand{\Spec}{\operatorname{Spec}}`), which hold in all of its formulas,
// as MathJax has it. Each formula is typeset on its own, so it's given the ones it uses.

import { endOfGroup } from "./braces";

/** Between the definitions a formula is given and its own TeX. */
const GIVEN = "\u{F2000}";
const NAME = String.raw`(?:\{\s*(\\(?:[a-zA-Z]+|[^a-zA-Z\s]))\s*\}|(\\(?:[a-zA-Z]+|[^a-zA-Z\s])))`;
const DEFINITION = new RegExp(
  String.raw`\\(?:((?:re)?newcommand|providecommand)\*?\s*${NAME}\s*(?:\[\s*(\d)\s*\]\s*)?|(DeclareMathOperator)(\*?)\s*${NAME}\s*|[gex]?def\s*(\\[a-zA-Z]+)\s*((?:#\d\s*)*))(?=\{)`,
  "g",
);

export const hasDefinitions = (tex: string) => /\\(?:(?:re)?newcommand|providecommand|DeclareMathOperator|[gex]?def)(?![a-zA-Z])/.test(tex);

/** Takes the definitions out of `tex`, adding them to `macros`. Its lines stay, for the errors that name them. */
export function takeDefinitions(tex: string, macros: Record<string, string>): string {
  // What a `\let` keeps can change with what is defined around it: Temml reads those in order.
  if (!hasDefinitions(tex) || /\\let(?![a-zA-Z])/.test(tex)) return tex;
  let rest = "";
  let last = 0;
  DEFINITION.lastIndex = 0;
  for (let found = DEFINITION.exec(tex); found; found = DEFINITION.exec(tex)) {
    const from = found.index + found[0].length;
    const to = endOfGroup(tex, from);
    if (to < 0) break;
    const [, , braced, bare, count, operator, star, operatorBraced, operatorBare, defined, places] = found;
    const name = braced ?? bare ?? operatorBraced ?? operatorBare ?? defined;
    let body = tex.slice(from + 1, to - 1);
    // Temml counts a command's arguments by those its body has.
    const args = Array.from({ length: Number(count ?? places?.match(/#/g)?.length ?? 0) }, (_, i) => `#${i + 1}`);
    if (args.some((arg) => !body.includes(arg))) body = `\\@firstoftwo{${body}}{${args.join("")}}`;
    if (found[1] !== "providecommand" || !Object.hasOwn(macros, name)) macros[name] = operator ? `\\operatorname${star}{${body}}` : body;
    rest += tex.slice(last, found.index) + tex.slice(found.index, to).replace(/[^\n]/g, "");
    last = DEFINITION.lastIndex = to;
  }
  return rest + tex.slice(last);
}

/** The commands `formulas` define, the last definition of each. */
export function definitionsOf(formulas: readonly { tex: string }[]): Record<string, string> {
  const macros: Record<string, string> = {};
  for (const { tex } of formulas) takeDefinitions(tex, macros);
  return macros;
}

/** `tex` with those of `macros` it uses, for `renderMath`. */
export function withDefinitions(tex: string, macros: Record<string, string>): string {
  const used = new Map<string, string>();
  const look = (part: string) => {
    for (const [name] of part.matchAll(/\\(?:[a-zA-Z]+|[^])/g)) {
      if (used.has(name) || !Object.hasOwn(macros, name)) continue;
      used.set(name, macros[name]);
      look(macros[name]);
    }
  };
  look(tex);
  return used.size ? JSON.stringify([...used]) + GIVEN + tex : tex;
}

/** What `withDefinitions` put together. */
export function splitGiven(tex: string): { macros: Record<string, string>; tex: string } {
  const at = tex.indexOf(GIVEN);
  if (at < 0) return { macros: {}, tex };
  return { macros: Object.fromEntries(JSON.parse(tex.slice(0, at)) as [string, string][]), tex: tex.slice(at + GIVEN.length) };
}
