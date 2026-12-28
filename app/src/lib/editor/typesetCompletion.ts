// Completion in .tex and .typ files, drawn as code blocks draw theirs (kind
// icons, the letters typed picked out, contiguous matching). Neither has a
// language server, so the lists are built in:
//
// TeX: `\command` (text commands and the maths ones notes complete, math's
// first inside math), `\begin{` with the body laid out and its `\end`, `\end{`
// with the innermost open environment first, `\ref{`/`\cref{`… with the
// file's labels, `\cite{` with the keys of its .bib files, `\usepackage{`,
// `\documentclass{`, and file paths in `\includegraphics{`/`\input{`.
//
// Typst: `#function` and keywords, an element's settings inside its brackets
// (`#set text(fo` → `font:`), maths' symbols and functions between `$`,
// `@` with the file's `<labels>` and bibliography keys, and file paths in
// `#image("`, `#include "`, `#bibliography("`.
import { type Completion, type CompletionContext, type CompletionResult, type CompletionSource, snippet } from "@codemirror/autocomplete";
import type { Text } from "@codemirror/state";
import { labelMatcher } from "../wasm/textWasm";

const texScanCache = new WeakMap<Text, { labels: string[]; named: string[]; items: Completion[] }>();
const typstScanCache = new WeakMap<Text, { labels: Completion[]; named: string[] }>();

function texScan(doc: Text) {
  let cached = texScanCache.get(doc);
  if (!cached) {
    const text = doc.toString();
    const named: string[] = [];
    for (const b of text.matchAll(/\\(?:bibliography|addbibresource)\{([^{}]+)\}/g)) {
      for (const raw of b[1].split(",")) {
        const f = raw.trim();
        if (f) named.push(/\.bib$/i.test(f) ? f : `${f}.bib`);
      }
    }
    const items: Completion[] = [];
    for (const b of text.matchAll(/\\bibitem(?:\[[^\]]*\])?\{([^{}\s]+)\}/g)) {
      items.push({ label: b[1], type: "enum" });
    }
    cached = { labels: labelsOf(doc), named, items };
    texScanCache.set(doc, cached);
  }
  return cached;
}

function typstScan(doc: Text) {
  let cached = typstScanCache.get(doc);
  if (!cached) {
    const text = doc.toString();
    const seen = new Set<string>();
    const labels: Completion[] = [];
    for (const l of text.matchAll(/<([\w\-.:]+)>/g)) {
      if (!seen.has(l[1])) {
        seen.add(l[1]);
        labels.push({ label: l[1], type: "variable" });
      }
    }
    const named: string[] = [];
    for (const b of text.matchAll(/bibliography\(\s*(?:\(([^)]*)\)|"([^"]+)")/g)) {
      if (b[1]) {
        for (const q of b[1].matchAll(/"([^"]+)"/g)) named.push(q[1]);
      } else {
        named.push(b[2]);
      }
    }
    cached = { labels, named };
    typstScanCache.set(doc, cached);
  }
  return cached;
}
import type { Backend } from "../ipc/backend";
import { fileName, inFolder, parentOf, withoutExtension } from "../paths";
import { TEX_COMMANDS, TEX_ENVIRONMENTS } from "./texCommands";
import { commandList, commandOption, environmentOption, labelsOf, listed, pastCloser } from "./texCompletion";
import { inTexComment, inTexMath, inTypstComment, inTypstMath, lineBefore, openEnvironments, type TypesetKind } from "./typesetScan";

interface TypesetCompletionDeps {
  backend?: Backend;
  /** Every file path in the vault, for paths. */
  files?: () => readonly string[];
}

// ---------------------------------------------------------------- shared

const BIB_CACHE_MS = 5000;
const bibCaches = new WeakMap<Backend, Map<string, { at: number; keys: Promise<string[]> }>>();

/** Keep only the keys while typing a citation. Desktop scans the file before IPC. */
function cachedKeys(backend: Backend, path: string): Promise<string[]> {
  let cache = bibCaches.get(backend);
  if (!cache) bibCaches.set(backend, (cache = new Map()));
  const hit = cache.get(path);
  if (hit && Date.now() - hit.at < BIB_CACHE_MS) return hit.keys;
  const keys = (backend.bibliographyKeys?.(path) ?? backend.readNote(path).then(n => bibKeys(n.text))).catch(() => []);
  cache.set(path, { at: Date.now(), keys });
  return keys;
}

/** The vault's files beside `path` (in its folder or below), relative to it. */
function filesBeside(deps: TypesetCompletionDeps, path: string): string[] {
  const dir = parentOf(path);
  const prefix = dir ? `${dir}/` : "";
  const self = fileName(path);
  return (deps.files?.() ?? []).filter((f) => f.startsWith(prefix)).map((f) => f.slice(prefix.length)).filter((f) => f !== self);
}

/** Paths beside the file with an extension `ext` accepts, as options. */
function fileOptions(deps: TypesetCompletionDeps, path: string, ext: RegExp, dropExtension = false): Completion[] {
  return filesBeside(deps, path).filter((f) => ext.test(f)).map((f) => ({ label: dropExtension ? withoutExtension(f) : f, type: "text" }));
}

/** The keys a bibliography holds: BibTeX's `@type{key,`, Hayagriva's
 *  top-level `key:`. */
export function bibKeys(text: string): string[] {
  const keys = [...text.matchAll(/@[a-zA-Z]+\s*\{\s*([^,\s{}]+)\s*,/g)].map((m) => m[1]);
  if (keys.length) return keys;
  return [...text.matchAll(/^([A-Za-z0-9_\-:.]+):\s*$/gm)].map((m) => m[1]);
}

/** The keys of the bibliographies `names` (beside the file), or of every
 *  .bib beside it when it names none. */
async function bibOptions(deps: TypesetCompletionDeps, path: string, names: string[]): Promise<Completion[]> {
  const { backend } = deps;
  if (!backend) return [];
  const dir = parentOf(path);
  const files = names.length ? names : filesBeside(deps, path).filter((f) => /\.bib$/i.test(f) && !f.includes("/"));
  const keys = await Promise.all(files.map((file) => cachedKeys(backend, inFolder(dir, file))));
  return [...new Set(keys.flat())].map((label) => ({ label, type: "enum" }));
}

/** `lists`' options, each label once, in order. */
function joined(...lists: Completion[][]): Completion[] {
  const seen = new Set<string>();
  return lists.flat().filter((o) => !seen.has(o.label) && !!seen.add(o.label));
}

// ---------------------------------------------------------------- TeX

/** Text-mode commands, `name` or `name:args`, common first; the maths list
 *  (TEX_COMMANDS) follows them. */
const TEXT_COMMANDS =
  "section:1 subsection:1 subsubsection:1 paragraph:1 chapter:1 part:1 section*:1 subsection*:1 subsubsection*:1 " +
  "textbf:1 textit:1 emph:1 underline:1 texttt:1 textsc:1 textrm:1 textsf:1 textsuperscript:1 textsubscript:1 " +
  "label:1 ref eqref pageref cref Cref autoref nameref cite citep citet parencite textcite autocite footcite nocite " +
  "footnote:1 url:1 href:2 includegraphics input include usepackage documentclass begin end item " +
  "title:1 author:1 date:1 maketitle tableofcontents listoffigures listoftables appendix caption:1 centering " +
  "newpage clearpage noindent newline linebreak pagebreak hline toprule midrule bottomrule cline:1 multicolumn:3 multirow:3 " +
  "vspace:1 hspace:1 bigskip medskip smallskip vfill hfill " +
  "newcommand:2 renewcommand:2 DeclareMathOperator:2 newtheorem:2 newenvironment:3 " +
  "bibliography bibliographystyle:1 addbibresource printbibliography today LaTeX TeX " +
  "linewidth textwidth columnwidth small footnotesize large Large huge tiny normalsize";

/** Commands whose argument has a list of its own: picking one types `{}`
 *  and opens it. */
const ARGUMENT_LISTS = new Set(
  "begin end ref eqref pageref cref Cref autoref nameref vref cite citep citet parencite textcite autocite footcite nocite citeauthor citeyear usepackage RequirePackage documentclass includegraphics input include subfile bibliography addbibresource".split(" "),
);
const REFS = /^(?:eq|page|c|C|auto|name|v)?ref$/;
const CITES = /^(?:cite[pt]?|parencite|textcite|autocite|footcite|nocite|citeauthor|citeyear)$/;

const textCommandOptions = TEXT_COMMANDS.split(" ").map((e) => commandOption(e, ARGUMENT_LISTS));
const mathCommandOptions = TEX_COMMANDS.split(" ").map((e) => commandOption(e, ARGUMENT_LISTS));
const textFirst = joined(textCommandOptions, mathCommandOptions);
const mathFirst = joined(mathCommandOptions, textCommandOptions);
const matchTextFirst = labelMatcher(textFirst, 1);
const matchMathFirst = labelMatcher(mathFirst, 1);

const TEXT_ENVIRONMENTS =
  "document itemize enumerate description figure figure* table table* tabular tabularx center flushleft flushright " +
  "quote quotation verse verbatim abstract minipage theorem lemma proposition corollary definition example remark proof " +
  "frame columns column block thebibliography equation equation* align align* gather gather* multline multline*";
const environmentNames = (first: string, then: string) => [...new Set([...first.split(" "), ...then.split(" ")])];
const environments = new Map(environmentNames(TEXT_ENVIRONMENTS, TEX_ENVIRONMENTS).map((env) => [env, environmentOption(env)]));
const textEnvironments = [...environments.values()];
const mathEnvironments = environmentNames(TEX_ENVIRONMENTS, TEXT_ENVIRONMENTS).map((env) => environments.get(env)!);
const ALL_ENVIRONMENTS = [...environments.keys()];

const PACKAGES =
  "amsmath amssymb amsthm mathtools graphicx hyperref geometry xcolor tikz pgfplots booktabs siunitx enumitem fancyhdr " +
  "biblatex natbib cleveref listings minted caption subcaption float microtype babel inputenc fontenc lmodern multirow " +
  "array tabularx physics bm algorithm algpseudocode titlesec setspace parskip csquotes url xparse etoolbox fontspec";
const CLASSES = "article report book amsart beamer memoir letter standalone scrartcl scrreprt scrbook";
const packageOptions = PACKAGES.split(" ").map((label): Completion => ({ label, type: "namespace" }));
const classOptions = CLASSES.split(" ").map((label): Completion => ({ label, type: "namespace" }));

/** The files each command's argument names, and whether without extension. */
const TEX_FILES: Record<string, [RegExp, boolean]> = {
  includegraphics: [/\.(png|jpe?g|pdf|svg|gif|eps)$/i, false],
  input: [/\.tex$/i, true],
  include: [/\.tex$/i, true],
  subfile: [/\.tex$/i, true],
  bibliography: [/\.bib$/i, true],
  addbibresource: [/\.bib$/i, false],
};

/** Options picked as `name}`: past the argument's closing brace. */
const closing = (options: Completion[]) => options.map((o) => ({ ...o, apply: `${o.label}}` }));

/** `\cmd{…|` (with optional `[…]` before the brace): the list for its
 *  argument; undefined when it has none. */
async function texArgument(cx: CompletionContext, before: string, path: string, deps: TypesetCompletionDeps): Promise<CompletionResult | null | undefined> {
  const m = /\\([a-zA-Z]+\*?)(?:\[[^\]]*\])?\{([^{}]*)$/.exec(before);
  if (!m) return undefined;
  const [, name, inside] = m;
  // In a list (`\cite{a,b`), only the entry being typed.
  const entry = inside.slice(inside.lastIndexOf(",") + 1).replace(/^\s*/, "");
  const from = cx.pos - entry.length;
  const to = pastCloser(cx);
  if (name === "begin") return listed(cx, from, inTexMath(cx.state, cx.pos) ? mathEnvironments : textEnvironments, to);
  if (name === "end") {
    const open = openEnvironments(cx.state.sliceDoc(0, cx.pos));
    return listed(cx, from, closing([...new Set([...open, ...ALL_ENVIRONMENTS])].map((label) => ({ label, type: "class" }))), to);
  }
  if (REFS.test(name)) return listed(cx, from, closing(texScan(cx.state.doc).labels.map((label) => ({ label, type: "variable" }))), to);
  if (CITES.test(name)) {
    const { named, items } = texScan(cx.state.doc);
    const keys = await bibOptions(deps, path, named);
    return cx.aborted ? null : listed(cx, from, closing(joined(items, keys)), to);
  }
  if (name === "usepackage" || name === "RequirePackage") return listed(cx, from, closing(packageOptions), to);
  if (name === "documentclass") return listed(cx, from, closing(classOptions), to);
  const files = TEX_FILES[name];
  return files ? listed(cx, from, closing(fileOptions(deps, path, ...files)), to) : undefined;
}

async function texSource(cx: CompletionContext, path: string, deps: TypesetCompletionDeps): Promise<CompletionResult | null> {
  const before = lineBefore(cx.state, cx.pos);
  if (inTexComment(before)) return null;
  const argument = await texArgument(cx, before, path, deps);
  if (argument !== undefined) return argument;
  const command = cx.matchBefore(/\\[a-zA-Z]*\*?$/);
  if (!command) return null;
  const inMath = inTexMath(cx.state, command.from);
  return commandList(cx, inMath ? mathFirst : textFirst, inMath ? matchMathFirst : matchTextFirst);
}

// ---------------------------------------------------------------- Typst

/** `name:form`: `p` a call, caret in its `()`; `c` content, caret in its
 *  `[]`; `e` a call taking nothing; `k` a keyword, then a space. */
const TYPST_FUNCTIONS =
  "let:k set:k show:k import:k include:k if:k else:k for:k while:k return:k context:k " +
  "text:p heading:p page:p par:p figure:p image:p table:p grid:p align:p box:p block:p link:p cite:p bibliography:p " +
  "outline:p footnote:c strong:c emph:c underline:c overline:c strike:c highlight:c smallcaps:c sub:c super:c upper:p lower:p " +
  "rect:p circle:p ellipse:p square:p line:p polygon:p v:p h:p columns:p place:p stack:p pad:p rotate:p scale:p move:p repeat:c " +
  "enum:p list:p terms:p quote:c ref:p label:p numbering:p counter:p state:p lorem:p raw:p math.equation:p document:p " +
  "pagebreak:e colbreak:e linebreak:e parbreak:e datetime.today:e table.cell:p table.header:p table.hline:p grid.cell:p " +
  "rgb:p luma:p cmyk:p range:p str:p int:p float:p calc.round:p calc.abs:p calc.max:p calc.min:p calc.pow:p calc.sqrt:p";

function typstOption(entry: string): Completion {
  const [label, form] = entry.split(":");
  if (form === "k") return { label, type: "keyword", apply: `${label} ` };
  if (form === "e") return { label, type: "function", apply: `${label}()` };
  if (form === "c") return { label, type: "function", apply: snippet(`${label}[\${1}]\${0}`) };
  return { label, type: "function", apply: snippet(`${label}(\${1})\${0}`) };
}

const typstFunctions = TYPST_FUNCTIONS.split(" ").map(typstOption);
/** After `#set ` or `#show `: elements, without the keywords. */
const typstElements = typstFunctions.filter((o) => o.type === "function");
const matchTypstFunctions = labelMatcher(typstFunctions, 0);
const matchTypstElements = labelMatcher(typstElements, 0);

/** The settings each common element takes, as `name: `. */
const TYPST_PARAMS: Record<string, string> = {
  text: "font size weight style fill lang region tracking spacing baseline hyphenate ligatures number-type fallback",
  page: "paper width height margin numbering number-align columns flipped fill header footer background foreground binding",
  par: "justify leading spacing first-line-indent hanging-indent linebreaks",
  heading: "level depth numbering supplement outlined bookmarked offset",
  figure: "caption kind supplement numbering placement gap outlined",
  image: "width height alt fit format",
  table: "columns rows gutter column-gutter row-gutter align inset fill stroke",
  grid: "columns rows gutter column-gutter row-gutter align inset fill stroke",
  block: "width height breakable fill stroke radius inset outset spacing above below clip sticky",
  box: "width height baseline fill stroke radius inset outset clip",
  rect: "width height fill stroke radius inset outset",
  circle: "radius width height fill stroke inset outset",
  ellipse: "width height fill stroke inset outset",
  square: "size width height fill stroke radius inset outset",
  line: "start end length angle stroke",
  link: "dest body",
  enum: "tight numbering start full indent body-indent spacing number-align",
  list: "tight marker indent body-indent spacing",
  columns: "count gutter",
  outline: "title target depth indent",
  bibliography: "title full style",
  cite: "supplement form style",
  "math.equation": "block numbering number-align supplement",
  raw: "lang block align theme tab-size",
  pad: "left top right bottom x y rest",
  place: "alignment scope float clearance dx dy",
  stack: "dir spacing",
  quote: "block quotes attribution",
  footnote: "numbering",
  lorem: "words",
};
const typstParams = new Map(
  Object.entries(TYPST_PARAMS).map(([fn, names]) => [fn, names.split(" ").map((label): Completion => ({ label, type: "property", apply: `${label}: ` }))]),
);

const GREEK =
  "alpha beta gamma delta epsilon epsilon.alt zeta eta theta theta.alt iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon phi phi.alt chi psi omega " +
  "Gamma Delta Theta Lambda Xi Pi Sigma Upsilon Phi Psi Omega";
const MATH_SYMBOLS =
  "infinity oo partial nabla dots dots.h dots.c dots.v dots.down sum product integral integral.double integral.triple integral.cont " +
  "times div dot.op plus.minus minus.plus eq.not lt.eq gt.eq lt.double gt.double approx equiv prop tilde.op " +
  "arrow.r arrow.l arrow.l.r arrow.t arrow.b arrow.r.double arrow.l.double arrow.l.r.double arrow.r.long arrow.r.bar arrow.r.squiggly " +
  "in in.not subset subset.eq supset supset.eq union union.big sect sect.big without emptyset forall exists exists.not not and or " +
  "top bot ell hbar angle angle.l angle.r degree star prime compose plus.circle times.circle quad wide thin " +
  "RR NN ZZ QQ CC";
const MATH_FUNCTIONS =
  "frac binom sqrt root vec mat cases abs norm floor ceil round lr cal bb frak bold italic upright sans mono " +
  "hat tilde dot dot.double macron overline underline overbrace underbrace overbracket underbracket accent op limits scripts attach stretch cancel display inline";
const MATH_OPERATORS = "sin cos tan cot sec csc arcsin arccos arctan sinh cosh tanh log ln exp lim liminf limsup max min sup inf det dim ker gcd lcm mod arg deg Pr";

const typstMath: Completion[] = [
  ...GREEK.split(" ").map((label): Completion => ({ label, type: "constant" })),
  ...MATH_FUNCTIONS.split(" ").map((label): Completion => ({ label, type: "function", apply: snippet(`${label}(\${1})\${0}`) })),
  ...MATH_OPERATORS.split(" ").map((label): Completion => ({ label, type: "keyword" })),
  ...MATH_SYMBOLS.split(" ").map((label): Completion => ({ label, type: "constant" })),
];
const matchTypstMath = labelMatcher(typstMath, 0);

/** The call whose brackets hold the caret on this line, and what's typed of
 *  the argument being written: `#set text(fill: red, fo|` → text, "fo". */
function callAt(before: string): { name: string; typed: string } | null {
  let depth = 0;
  for (let i = before.length - 1; i >= 0; i--) {
    const ch = before[i];
    if (ch === ")" || ch === "]" || ch === "}") depth++;
    else if (ch === "(" || ch === "[" || ch === "{") {
      if (depth) {
        depth--;
        continue;
      }
      if (ch !== "(") return null;
      const name = /([A-Za-z][\w.-]*)$/.exec(before.slice(0, i))?.[1];
      const arg = /(?:^|,)\s*([a-z-]*)$/.exec(before.slice(i + 1));
      return name && arg ? { name, typed: arg[1] } : null;
    }
  }
  return null;
}

/** The files each Typst function reads, by extension. */
const TYPST_FILES: Record<string, RegExp> = {
  image: /\.(png|jpe?g|svg|gif|webp|pdf)$/i,
  include: /\.typ$/i,
  bibliography: /\.(bib|ya?ml)$/i,
  read: /\.[^./]+$/,
  json: /\.json$/i,
  csv: /\.csv$/i,
  yaml: /\.ya?ml$/i,
  toml: /\.toml$/i,
  xml: /\.xml$/i,
};

async function typstSource(cx: CompletionContext, path: string, deps: TypesetCompletionDeps): Promise<CompletionResult | null> {
  const before = lineBefore(cx.state, cx.pos);
  if (inTypstComment(before)) return null;

  // A path: `#image("…`, `#include "…`, `#bibliography("…`.
  const file = /\b(image|include|read|bibliography|json|csv|yaml|toml|xml)\(?\s*"([^"]*)$/.exec(before);
  if (file) {
    const options = fileOptions(deps, path, TYPST_FILES[file[1]]).map((o) => ({ ...o, apply: `${o.label}"` }));
    return listed(cx, cx.pos - file[2].length, options, pastCloser(cx, '"'));
  }

  // `@` a label or a bibliography's key (not an email's `@`).
  const ref = /(?:^|[^\w])@([\w\-.:]*)$/.exec(before);
  if (ref && !inTypstMath(cx.state, cx.pos)) {
    const { labels, named } = typstScan(cx.state.doc);
    const keys = await bibOptions(deps, path, named);
    return cx.aborted ? null : listed(cx, cx.pos - ref[1].length, [...labels, ...keys]);
  }

  // `#name`, or an element after `#set ` / `#show `.
  const hash = /#((?:set|show)\s+)?([A-Za-z][\w.-]*)?$/.exec(before);
  if (hash && (hash[2] || cx.explicit)) {
    const typed = hash[2] ?? "";
    return listed(cx, cx.pos - typed.length, hash[1] ? typstElements : typstFunctions, cx.pos, hash[1] ? matchTypstElements : matchTypstFunctions);
  }

  // An element's settings inside its brackets.
  const call = callAt(before);
  const params = call && typstParams.get(call.name);
  if (params) return call.typed || cx.explicit ? listed(cx, cx.pos - call.typed.length, params) : null;

  // Maths' names, from a word's second letter.
  const word = cx.matchBefore(/[A-Za-z][A-Za-z.]*$/);
  if (!word || (word.text.length < 2 && !cx.explicit) || cx.state.sliceDoc(word.from - 1, word.from) === "#") return null;
  return inTypstMath(cx.state, cx.pos) ? listed(cx, word.from, typstMath, cx.pos, matchTypstMath) : null;
}

// ---------------------------------------------------------------- source

/** The completion source for a .tex or .typ file. */
export function typesetCompletion(kind: TypesetKind, path: () => string, deps: TypesetCompletionDeps = {}): CompletionSource {
  const source = kind === "tex" ? texSource : typstSource;
  return (cx) => source(cx, path(), deps);
}
