// A source file's outline: its functions, classes and other named parts,
// read a line at a time (many of the languages here have no syntax tree in
// the editor), nested as the file indents them.
import type { Heading } from "../ipc";
import { extensionOf } from "../paths";
import { tryCodeOutlineWasm } from "../wasm/textWasm";

/** What a line that defines something looks like: its name is group 1, and
 *  `call` has `()` put after it. */
interface Rule {
  is: RegExp;
  call?: boolean;
}

const fn = (is: RegExp): Rule => ({ is, call: true });
const named = (is: RegExp): Rule => ({ is });

const PYTHON = [fn(/^\s*(?:async\s+)?def\s+(\w+)/), named(/^\s*class\s+(\w+)\s*[([:]/)];
const NOT_CALLS = "(?!(?:if|for|while|switch|catch|return|else|do|with|function|new|throw|await|typeof|sizeof|defer|go|using|lock|foreach|when|guard|super|this|constructor\\s*;)\\b)";
const SCRIPT = [
  fn(/^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([\w$]+)/),
  named(/^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:class|interface|enum|namespace)\s+([\w$]+)/),
  named(/^\s*(?:export\s+)?(?:declare\s+)?type\s+([\w$]+)[^=]*=/),
  fn(/^\s*(?:export\s+)?(?:const|let|var)\s+([\w$]+)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:function\b|(?:\([^)]*\)|[\w$]+)\s*(?::\s*[^=]+)?=>|\($)/),
  fn(new RegExp(`^\\s+(?:(?:public|private|protected|static|readonly|override|async|get|set)\\s+)*\\*?\\s*${NOT_CALLS}(#?[\\w$]+)\\s*(?:<[^>]*>)?\\([^;]*\\)\\s*(?::[^=;]+)?\\{\\s*$`)),
];
const RUST = [
  fn(/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:default\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+(?:"[^"]*"\s+)?)?fn\s+(\w+)/),
  named(/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?(?:struct|enum|union|trait|mod)\s+(\w+)/),
  named(/^\s*(?:unsafe\s+)?(impl\b.*?)\s*(?:\bwhere\b.*)?\{?\s*\}?\s*$/),
  named(/^\s*macro_rules!\s*(\w+)/),
];
const C_LIKE = [
  named(/^\s*(?:(?:public|private|protected|internal|static|final|abstract|sealed|partial|data|open|inline|export|typedef|template\s*<[^>]*>)\s+)*(?:class|struct|enum(?:\s+class)?|union|interface|namespace|record|object|trait|protocol|extension)\s+(\w+)[^;()]*\{?\s*$/),
];
const C = [...C_LIKE, fn(new RegExp(`^(?!\\s*(?:#|//|return\\b|else\\b|typedef\\b))[\\w:<>,*&\\[\\]\\s~]*?[\\w>*&\\]]\\s+[*&]*${NOT_CALLS}([\\w:~]+)\\s*\\([^;]*$`))];
const JAVA = [
  ...C_LIKE,
  fn(new RegExp(`^\\s*(?:@\\w+\\s+)*(?:(?:public|private|protected|internal|static|final|abstract|virtual|override|async|synchronized|sealed|unsafe|extern)\\s+)+(?:<[^>]*>\\s*)?(?:[\\w<>\\[\\],.?]+\\s+)?${NOT_CALLS}(\\w+)\\s*\\([^;=]*$`)),
];
const FUN = [...C_LIKE, fn(/^\s*(?:(?:@\w+|\w+(?:\([^)]*\))?)\s+)*(?:fun|func|def)\s+(?:<[^>]*>\s*)?([\w.]+)/)];
const SHELL = [fn(/^\s*function\s+([\w:-]+)/), fn(/^\s*([\w:-]+)\s*\(\)\s*(?:\{.*)?$/)];

const RULES: Record<string, Rule[]> = {
  py: PYTHON,
  pyi: PYTHON,
  js: SCRIPT, mjs: SCRIPT, cjs: SCRIPT, jsx: SCRIPT, ts: SCRIPT, mts: SCRIPT, cts: SCRIPT, tsx: SCRIPT, svelte: SCRIPT, vue: SCRIPT,
  rs: RUST,
  jl: [
    fn(/^\s*(?:@\w+\s+)*function\s+([\w.!]+)/),
    fn(/^\s*(?:@\w+\s+)*macro\s+(\w+)/),
    named(/^\s*(?:@\w+\s+)*(?:mutable\s+struct|struct|abstract\s+type|primitive\s+type|module|baremodule)\s+(\w+)/),
    fn(/^(?:@\w+\s+)*([\w.!]+)\([^=]*\)\s*(?:::\s*\S+\s*)?(?:where\s+[^=]+)?=(?!=)/),
  ],
  r: [fn(/^\s*([\w.]+)\s*(?:<-|=)\s*(?:function\s*\(|\\\()/)],
  go: [fn(/^func\s+(?:\([^)]*\)\s*)?(\w+)/), named(/^type\s+(\w+)/)],
  c: C, h: C, cc: C, cpp: C, cxx: C, hpp: C, hh: C,
  java: JAVA, cs: JAVA,
  kt: FUN, kts: FUN, scala: FUN, swift: FUN,
  rb: [fn(/^\s*def\s+([\w.?!]+)/), named(/^\s*(?:class|module)\s+([\w:]+)/)],
  php: [fn(/^\s*(?:(?:public|private|protected|static|final|abstract)\s+)*function\s+&?(\w+)/), named(/^\s*(?:(?:final|abstract)\s+)*(?:class|interface|trait|enum)\s+(\w+)/)],
  lua: [fn(/^\s*(?:local\s+)?function\s+([\w.:]+)/), fn(/^\s*(?:local\s+)?([\w.]+)\s*=\s*function\b/)],
  sh: SHELL, bash: SHELL, zsh: SHELL,
  fish: [fn(/^\s*function\s+([\w-]+)/)],
  m: [fn(/^\s*function\s+(?:[^=(]*=\s*)?(\w+)/), named(/^\s*classdef\s+(\w+)/)],
  sql: [named(/^\s*create\s+(?:or\s+replace\s+)?(?:temp(?:orary)?\s+)?(?:unique\s+)?(?:table|view|materialized\s+view|function|procedure|index|trigger|macro)\s+(?:if\s+not\s+exists\s+)?["`[]?([\w.]+)/i)],
  lean: [named(/^\s*(?:@\[[^\]]*\]\s*)*(?:(?:private|protected|noncomputable|partial|unsafe)\s+)*(?:theorem|lemma|def|abbrev|structure|inductive|class|instance|axiom|namespace)\s+([\w.'«»]+)/)],
  zig: [fn(/^\s*(?:pub\s+)?(?:export\s+)?(?:inline\s+)?fn\s+(\w+)/), named(/^\s*(?:pub\s+)?const\s+(\w+)\s*=\s*(?:(?:packed|extern)\s+)?(?:struct|enum|union)\b/)],
};

const TRIPLE = ['"""', "'''"];
/** What opens a block comment or long string, where it isn't `/*`. */
const OPENS: Record<string, string[]> = {
  py: TRIPLE, pyi: TRIPLE,
  rb: [], r: [], jl: [], lua: [], sh: [], bash: [], zsh: [], fish: [], m: [], lean: [],
};

const languageOf = (path: string) => extensionOf(path).slice(1).toLowerCase();

export { hasCodeOutline } from "../paths";

/** The definitions in the source file at `path`, for the outline: not in
 *  block comments or Python's triple-quoted strings. */
export function codeOutline(path: string, text: string): Heading[] {
  const lang = languageOf(path);
  const rules = RULES[lang];
  if (!rules) return [];
  const wasm = tryCodeOutlineWasm(lang, text);
  if (wasm) return wasm;
  const opens = OPENS[lang] ?? ["/*"];
  const out: Heading[] = [];
  /** How far in each definition the line sits under is. */
  const open: number[] = [];
  let closing: string | null = null;
  text.split(/\r\n?|\n/).forEach((line, i) => {
    if (closing) {
      if (line.includes(closing)) closing = null;
      return;
    }
    const found = match(rules, line);
    if (found) {
      const indent = line.replace(/\t/g, "    ").search(/\S/);
      while (open.length && open[open.length - 1] >= indent) open.pop();
      open.push(indent);
      out.push({ level: Math.min(open.length, 6), text: found, line: i });
    }
    closing = leftOpen(line, opens);
  });
  return out;
}

function match(rules: Rule[], line: string): string | null {
  // Longer lines are data or minified, and slow to match.
  if (line.length > 500) return null;
  for (const { is, call } of rules) {
    const name = is.exec(line)?.[1];
    if (name) return call ? `${name}()` : name;
  }
  return null;
}

/** What ends the comment or string `line` leaves open, if it does. */
function leftOpen(line: string, opens: string[]): string | null {
  for (let at = 0; at < line.length; ) {
    let next = -1;
    let mark = "";
    for (const o of opens) {
      const found = line.indexOf(o, at);
      if (found >= 0 && (next < 0 || found < next)) [next, mark] = [found, o];
    }
    if (next < 0) return null;
    // After a line comment starts, or (`/*`) in a string such as a glob, it opens nothing.
    const before = line.slice(0, next);
    if (mark === "/*" ? before.includes("//") || /["'`]/.test(before) : before.includes("#")) return null;
    const close = mark === "/*" ? "*/" : mark;
    const end = line.indexOf(close, next + mark.length);
    if (end < 0) return close;
    at = end + close.length;
  }
  return null;
}
