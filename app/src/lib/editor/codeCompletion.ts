// Completion in code blocks, as typed: only what fits where the caret is.
// Where only a few names fit (rustPlace.ts: a `derive`, a `match`'s arms, a
// literal's fields…; pythonPlace.ts: `except`, `@`, an annotation…;
// juliaPlace.ts: `::`, `@`, a call's keywords…), those open at once, before a letter is typed.
// The names the block writes (bare ones only those written bare, nearest the
// caret first; right after a `.`, those written after that same object, most
// written first; and only the object's own once the kernel or server knows
// them), then those last taken from a list (in Rust, once rust-analyzer has
// answered, only what it says is in scope, first what earlier blocks use most), the cell's kernel's (attributes and
// methods, builtins, what packages hold, but never a variable only another
// cell made) and the language's keywords; the kernel's join once it answers, if it isn't busy. One kernel request per
// word, never waited on for long: a name is asked about as typed (the kernel
// gives those starting so), an attribute with nothing typed (all of them).
// The list is made once per word and filtered as more is typed. Matching is
// contiguous, as everywhere: `grb` never finds `groupby`; inside a name only
// where one of its words starts (`frame` finds `data_frame`). A function
// comes with its brackets, the caret inside them if it takes arguments. Tab
// takes the highlighted name; with no list it opens one after a word, else
// indents. Inside a Python subscript's quotes (`d["`) it lists the keys, if
// the block itself assigns what's subscripted. In a Python call's brackets
// the function's parameters join the list (`how=`, first), and after `how=`
// or in its quotes the values it allows open by themselves (a `Literal`'s,
// a bool's, a docstring's `{...}`), its default first; only for a function
// named by dots (`df.merge`), never one a call returns. In Python, `import`
// and `from` offer modules alone, a parameter or loop variable being named
// offers nothing, and keywords like `while` only start a statement. A language with a
// language server (Python, Rust, Julia, TypeScript) adds its names after the
// kernel's: the server reads the note's blocks of that language down to this
// one as one file, so it knows what earlier blocks import and define without
// running them (their variables still aren't listed).
import {
  acceptCompletion, closeCompletion, completionStatus, type Completion, type CompletionContext, type CompletionResult, type CompletionSource,
  insertBracket, pickedCompletion, selectedCompletion, startCompletion,
} from "@codemirror/autocomplete";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { type EditorState, Facet, StateField, type Text, Transaction } from "@codemirror/state";
import { type EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { rankedNames, scanText } from "../wasm/textWasm";
import { BoundedMap } from "../boundedMap";
import type { KernelArgument } from "@orchid/shared/gen/KernelArgument";
import type { KernelCompletions } from "@orchid/shared/gen/KernelCompletions";
import type { Symbols } from "@orchid/shared/gen/Symbols";
import { canonicalLanguage, isPython } from "../notebook/notebook";
import { argumentsFromSignature, knownParameterValues } from "./argumentValues";
import { BUILTINS } from "./builtins";
import { blockFromFence, type CodeBlock, codeBlocks, fenceAt, languageOf, MAX_PARSED_BLOCK } from "./codeBlocks";
import { cellMagic, isRustFile, magicAt, packageFiles } from "../notebook/cellMagic";
import { ACCEPT_AGAIN_MS, matching, plainInsert, typedInFull, wordStartAt } from "./completionMatch";
import { bracketsFit, withMatches } from "./completionKinds";
import { codeKeywordAt, type Docs } from "./codeDocs";
import { type JuliaPlace, juliaFits, juliaModules, juliaPlace } from "./juliaPlace";
import { blanked as withoutStrings, FROM_IMPORT, IMPORT_NEXT, MODULE_HERE, moduleUses, type PythonPlace, pythonFits, pythonPlace } from "./pythonPlace";
import { rArgument, rFits, rPackages, type RPlace, rPlace } from "./rPlace";
import { derives, type RustPlace, rustPlace } from "./rustPlace";
import { openParen, type Signature, type SignatureSource, splitParams, splitTop, takesArguments, withoutReceiver } from "./signatureLine";

export interface CodeCompleter {
  runs?(language: string): boolean;
  /** Settings → Code completion. */
  enabled(): boolean;
  /** What the kernel running `language` (a fence name) for this note would
   *  put at UTF-16 unit `cursor` of `code`, and with `variables` which are
   *  the cells' variables; null with no kernel, or a busy one. */
  kernel(language: string, code: string, cursor: number, variables: boolean): Promise<KernelCompletions | null>;
  /** What the function `callee` (a dotted name) takes, from that kernel;
   *  null with no kernel, a busy one, or a name that isn't a function. */
  arguments?(language: string, callee: string): Promise<KernelArgument[] | null>;
  /** What the language server for `language` (a fence name) offers at
   *  UTF-16 unit `offset` of `text`, the note's blocks in it down to this
   *  one as one file; null with none, or one not running yet. */
  server?(language: string, text: string, offset: number): Promise<KernelNames | null>;
  /** What function `name`, whose `(` ends at `offset` of `text` (as for
   *  `server`), takes, from that language server; null if unknown. */
  signature?(language: string, text: string, offset: number, name: string): Promise<Signature | null>;
  /** The docs, as Markdown, of the name at `offset` of `text` (as for
   *  `server`), from that language server (`Docs`'s answers). `keyword`
   *  is the name, if it's one of the language's. */
  docs?(language: string, text: string, offset: number, keyword: string | null, signal?: AbortSignal): ReturnType<Docs>;
  /** What each cell in `codes` defines and uses (via `orchid-cells`), used
   *  to filter other blocks' variables when a kernel can't report them. */
  analyze?(language: string, codes: string[]): Promise<(Symbols | null)[]>;
  /** The lines of `text` the language server for `language` finds can never
   *  run (what follows a `raise`, a `sys.exit()`), each range's first and
   *  last; null with none, or one not running yet. */
  unreachable?(language: string, text: string): Promise<[number, number][] | null>;
}

const codeCompleter = Facet.define<CodeCompleter, CodeCompleter | null>({ combine: (v) => v[0] ?? null });

/** How long the list waits for a kernel before showing what's written; its
 *  names join the list when they come. */
const KERNEL_WAIT_MS = 12;
/** How long a kernel's answer stands for its word (a run changes its names). */
const KERNEL_KEEP_MS = 10_000;
/** No kernel, or a busy one: asked again after this. */
const NO_KERNEL_KEEP_MS = 1_000;

type Dialect = "python" | "r" | "rust" | "other";

const dialectOf = (language: string): Dialect =>
  isPython(language) ? "python" : language === "r" ? "r" : language === "rust" || language === "rs" ? "rust" : "other";

const PYTHON_KEYWORDS =
  "False None True and as assert async await break case class continue def del elif else except finally for from global "
  + "if import in is lambda match nonlocal not or pass raise return try while with yield self";
/** Python's built-in functions (the rest of BUILTINS are classes), and
 *  those of them called with nothing. */
const PYTHON_FUNCTIONS =
  "abs aiter all anext any ascii bin breakpoint callable chr compile delattr dir divmod eval exec format getattr globals "
  + "hasattr hash help hex id input isinstance issubclass iter len locals max min next oct open ord pow print repr round "
  + "setattr sorted sum vars __import__";
const PYTHON_NO_ARGUMENTS = new Set(["breakpoint", "globals", "locals"]);
const R_KEYWORDS = "if else repeat while function for in next break TRUE FALSE NULL Inf NaN NA NA_integer_ NA_real_ NA_character_";
const R_FUNCTIONS =
  "return library require invisible print cat paste paste0 c list data.frame matrix vector length seq seq_len seq_along "
  + "rep sum mean median sd var min max range apply sapply lapply vapply mapply Map Reduce Filter names colnames rownames "
  + "nrow ncol head tail summary str is.na which unique sort order rev round abs sqrt exp log nchar substr gsub sub grepl "
  + "sprintf format toupper tolower stop warning message tryCatch setdiff union intersect table factor levels as.numeric "
  + "as.integer as.character as.factor as.logical ifelse switch do.call identical exists readRDS saveRDS read.csv write.csv";
const RUST_KEYWORDS =
  "as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub "
  + "ref return self Self static struct super trait true type unsafe use where while Vec String Option Some None Result Ok "
  + "Err Box HashMap HashSet BTreeMap Iterator Clone Copy Debug Default";
const RUST_MACROS =
  "println! print! eprintln! format! vec! panic! assert! assert_eq! assert_ne! dbg! todo! unimplemented! unreachable! write! "
  + "writeln! matches!";

const collator = new Intl.Collator(undefined, { sensitivity: "base" }).compare;
const ASCII_RANK = (() => {
  const rank = new Uint8Array(128);
  const chars = Array.from({ length: 95 }, (_, i) => String.fromCharCode(i + 32)).sort(collator);
  let r = 1;
  for (let i = 0; i < chars.length; i++) {
    if (i > 0 && collator(chars[i - 1]!, chars[i]!) !== 0) r++;
    rank[chars[i]!.charCodeAt(0)] = r;
  }
  return rank;
})();
const byName = (a: string, b: string): number => {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const ca = a.charCodeAt(i);
    const cb = b.charCodeAt(i);
    if (ca >= 128 || cb >= 128) return collator(a, b);
    const d = ASCII_RANK[ca]! - ASCII_RANK[cb]!;
    if (d !== 0) return d;
  }
  return a.length - b.length;
};
const sortedWords = (...lists: string[]) => lists.flatMap((l) => l.split(" ")).sort(byName);

/** Each language's keywords proper, and its functions among its own words. */
const PYTHON_KEYWORD_LIST = PYTHON_KEYWORDS.split(" ");
const R_KEYWORD_LIST = R_KEYWORDS.split(" ");
const RUST_KEYWORD_LIST = RUST_KEYWORDS.split(" ");

/** Keywords rust-analyzer doesn't offer where they may still fit. */
const RUST_UNSAID = ["move", "pub"];

/** Each language's own words, in list order. */
const KEYWORDS: Record<Dialect, readonly string[]> = {
  python: [...PYTHON_KEYWORD_LIST, ...BUILTINS].sort(byName),
  r: sortedWords(R_KEYWORDS, R_FUNCTIONS),
  rust: sortedWords(RUST_KEYWORDS, RUST_MACROS),
  other: [],
};

/** Each language's keywords proper (not its built-in names). */
const KEYWORD_WORDS: Record<Dialect, ReadonlySet<string>> = {
  python: new Set(PYTHON_KEYWORD_LIST),
  r: new Set(R_KEYWORD_LIST),
  rust: new Set(RUST_KEYWORD_LIST),
  other: new Set(),
};

/** Calls: by name, whether a function takes arguments. */
type Calls = ReadonlyMap<string, boolean>;

const callsOf = (names: string, noArguments: ReadonlySet<string> = new Set()): Calls =>
  new Map(names.split(" ").map((n) => [n, !noArguments.has(n)]));

/** The functions among each language's own words. */
const KEYWORD_CALLS: Record<Dialect, Calls> = {
  python: callsOf(PYTHON_FUNCTIONS, PYTHON_NO_ARGUMENTS),
  r: callsOf(R_FUNCTIONS),
  rust: callsOf(RUST_MACROS),
  other: new Map(),
};

/** A name's letters; R's names have dots too. */
const NAME_CHAR: Record<Dialect, RegExp> = { python: /[\p{L}\p{N}_]/u, r: /[\p{L}\p{N}_.]/u, rust: /[\p{L}\p{N}_]/u, other: /[\p{L}\p{N}_]/u };
const NAME = { r: String.raw`[\p{L}.][\p{L}\p{N}_.]*`, other: String.raw`[\p{L}_][\p{L}\p{N}_]*` };
/** The bare names written in code (not what follows a `.`, but for a range's
 *  `..`, nor a number's letters); after `.`, `$`, `@` or `::`, the attributes. */
const bare = (name: string, boundary: string) => new RegExp(String.raw`(?<![${boundary}])(?<!(?<!\.)\.)${name}`, "gu");
const WORD_CHARS = String.raw`\p{L}\p{N}_`;
const NAMES: Record<Dialect, RegExp> = {
  python: bare(NAME.other, WORD_CHARS),
  r: new RegExp(String.raw`(?<![${WORD_CHARS}.$@])(?<!::)${NAME.r}`, "gu"),
  rust: new RegExp(String.raw`(?<![${WORD_CHARS}])(?<!(?<!\.)\.)(?<!::)${NAME.other}`, "gu"),
  other: bare(NAME.other, WORD_CHARS),
};
const ATTRIBUTES: Record<Dialect, RegExp> = {
  python: new RegExp(String.raw`\.(${NAME.other})`, "gu"),
  r: new RegExp(String.raw`(?:\$|@|::)(${NAME.r})`, "gu"),
  rust: new RegExp(String.raw`(?:\.|::)(${NAME.other})`, "gu"),
  other: new RegExp(String.raw`\.(${NAME.other})`, "gu"),
};
/** Calls written in code, `f(` or (`access`) `x.f(`, the name and, when
 *  nothing is in the brackets, the `)`. */
const calling = (lead: string) => (name: string) => new RegExp(String.raw`${lead}(${name})\s*\(\s*(\))?`, "gu");
const plainCall = calling(String.raw`(?<![\p{L}\p{N}_.$@:])`);
const CALLED: Record<"plain" | "access", Record<Dialect, RegExp>> = {
  plain: { python: plainCall(NAME.other), r: plainCall(NAME.r), rust: plainCall(NAME.other), other: plainCall(NAME.other) },
  access: {
    python: calling(String.raw`\.`)(NAME.other),
    r: calling(String.raw`(?:\$|@|::)`)(NAME.r),
    rust: calling(String.raw`(?:\.|::)`)(NAME.other),
    other: calling(String.raw`\.`)(NAME.other),
  },
};
/** What comes before an attribute, method or column: `x.`, `df$`, `pkg::`. */
const ACCESS: Record<Dialect, RegExp> = { python: /\.$/, r: /(\$|@|:::?)$/, rust: /(\.|::)$/, other: /\.$/ };
/** After these a new name is being written: nothing to complete. */
const NAMING = /\b(def|class|fn|struct|enum|trait|let|mut|mod|as)\s+$/;
/** The same for Python's loop variables and a `lambda`'s parameters. */
const PYTHON_NAMING = /\b(?:for\s+(?:\(?\s*\*?[\p{L}_][\p{L}\p{N}_]*\s*,\s*)*\(?|lambda\s+(?:\*{0,2}[\p{L}_][\p{L}\p{N}_]*\s*,\s*)*\*{0,2})$/u;
/** Where a statement can start. */
const STATEMENT_START = /(?:^|[:;]|\basync)\s*$/;
/** Python's keywords that only start a statement. */
const STATEMENTS = new Set("assert break class continue def del elif except finally global import nonlocal pass raise return try while with".split(" "));

const STRING_OR_COMMENT = /string|comment/i;
/** Code inside a string: an f-string's `{…}`, a template's `${…}`. */
const INTERPOLATION = /Replacement|Interpolation/;
const FORMAT_SPEC = /FormatSpec|FormatConversion/;
/** A Python subscript up to the caret, inside its quotes: `d["al`,
 *  `a.b["c"]["`. Gives what's subscripted's first name, the quote, the key so far. */
const SUBSCRIPT_KEY = /(?<![\p{L}\p{N}_.])([\p{L}_][\p{L}\p{N}_]*)(?:\.[\p{L}_][\p{L}\p{N}_]*|\[[^[\]]*\])*\[\s*(["'])((?:(?!\2)[^\\])*)$/u;

/** Whether Python `code` (strings blanked) gives `name` a value: `name =`,
 *  `a, name =`, `name: dict =`, `for name`, `as name`; `name[0] =` doesn't. */
function assigns(code: string, name: string): boolean {
  const word = String.raw`[\p{L}\p{N}_]+`;
  return new RegExp(
    String.raw`^\s*(?:${word}\s*(?:,|=(?!=))\s*)*${name}\s*(?:[,:][^=\n]*)?=(?!=)|\b(?:for\s+(?:${word}\s*,\s*)*|as\s+)${name}(?![\p{L}\p{N}_])`,
    "mu",
  ).test(code);
}

/** Where in a Python call's brackets a word is. */
interface Call {
  /** The function, a dotted name, or null for a chained call (`f().m()`). */
  callee: string | null;
  /** The function or method's own name (`read_text`). */
  method: string;
  /** Where the call's `(` is, in the block's code. */
  open: number;
  /** The keyword given a value here (`how=|`); null where a name may go. */
  keyword: string | null;
  /** Which positional argument this is; null after a keyword or a `*`. */
  index: number | null;
  /** The keywords already given. */
  given: Set<string>;
}

const PYTHON_NAME = String.raw`[\p{L}_][\p{L}\p{N}_]*`;
const CALLEE = new RegExp(String.raw`(?<![\p{L}\p{N}_.)\]}"'])(${PYTHON_NAME}(?:\.${PYTHON_NAME})*)$`, "u");
const CHAINED_CALLEE = new RegExp(String.raw`(?<=[)\]}"']\.)(?:${PYTHON_NAME}\.)*(${PYTHON_NAME})$`, "u");
const KEYWORD_GIVEN = new RegExp(String.raw`^\s*(${PYTHON_NAME})\s*=(?!=)`, "u");
const KEYWORD_HERE = new RegExp(String.raw`^\s*(${PYTHON_NAME})\s*=\s*$`, "u");
/** Brackets after these aren't a call. */
const NOT_CALLED = new Set(PYTHON_KEYWORD_LIST.filter((k) => k !== "self"));
/** How far back a call's `(` is looked for. */
const CALL_REACH = 4000;

/** Whether the `(` at `open` in `code` opens a call (not `def`/`class`/keyword),
 *  returning its dotted callee (or null if chained) and method name, or null.
 *  Only inspects up to 200 chars before `open`. */
function calleeBefore(code: string, open: number): { callee: string | null; method: string } | null {
  const lead = code.slice(Math.max(0, open - 200), open);
  const callee = CALLEE.exec(lead)?.[1];
  if (callee) {
    if (NOT_CALLED.has(callee) || /\b(def|class)\s+$/.test(lead.slice(0, -callee.length))) return null;
    return { callee, method: callee.split(".").pop()! };
  }
  const chained = CHAINED_CALLEE.exec(lead)?.[1];
  if (chained && !NOT_CALLED.has(chained)) return { callee: null, method: chained };
  return null;
}

/** The call whose brackets `at` (in `code`, strings blanked) is directly in,
 *  where an argument starts or a keyword's value does; null elsewhere. */
export function callAt(code: string, at: number, baseOffset = 0, useWasm = at >= 128 && !code.includes("(", at - 128)): Call | null {
  const spans = useWasm && at === code.length && scanText(code, "call_wasm");
  if (spans) {
    if (!spans.length) return null;
    const [open, callee, method, index, from, to] = spans;
    const given = new Set<string>();
    for (let i = 6; i < spans.length; i += 2) given.add(code.slice(spans[i], spans[i + 1]));
    return {
      callee: callee === 0xffffffff ? null : code.slice(callee, open),
      method: code.slice(method, open), open: baseOffset + open!,
      index: index === 0xffffffff ? null : index!, keyword: code.slice(from, to) || null, given,
    };
  }
  const open = openParen(code, at, Math.max(0, at - CALL_REACH));
  if (open < 0) return null;
  const target = calleeBefore(code, open);
  if (!target) return null;
  // The arguments so far, split at their own commas.
  const parts = splitTop(code.slice(open + 1, at));
  const part = parts.pop()!;
  const keyword = KEYWORD_HERE.exec(part)?.[1] ?? null;
  if (!keyword && part.trim()) return null;
  const given = new Set<string>();
  let index: number | null = 0;
  for (const p of parts) {
    const k = KEYWORD_GIVEN.exec(p)?.[1];
    if (k) given.add(k);
    if (k || p.trim().startsWith("*")) index = null;
    else if (index !== null) index++;
  }
  return { callee: target.callee, method: target.method, open: baseOffset + open, keyword, index: keyword ? null : index, given };
}

interface Word {
  /** The fence's language, as the kernel is asked for it. */
  language: string;
  dialect: Dialect;
  /** The block's code and where it starts in the note, and its fence. */
  code: string;
  codeFrom: number;
  fenceFrom: number;
  /** The word before the caret, and where it starts in `code`. */
  token: string;
  start: number;
  /** After `.`, `$` or `::`, or in a subscript's quotes. */
  access: boolean;
  /** In a subscript's quotes: `token` is the key so far. */
  key: boolean;
  /** In a Python call's brackets, where an argument or a value goes. */
  call: Call | null;
  /** In an argument's quotes: `token` is the string so far. */
  quote: boolean;
  /** Python's: where only a module, only `import`, or no statement's
   *  keyword fits; "any" elsewhere. */
  place: "module" | "import" | "inside" | "any";
  /** Rust's: where only a few names fit, listed before a letter is typed. */
  rust: RustPlace | null;
  /** The same for Python's. */
  python: PythonPlace | null;
  /** The same for Julia's. */
  julia: JuliaPlace | null;
  /** The same for R's. */
  r: RPlace | null;
}

/** The part around `pos` understood by a kernel or language server, in document coordinates. */
function codeBody(state: EditorState, text: { from: number; to: number }, language: string, pos: number) {
  if (!language || text.to - text.from > MAX_PARSED_BLOCK) return null;
  const header = magicAt((a, b) => state.sliceDoc(a, b), text.from, text.to, isPython(language));
  if (header?.foreign) return null;
  if (header?.packageName !== undefined) {
    const at = pos - text.from;
    const file = packageFiles(state.sliceDoc(text.from, text.to), header.body).find((f) => at >= f.start && at <= f.end);
    return file && isRustFile(file) ? { from: text.from + file.start, to: text.from + file.end } : null;
  }
  return header ? { from: text.from + header.body, to: text.to } : text;
}

function skipBlock(block: CodeBlock): boolean {
  if (block.to - block.from > MAX_PARSED_BLOCK) return true;
  return !!cellMagic(block.code, isPython(block.language));
}

/** The word being typed at `pos`, in a code block's code; null elsewhere. */
function wordAt(state: EditorState, pos: number): Word | null {
  const fence = fenceAt(state, pos);
  const node = fence?.getChild("CodeText");
  if (!fence || !node || pos < node.from || pos > node.to) return null;
  const language = languageOf(fence, (a, b) => state.sliceDoc(a, b));
  const text = codeBody(state, node, language, pos);
  if (!text || pos < text.from || text.from === text.to) return null;
  const dialect = dialectOf(language);
  const line = state.doc.lineAt(pos);
  const before = state.sliceDoc(Math.max(line.from, text.from), pos);
  const code = state.sliceDoc(text.from, text.to);
  const word = (token: string, at: Partial<Word>): Word => ({
    language, dialect, code, codeFrom: text.from, fenceFrom: fence.from, token, start: pos - token.length - text.from,
    access: false, key: false, call: null, quote: false, place: "any", rust: null, python: null, julia: null, r: null, ...at,
  });
  const callHere = (at: number) => {
    if (dialect !== "python") return null;
    const winFrom = Math.max(text.from, at - CALL_REACH);
    if (!state.sliceDoc(winFrom, at).includes("(")) return null;
    return callAt(codeOnly(state, winFrom, at), at - winFrom, winFrom - text.from);
  };
  // The block's own parser says what's a string or a comment (Python's
  // `String`, a legacy mode's `string`), across lines too. An f-string's
  // `{…}` is code again, but not its `:>10` or `!r`.
  for (let n = syntaxTree(state).resolveInner(pos, -1); n.name !== "FencedCode"; n = n.parent!) {
    if (FORMAT_SPEC.test(n.name)) return null;
    if (STRING_OR_COMMENT.test(n.name)) {
      // A dict's key: this very string opens right after the `[`.
      const m = dialect === "python" ? SUBSCRIPT_KEY.exec(before) : null;
      const key = m && n.from === pos - m[3].length - 1 && assigns(codeOnly(state, text.from, text.to), m[1]);
      if (key) return word(m[3], { access: true, key: true });
      // An argument's plain string, opened with its quote: `how="in`.
      const typed = state.sliceDoc(n.from + 1, pos);
      if (!/^["']$/.test(state.sliceDoc(n.from, n.from + 1)) || /["'\\\n]/.test(typed)) return null;
      if (dialect === "r") {
        const r = rPlace(state.sliceDoc(text.from, n.from));
        if (r?.kind === "package") return word(typed, { quote: true, place: "module", r });
        return r?.kind === "value" ? word(typed, { quote: true, r }) : null;
      }
      if (n.name !== "String") return null;
      const call = callHere(n.from);
      return call && (call.keyword || call.index !== null) ? word(typed, { call, quote: true }) : null;
    }
    if (INTERPOLATION.test(n.name)) break;
  }
  // Back over the word's letters, a code point at a time: an astral one
  // (`𝑥`) is two UTF-16 units, and testing either alone misses it.
  let s = before.length;
  while (s > 0) {
    const pair = (before.charCodeAt(s - 1) & 0xfc00) === 0xdc00 && (before.charCodeAt(s - 2) & 0xfc00) === 0xd800;
    const from = pair ? s - 2 : s - 1;
    if (!NAME_CHAR[dialect].test(before.slice(from, s))) break;
    s = from;
  }
  const token = before.slice(s);
  if (/^\p{N}/u.test(token)) return null;
  const lead = before.slice(0, s);
  const trigger = ACCESS[dialect].exec(lead)?.[0];
  const object = trigger ? lead.slice(0, -trigger.length) : "";
  // `x.`, `f().`, `"s".`, but not `1.` (a number) or a lone `.`. `object`'s
  // last code point is tested, not `[…]$`: that misses astral names.
  const last = [...object].pop();
  // A module's names after `from pizza import ` are listed as an attribute's are.
  const fromImport = dialect === "python" && FROM_IMPORT.test(lead);
  const access = (!!trigger && last !== undefined && /[\p{L}\p{N}_)\]}"'`]/u.test(last) && !/(^|[^\p{L}\p{N}_.])\p{N}+$/u.test(object)) || fromImport;
  if (!access && NAMING.test(lead)) return null;
  let place: Word["place"] = "any";
  if (dialect === "python" && !access) {
    if (PYTHON_NAMING.test(lead) || namingParameter(state, text.from, pos - token.length)) return null;
    place = MODULE_HERE.test(lead) ? "module" : IMPORT_NEXT.test(lead) ? "import" : STATEMENT_START.test(lead) ? "any" : "inside";
  }
  if (access) return word(token, { access });
  const above = code.slice(0, pos - token.length - text.from);
  const rust = dialect === "rust" ? rustPlace(above, code.slice(pos - text.from, pos - text.from + 200)) : null;
  const python = dialect === "python" ? pythonPlace(above) : null;
  const julia = canonicalLanguage(language) === "julia" ? juliaPlace(above) : null;
  const r = dialect === "r" ? rPlace(above) : null;
  if (julia?.kind === "module" || r?.kind === "package") place = "module";
  return word(token, { call: callHere(pos - token.length), place, rust, python, julia, r });
}

/** Whether what fits at `w` is read from the note's code alone. */
const readable = (w: Word) => !!w.python || ((!!w.julia || !!w.r) && (w.place !== "module" || w.quote));

/** Whether only a few names fit at `w`: its list opens before a letter is typed. */
const fewFit = (w: Word) => !!w.rust || !!w.python || !!w.julia || !!w.r || w.place === "module" || w.place === "import";

/** Whether `at` is where a `def`'s brackets take a parameter's name (not
 *  its annotation or default). */
function namingParameter(state: EditorState, codeFrom: number, at: number): boolean {
  const from = Math.max(codeFrom, at - CALL_REACH);
  if (!state.sliceDoc(from, at).includes("def ")) return false;
  const code = codeOnly(state, from, at);
  const open = openParen(code, code.length, 0);
  return open >= 0 && DEF_BRACKET.test(code.slice(0, open)) && /^\s*\*{0,2}$/.test(splitTop(code.slice(open + 1)).pop()!);
}
/** What comes before a `def`'s `(`. */
const DEF_BRACKET = /\bdef\s+[\p{L}_][\p{L}\p{N}_]*\s*(?:\[[^\]]*\]\s*)?$/u;

type NameContext = Pick<Word, "dialect" | "access" | "token" | "start">;

/** The names `code` writes: bare ones, not a call's keywords (`how=`). When
 *  `w` follows a `.` or the like, attributes: with nothing typed yet only
 *  those written after the same object. */
function* namesIn(code: string, w: NameContext): Generator<[name: string, at: number]> {
  if (w.access) {
    const after = w.token ? ATTRIBUTES[w.dialect] : sameObject(code, w);
    if (after) for (const m of code.matchAll(after)) yield [m[1]!, m.index];
    return;
  }
  for (const m of code.matchAll(NAMES[w.dialect])) {
    if (w.dialect !== "python" || !keywordAt(code, m.index, m.index + m[0].length)) yield [m[0], m.index];
  }
}

/** A use this many lines from the caret counts half as much as one on its line. */
const NEAR_LINES = 3;

/** What each use counts towards its name's rank: after a `.` one each;
 *  a bare name's more the nearer its line is to the caret's. Asked for in
 *  the order the uses come in. */
function weigher(code: string, w: NameContext): (at: number) => number {
  if (w.access) return () => 1;
  let caret = 0;
  for (let i = code.indexOf("\n"); i >= 0 && i < w.start; i = code.indexOf("\n", i + 1)) caret++;
  let line = 0;
  let next = code.indexOf("\n");
  return (at) => {
    for (; next >= 0 && next < at; next = code.indexOf("\n", next + 1)) line++;
    return NEAR_LINES / (NEAR_LINES + Math.abs(line - caret));
  };
}

const EQUALS_AFTER = /\s*=(?!=)/y;

/** Whether the name from `from` to `to` is a call's keyword. */
function keywordAt(code: string, from: number, to: number): boolean {
  EQUALS_AFTER.lastIndex = to;
  if (!EQUALS_AFTER.test(code)) return false;
  let i = from - 1;
  while (i >= 0 && /\s/.test(code[i]!)) i--;
  if (code[i] !== "(" && code[i] !== ",") return false;
  const open = openParen(code, from, Math.max(0, from - CALL_REACH));
  return open >= 0 && calleeBefore(code, open) !== null;
}

/** The names written after what `w` follows (`shop.`, `a.car.`, `df$`);
 *  null if that isn't a name (`f().`, `d["a"].`, `from x import `). */
function sameObject(code: string, w: NameContext): RegExp | null {
  const lead = code.slice(code.lastIndexOf("\n", w.start - 1) + 1, w.start);
  const trigger = ACCESS[w.dialect].exec(lead)?.[0];
  if (!trigger) return null;
  const object = OBJECT[w.dialect].exec(lead.slice(0, -trigger.length))?.[0];
  if (!object) return null;
  const name = w.dialect === "r" ? NAME.r : NAME.other;
  const literal = (text: string) => text.replace(/[.$]/g, "\\$&");
  return new RegExp(String.raw`(?<![${WORD_CHARS}.$@])(?<!::)${literal(object)}${literal(trigger)}(${name})`, "gu");
}
/** A dotted object's name ending some code, nothing but names in it. */
const object = (name: string, joint: string) => new RegExp(String.raw`(?<![${WORD_CHARS}.$@:)\]}"'])(?:${name}(?:${joint}))*${name}$`, "u");
const OBJECT: Record<Dialect, RegExp> = {
  python: object(NAME.other, String.raw`\.`),
  r: object(NAME.r, String.raw`\$|@|::`),
  rust: object(NAME.other, String.raw`\.|::`),
  other: object(NAME.other, String.raw`\.`),
};

/** A code block's code from `from` to `to` with its strings and comments
 *  blanked, so their words (`"a football team"`) aren't taken for names;
 *  an f-string's `{…}` stays. */
function codeOnly(state: EditorState, from: number, to: number): string {
  // Asked for the same block several times a keystroke (the word, the list).
  const tree = syntaxTree(state);
  const last = blanked;
  if (last && last.doc === state.doc && last.tree === tree && last.from === from && last.to === to) return last.code;
  const code = parsedCode(state, from, to) ?? state.sliceDoc(from, to);
  blanked = { doc: state.doc, tree, from, to, code };
  return code;
}

/** The last block `codeOnly` blanked, and what for. */
let blanked: { doc: EditorState["doc"]; tree: ReturnType<typeof syntaxTree>; from: number; to: number; code: string } | null = null;

/** `codeOnly`'s code; null until the block's language has parsed it. */
function parsedCode(state: EditorState, from: number, to: number): string | null {
  const code = state.sliceDoc(from, to);
  // The block's own tree, mounted on its fence (none until its language loads).
  let top = syntaxTree(state).resolveInner(from, 1);
  while (top.parent && top.parent.name !== "FencedCode") top = top.parent;
  if (!top.parent || top.name === "CodeText") return null;
  const out: string[] = [];
  let at = 0;
  const emit = (until: number, blank: boolean) => {
    if (until <= at) return;
    if (!blank) {
      out.push(code.slice(at, until));
    } else {
      let pos = at;
      while (pos < until) {
        const nl = code.indexOf("\n", pos);
        if (nl < 0 || nl >= until) {
          out.push(" ".repeat(until - pos));
          break;
        }
        if (nl > pos) out.push(" ".repeat(nl - pos));
        out.push("\n");
        pos = nl + 1;
      }
    }
    at = until;
  };
  const c = top.cursor();
  const walk = (blank: boolean) => {
    const nodeFrom = Math.max(c.from, from) - from;
    const nodeTo = Math.min(c.to, to) - from;
    if (nodeTo <= at || nodeFrom >= code.length) return;
    // Parents come first: a string is blanked, then its `{…}` kept (and any nested string blanked).
    const nextBlank = INTERPOLATION.test(c.name) ? false : STRING_OR_COMMENT.test(c.name) ? true : blank;
    if (nextBlank !== blank) emit(nodeFrom, blank);
    if (c.firstChild()) {
      do {
        if (c.from < to && c.to > from) walk(nextBlank);
      } while (c.nextSibling());
      c.parent();
    }
    if (nextBlank !== blank) emit(nodeTo, nextBlank);
  };
  walk(false);
  emit(code.length, false);
  return out.join("");
}

/** What `code` defines names as: `def f`/`fn f` a function, `class C`/`struct S` a class. */
function definedIn(code: string): Map<string, string> {
  const kinds = new Map<string, string>();
  for (const m of code.matchAll(/\b(def|fn|function|class|struct|enum|trait)\s+([\p{L}_][\p{L}\p{N}_]*)/gu))
    kinds.set(m[2]!, m[1] === "def" || m[1] === "fn" || m[1] === "function" ? "function" : "class");
  return kinds;
}

/** A top-level Python `def`'s name, up to its `(`. */
const TOP_DEF = new RegExp(String.raw`^(?:async[ \t]+)?def[ \t]+(${PYTHON_NAME})[ \t]*\(`, "gmu");
/** A top-level Python `class`'s name and optional base list. */
const TOP_CLASS = new RegExp(String.raw`^class[ \t]+(${PYTHON_NAME})(?:[ \t]*\[[^\]]*\])?(?:[ \t]*\(([^)]*)\))?[ \t]*:`, "gmu");
/** A class's `__init__` method inside its body. */
const CLASS_INIT = /^[ \t]+def[ \t]+__init__[ \t]*\(/m;
const LEADING_NAME = new RegExp(String.raw`^(${PYTHON_NAME})`, "u");

interface PythonDef {
  kind: "function" | "class";
  /** Parameters as written (receiver stripped for `__init__`), or null if unknown. */
  params: string[] | null;
  /** Whether calling it takes arguments (caret inside `()` vs after `()`). */
  takesArgs: boolean;
}

/** The parameters inside the brackets opening at `open` in `code`, as
 *  written (comments dropped, each on one line); null if they don't close. */
function paramsAt(code: string, open: number): string[] | null {
  let depth = 1;
  let quote = "";
  let text = "";
  for (let i = open + 1; i < code.length; i++) {
    const ch = code[i]!;
    if (quote) {
      text += ch;
      if (ch === "\\") text += code[++i] ?? "";
      else if (ch === quote) quote = "";
    } else if (ch === "#") {
      while (i + 1 < code.length && code[i + 1] !== "\n") i++;
    } else {
      if (ch === '"' || ch === "'") quote = ch;
      else if ("([{".includes(ch)) depth++;
      else if (")]}".includes(ch) && --depth === 0) return splitParams(text.replace(/\s+/g, " "));
      text += ch;
    }
  }
  return null;
}

/** The body of a top-level Python `class` whose header ends at `headerEnd`. */
function classBody(code: string, headerEnd: number): string {
  const nl = code.indexOf("\n", headerEnd);
  if (nl < 0) return "";
  let end = code.length;
  for (let pos = nl + 1; pos < code.length; ) {
    const nextNl = code.indexOf("\n", pos);
    const lineEnd = nextNl < 0 ? code.length : nextNl;
    const ch = code[pos];
    if (ch && ch !== " " && ch !== "\t" && ch !== "#" && ch !== "\r") {
      end = pos;
      break;
    }
    pos = lineEnd + 1;
  }
  return code.slice(nl + 1, end);
}

interface BlockDef {
  name: string;
  def: PythonDef;
  /** First base class name when `__init__` wasn't defined on the class itself. */
  firstBase?: string;
}

/** Per-block parsed top-level `def`/`class` entries, cached by block code. */
const defsByCode = new BoundedMap<string, readonly BlockDef[]>(2000);

function parseBlockDefs(code: string): readonly BlockDef[] {
  const cached = defsByCode.get(code);
  if (cached) return cached;
  const entries = scanDefinitions(code, code.length >= 1024);
  defsByCode.set(code, entries);
  return entries;
}

export function scanDefinitions(code: string, useWasm: boolean): BlockDef[] {
  const rows = useWasm && !code.includes("\r") && scanText(code, "python_wasm");
  const entries: BlockDef[] = [];
  // Rust returns name and parameter ranges plus the declaration kind.
  // A sentinel delegates the entire block to the full parser.
  if (rows && rows[0] !== 0xffffffff) {
    const classes: BlockDef[] = [];
    for (let i = 0; i < rows.length; i += 5) {
      const name = code.slice(rows[i], rows[i + 1]);
      const isClass = !!rows[i + 4];
      const raw = rows[i + 2] ? splitParams(code.slice(rows[i + 2], rows[i + 3]).replace(/\s+/g, " ")) : [];
      const params = isClass ? withoutReceiver(raw) : raw;
      (isClass ? classes : entries).push({ name, def: { kind: isClass ? "class" : "function", params, takesArgs: takesArguments(params) } });
    }
    return entries.concat(classes);
  }
  for (const m of code.matchAll(TOP_DEF)) {
    const params = paramsAt(code, m.index + m[0].length - 1);
    if (params) entries.push({ name: m[1]!, def: { kind: "function", params, takesArgs: takesArguments(params) } });
  }
  for (const m of code.matchAll(TOP_CLASS)) {
    const name = m[1]!;
    const body = classBody(code, m.index + m[0].length);
    const init = CLASS_INIT.exec(body);
    if (init) {
      const raw = paramsAt(body, init.index + init[0].length - 1);
      if (raw) {
        const params = withoutReceiver(raw);
        entries.push({ name, def: { kind: "class", params, takesArgs: takesArguments(params) } });
        continue;
      }
    }
    const bases = m[2]?.trim();
    const firstBase = bases ? LEADING_NAME.exec(bases)?.[1] : undefined;
    if (bases) {
      entries.push({ name, def: { kind: "class", params: null, takesArgs: true }, firstBase });
    } else {
      const lineStart = code.lastIndexOf("\n", m.index - 1);
      const prevLine = lineStart >= 0 ? code.slice(code.lastIndexOf("\n", lineStart - 1) + 1, lineStart) : "";
      const isDataclass = /^\s*@[\w.]*dataclass\b/.test(prevLine);
      entries.push({ name, def: { kind: "class", params: isDataclass ? null : [], takesArgs: isDataclass } });
    }
  }
  return entries;
}

/** The last documents before this one, newest last, with the earliest offset
 *  each edit changed: caches over `[0, fenceFrom)` stay valid across edits
 *  inside the active cell. */
const trackPrefix = StateField.define<readonly { prev: Text; minChanged: number }[]>({
  create: () => [],
  update(links, tr) {
    if (!tr.docChanged) return links;
    let minChanged = tr.startState.doc.length;
    tr.changes.iterChangedRanges((fromA) => {
      if (fromA < minChanged) minChanged = fromA;
    });
    return [...links.slice(-62), { prev: tr.startState.doc, minChanged }];
  },
});

/** Whether `[0, fenceFrom]` in `state`'s document is byte-identical to `base`. */
function prefixUnchanged(base: Text, state: EditorState, fenceFrom: number): boolean {
  if (state.doc === base) return true;
  const links = state.field(trackPrefix, false) ?? [];
  for (let i = links.length - 1; i >= 0; i--) {
    if (links[i].minChanged <= fenceFrom) return false;
    if (links[i].prev === base) return true;
  }
  return false;
}

let cachedPriorDefs: { blocks: readonly CodeBlock[]; defs: Map<string, PythonDef> } | null = null;

function applyBlockDefs(out: Map<string, PythonDef>, code: string) {
  for (const entry of parseBlockDefs(code)) {
    if (entry.firstBase) {
      const inherited = out.get(entry.firstBase);
      if (inherited?.kind === "class") {
        out.set(entry.name, { kind: "class", params: inherited.params, takesArgs: inherited.takesArgs });
        continue;
      }
    }
    out.set(entry.name, entry.def);
  }
}

/** The functions and classes the note's Python blocks define at their top level,
 *  down to and including the one at `fenceFrom` (not `%%error` ones: they are
 *  meant to fail), each name's latest: what it takes, as written. What a function or class
 *  is when neither the kernel (its cell not run) nor the server can say. */
function definitionsFor(state: EditorState, fenceFrom: number): Map<string, PythonDef> {
  const blocks = runningBlocks(state, fenceFrom, PYTHON);
  if (cachedPriorDefs?.blocks !== blocks) {
    const defs = new Map<string, PythonDef>();
    for (const block of blocks) applyBlockDefs(defs, block.code);
    cachedPriorDefs = { blocks, defs };
  }
  const out = new Map(cachedPriorDefs.defs);
  const currentFence = fenceAt(state, fenceFrom, 1) ?? fenceAt(state, fenceFrom, -1);
  if (currentFence) {
    const currentBlock = blockFromFence(state.doc, currentFence);
    if (sameLanguage(currentBlock.language, PYTHON) && !skipBlock(currentBlock)) {
      applyBlockDefs(out, currentBlock.code);
    }
  }
  return out;
}

/** Names the block writes, most used first (excluding the word being
 *  typed), plus the full set of names. For short blocks the WASM call and
 *  input copy can cost more than the scan saves. */
export function writtenNames(code: string, w: NameContext, useWasm = code.length >= 384): { written: string[]; own: Set<string>; calls?: Calls } {
  const ranked = useWasm && !w.access ? rankedNames(code, w.dialect, w.token, w.start) : null;
  if (ranked) return ranked;
  const counts = new Map<string, number>();
  const scores = new Map<string, number>();
  const weight = weigher(code, w);
  const token = w.token;
  for (const [name, at] of namesIn(code, w)) {
    counts.set(name, (counts.get(name) ?? 0) + 1);
    scores.set(name, (scores.get(name) ?? 0) + weight(at));
  }
  const own = new Set(counts.keys());
  // The word being typed isn't one of its own uses.
  const typing = counts.get(token);
  if (typing === 1) scores.delete(token);
  else if (typing) scores.set(token, scores.get(token)! - 1);
  return { written: [...scores].sort((a, b) => b[1] - a[1]).map(([name]) => name), own };
}

/** Whether a block in `language` is in `w`'s (Python's names are one). */
const sameLanguage = (language: string, w: Pick<Word, "dialect" | "language">) => dialectOf(language) === w.dialect && (w.dialect !== "other" || language === w.language);

/** Variable names defined in earlier blocks (functions/classes kept),
 *  populated from `orchid-cells` instead of duplicate regex scanning. */
async function analyzedElsewhere(c: CodeCompleter, state: EditorState, w: Word): Promise<Set<string>> {
  const names = new Set<string>();
  const lang = canonicalLanguage(w.language);
  const blocks = runningBlocks(state, w.fenceFrom, w);
  if (!blocks.length) return names;
  const missing: string[] = [];
  const missingKeys = new Set<string>();
  for (const block of blocks) {
    const key = `${lang}\0${block.code}`;
    if (!analyzedVarsBy.has(key) && !missingKeys.has(key)) {
      missingKeys.add(key);
      missing.push(block.code);
    }
  }
  if (missing.length && c.analyze) {
    const found = await c.analyze(lang, missing).catch(() => null);
    if (found) {
      for (let i = 0; i < missing.length; i++) {
        const syms = found[i];
        const code = missing[i];
        if (!syms) continue;
        const callables = definedIn(code);
        const vars = syms.defines.filter((n) => !callables.has(n));
        analyzedVarsBy.set(`${lang}\0${code}`, vars);
      }
    }
  }
  for (const block of blocks) {
    const vars = analyzedVarsBy.get(`${lang}\0${block.code}`);
    if (vars) for (const name of vars) names.add(name);
  }
  return names;
}

/** How many blocks' findings are kept: well past a long notebook's. Each is
 *  read in turn, so one block more than fits would miss on every one. */
const BLOCKS_KEPT = 2000;

/** Variable names each block (by canonical language + code) defines, cached across notes. */
const analyzedVarsBy = new BoundedMap<string, readonly string[]>(BLOCKS_KEPT);

/** A kernel's or server's names for a plain word without the other cells'
 *  variables: those the kernel says the cells made (or, one that can't say,
 *  `elsewhere`: those `orchid-cells` found earlier blocks define) that `own`
 *  (the names `w`'s block writes) hasn't. */
function withoutOtherBlocks(found: KernelNames, own: ReadonlySet<string>, theirs: ReadonlySet<string>): KernelNames {
  const vars = found.variables ?? theirs;
  return { ...found, names: found.names.filter((name) => own.has(name) || !vars.has(name)) };
}

export interface KernelNames {
  /** In list order. */
  names: string[];
  calls: Calls;
  /** The variables the cells made, of `names`; null if the kernel can't say. */
  variables: Set<string> | null;
  /** Those of `names` hardly ever written (an operator's method). */
  minor?: ReadonlySet<string>;
  /** Those of `names` that may go here but aren't what's wanted: only once a letter is typed. */
  waits?: ReadonlySet<string>;
  /** Where few names fit: those that do, with their icons' kinds. */
  kinds?: ReadonlyMap<string, string>;
  /** The arguments R's call here takes, by name. */
  takes?: readonly string[];
  /** Nothing but `names` can go here. */
  only?: boolean;
  /** Types that need an import first, by name, and their paths. */
  imports?: ReadonlyMap<string, string>;
}

/** One ask of the kernel or a language server. */
class Ask<T> {
  readonly at = Date.now();
  readonly answer: Promise<T | null>;
  /** The answer, once it's in. */
  found?: T | null;
  #missed = false;
  /** `some`: whether an answer says anything. */
  constructor(answer: Promise<T | null>, readonly some: (found: T) => boolean) {
    this.answer = answer.catch(() => null).then((found) => (this.found = found));
  }
  /** Whether it still answers for its word, so it needn't be asked again. */
  get stands() {
    const nothing = this.found === null || (this.found !== undefined && !this.some(this.found));
    return Date.now() - this.at <= (nothing ? NO_KERNEL_KEEP_MS : KERNEL_KEEP_MS);
  }
  /** The answer, or null if it hasn't come within the wait: then `view`'s
   *  list opens again when it does, if the word at the caret is `still` its. */
  async soon(view: EditorView | undefined, still: (now: Word) => boolean): Promise<T | null> {
    if (this.found !== undefined) return this.found;
    const found = await Promise.race([this.answer, new Promise<undefined>((r) => setTimeout(() => r(undefined), KERNEL_WAIT_MS))]);
    if (found === undefined && view && !this.#missed) {
      this.#missed = true;
      void this.answer.then((late) => {
        if (!late || !this.some(late)) return;
        const now = wordAt(view.state, view.state.selection.main.head);
        if (now && still(now)) view.plugin(completing)?.open();
      });
    }
    return found ?? null;
  }
}

interface AskedNames {
  /** What they're for (`keyOf`). */
  key: string;
  /** The word as it was asked ("" for all names). */
  token: string;
  ask: Ask<KernelNames>;
}

type AskedArguments = Ask<KernelArgument[]>;
const someArguments = (args: KernelArgument[]) => args.length > 0;

/** Starts kernel and language-server requests as the user types. */
class Completing {
  asked: AskedNames | null = null;
  /** Each language's kernel asked once at the first letter typed: IPython
   *  loads jedi for its first completion (0.1–0.25 s), so the list's asks,
   *  which wait for this one, find it loaded. Asked again after a miss. */
  warming = new Map<string, { at: number; done: Promise<unknown>; ok?: boolean }>();
  /** What each function asked about takes, by language and name. */
  takes = new BoundedMap<string, AskedArguments>(100);
  /** What each call's language server signature takes, by language, fence, open, and name. */
  sigTakes = new BoundedMap<string, AskedArguments>(100);
  /** The last language server request. */
  served: AskedNames | null = null;
  /** The document a list was last opened for by itself, not by Tab. */
  opened: Text | null = null;
  constructor(readonly view: EditorView) {}
  open() {
    this.opened = this.view.state.doc;
    startCompletion(this.view);
  }
  update(u: ViewUpdate) {
    for (const tr of u.transactions) {
      const taken = tr.annotation(pickedCompletion);
      if (taken) remember(taken);
    }
    // A name taken (`derive`) or a new line (in a `match`) may open a list of its own.
    if (u.docChanged && u.transactions.some((tr) => tr.annotation(pickedCompletion) || tr.annotation(Transaction.userEvent) === "input")) {
      const w = u.state.facet(codeCompleter)?.enabled() ? wordAt(u.state, u.state.selection.main.head) : null;
      if (w && !w.token && (fewFit(w) || w.access || w.call)) queueMicrotask(() => this.open());
      return;
    }
    if (!u.transactions.some((tr) => tr.isUserEvent("input.type")) || completionStatus(u.state) === "active") return;
    const c = u.state.facet(codeCompleter);
    const w = c?.enabled() ? wordAt(u.state, u.state.selection.main.head) : null;
    if (!c || !w) return;
    if (w.call) void resolveArguments(c, w, u.state, this.view);
    // A value's list opens by itself, as `how=` or its quote is typed. That
    // asks as Tab does (`explicit`): no source may list more for it.
    if (w.quote || (w.call && !w.token) || (readable(w) && w.token.length < 2)) {
      queueMicrotask(() => this.open());
      // All of R's names join at the second letter: asked for at the first.
      if (w.r && w.token && !w.quote) void fromKernel(c, w, this.view);
      return;
    }
    this.warm(c, w.language);
    // The kernel and the server are asked at the first letter (the kernel
    // with it, the server too): the list at the second finds their answers in.
    if (!w.access && !fewFit(w) && w.token.length < 2) {
      if (w.token) {
        void fromKernel(c, w, this.view);
        void fromServer(c, w, u.state, this.view);
      }
      return;
    }
    if (!fewFit(w) || w.token || w.julia || w.r) void fromKernel(c, w, this.view);
    void fromServer(c, w, u.state, this.view);
    // Not within the update: it dispatches.
    queueMicrotask(() => this.open());
  }
  warm(c: CodeCompleter, language: string) {
    const known = this.warming.get(language);
    if (known && (known.ok !== false || Date.now() - known.at < NO_KERNEL_KEEP_MS)) return;
    const ask: { at: number; done: Promise<unknown>; ok?: boolean } = { at: Date.now(), done: Promise.resolve() };
    ask.done = c.kernel(language, "pr", 2, false).then(
      (r) => (ask.ok = r !== null),
      () => (ask.ok = false),
    );
    this.warming.set(language, ask);
  }
}

const completing = ViewPlugin.fromClass(Completing);

export const codeCompletion = (completer: CodeCompleter) => [codeCompleter.of(completer), trackPrefix, completing];

/** The ask for what `callee` takes: `own`'s, or a new one. */
function askArguments(ask: NonNullable<CodeCompleter["arguments"]>, language: string, callee: string, own: Completing | null | undefined): AskedArguments {
  const key = `${language}\n${callee}`;
  let asked = own?.takes.get(key);
  if (!asked?.stands) {
    asked = new Ask(ask(language, callee), someArguments);
    own?.takes.set(key, asked);
  }
  return asked;
}

/** What `w`'s call's function takes; null if the kernel can't say, or hasn't yet. */
function argumentsOf(c: CodeCompleter, w: Word, view: EditorView | undefined): Promise<KernelArgument[] | null> | null {
  const callee = w.call?.callee;
  if (!callee || !c.arguments) return null;
  const own = view?.plugin(completing);
  const asked = askArguments(c.arguments, w.language, callee, own);
  return asked.soon(view, (now) => now.call?.callee === callee && own?.takes.get(`${w.language}\n${callee}`) === asked);
}

/** What `w`'s call takes from the language server's signature help, parsed into `KernelArgument[]`. */
function signatureArgumentsOf(c: CodeCompleter, w: Word, state: EditorState, view: EditorView | undefined): Promise<KernelArgument[] | null> | null {
  if (!w.call || !c.signature) return null;
  const call = w.call;
  const name = call.callee ?? call.method;
  const key = `${w.language}\n${w.fenceFrom}\n${call.open}\n${name}`;
  const own = view?.plugin(completing);
  let asked = own?.sigTakes.get(key);
  if (!asked?.stands) {
    const lead = leadOf(c, state, w.fenceFrom, w);
    const signature = c.signature(w.language, lead + w.code + "\n", lead.length + call.open + 1, name);
    asked = new Ask(signature.then((sig) => (sig?.params ? argumentsFromSignature(sig.params) : null)), someArguments);
    own?.sigTakes.set(key, asked);
  }
  return asked.soon(view, (now) => now.call?.open === call.open && now.fenceFrom === w.fenceFrom && own?.sigTakes.get(key) === asked);
}

/** Arguments for `w`'s call: kernel first, then LSP signature, then local block `def`. */
async function resolveArguments(c: CodeCompleter, w: Word, state: EditorState, view: EditorView | undefined): Promise<KernelArgument[] | null> {
  if (!w.call) return null;
  const [kernelArgs, sigArgs] = await Promise.all([
    argumentsOf(c, w, view),
    signatureArgumentsOf(c, w, state, view),
  ]);
  if (kernelArgs?.length) return kernelArgs;
  if (sigArgs?.length) return sigArgs;
  if (w.call.callee && !w.call.callee.includes(".")) {
    const def = definitionsFor(state, w.fenceFrom).get(w.call.callee);
    if (def?.params) return argumentsFromSignature(def.params);
  }
  return kernelArgs ?? sigArgs;
}

/** The parameter `w` gives a value to: its keyword's, or its place's. */
function parameterOf(args: readonly KernelArgument[], call: Call): KernelArgument | undefined {
  if (call.keyword) return args.find((a) => a.name === call.keyword && a.kind !== "positional" && !a.kind.startsWith("var"));
  if (call.index === null) return undefined;
  const placed = args.filter((a) => a.kind === "positional" || a.kind === "either" || a.kind === "varargs");
  const end = placed.findIndex((a) => a.kind === "varargs");
  return call.index < (end < 0 ? placed.length : end) ? placed[call.index] : undefined;
}

/** A value written as code: a string's text (what's matched as typed). */
function unquoted(value: string): string {
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    try {
      return JSON.parse(value) as string;
    } catch {
      return value.slice(1, -1);
    }
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1).replace(/\\(.)/g, (_, c: string) =>
      c === "n" ? "\n" : c === "r" ? "\r" : c === "t" ? "\t" : c);
  }
  return value;
}

/** What a call's lists are made from. */
type AtCall = Pick<Word, "call" | "quote" | "code" | "start">;

/** The values `w`'s parameter allows: in its quotes, the strings' text;
 *  else each as code, matched by its text. */
function valueOptions(args: readonly KernelArgument[] | null, w: AtCall): Completion[] {
  if (!w.call) return [];
  const param = args ? parameterOf(args, w.call) : undefined;
  const name = w.call.keyword ?? param?.name;
  const values = param?.values.length
    ? param.values
    : name
      ? knownParameterValues(name, {
          callee: w.call.callee,
          method: w.call.method,
          allParams: args?.map((a) => a.name),
          defaultVal: param?.default,
        })
      : [];
  return values
    .filter((v) => !w.quote || v.startsWith('"') || v.startsWith("'"))
    .map((v): Completion => {
      const option: Completion = w.quote
        ? { label: unquoted(v), type: "text" }
        : { label: unquoted(v), displayLabel: v, apply: v, type: "constant" };
      offered.set(option, { language: "" });
      return option;
    });
}

/** The keywords `w`'s call may still be given, `how=`, in their order; the
 *  list opens again on one whose values are known. */
function keywordOptions(args: readonly KernelArgument[], w: AtCall): Completion[] {
  const call = w.call;
  if (!call || call.keyword || w.quote) return [];
  const allParams = args.map((a) => a.name);
  // Those already given by their place.
  const before = splitTop(withoutStrings(w.code.slice(call.open + 1, w.start))).slice(0, -1);
  const named = before.findIndex((part) => KEYWORD_GIVEN.test(part) || part.trim().startsWith("*"));
  const placed = new Set(args.filter((a) => a.kind === "positional" || a.kind === "either").slice(0, named < 0 ? before.length : named));
  return args
    .filter((a) => (a.kind === "either" || a.kind === "keyword") && !call.given.has(a.name) && !placed.has(a))
    .map((a): Completion => {
      const hasValues =
        a.values.length > 0
        || knownParameterValues(a.name, {
          callee: call.callee,
          method: call.method,
          allParams,
          defaultVal: a.default,
        }).length > 0;
      const option: Completion = {
        label: `${a.name}=`,
        type: "property",
        apply: (view, completion, from, to) => {
          view.dispatch({ changes: { from, to, insert: completion.label }, selection: { anchor: from + completion.label.length }, annotations: pickedCompletion.of(completion), userEvent: "input.complete" });
          if (hasValues) queueMicrotask(() => startCompletion(view));
        },
      };
      offered.set(option, { language: "" });
      return option;
    });
}

/** Whether `w`'s call, with nothing typed, may as well take a keyword: no
 *  argument must come first by its place, nor may any number (`print`). */
function wantsKeyword(args: readonly KernelArgument[], w: AtCall): boolean {
  const { call } = w;
  if (!call || w.code[w.start - 1] === ",") return false;
  if (call.index === null) return true;
  const placed = args.filter((a) => a.kind === "positional" || a.kind === "either");
  if (args.some((a) => a.kind === "varargs") && call.index >= placed.length) return false;
  const next = placed[call.index];
  return !next || (call.index > 0 && next.default !== null);
}

/** What a Python file's `call`, written up to the end of `code`, takes there
 *  with nothing typed: its parameter's values, then the keywords left. */
export function argumentOptions(params: readonly string[], call: Call, code: string): Completion[] {
  const args = argumentsFromSignature([...params]);
  const w: AtCall = { call, quote: false, code, start: code.length };
  if (code.endsWith(",")) return [];
  return [...valueOptions(args, w), ...(wantsKeyword(args, w) ? keywordOptions(args, w) : [])];
}

/** What fits `w`, in one of Python's, Julia's or R's places, from the note's
 *  code; null for an R function only its kernel may know. */
function readOptions(state: EditorState, w: Word): Completion[] | null {
  // The half-typed word is no name the note uses.
  const here = w.julia || w.r ? w.code.slice(0, w.start) + w.code.slice(w.start + w.token.length) : w.code;
  const code = [...runningBlocks(state, w.fenceFrom, w).map((b) => b.code), here].join("\n");
  const called = w.python?.kind === "raise" || w.julia?.kind === "throw" || w.r?.kind === "verb" || w.r?.kind === "layer";
  const fits = w.r ? rFits(w.r, code, !!w.token) : w.julia ? juliaFits(w.julia, code) : pythonFits(w.python!, code);
  if (!fits) return null;
  return fits.filter((fit) => !w.quote || fit.apply || w.place === "module").map((fit) => {
    const option: Completion = called ? { ...fit, apply: withBrackets(fit.label, true, w.dialect === "other" ? w.language : w.dialect) } : { ...fit };
    // In its quotes already.
    if (w.quote) delete option.apply;
    offered.set(option, { language: "" });
    return option;
  });
}

/** The language and the code before the word: a kernel's answer stands while they do. */
const keyOf = (w: Word) => `${w.language}\n${w.code.slice(0, w.start)}`;

/** The kernel's names for `w` asked with `token` for its word, without what
 *  it repeats before the word (R's `df$` in `df$col`). */
async function kernelNames(c: CodeCompleter, w: Word, token: string): Promise<KernelNames> {
  const head = w.code.slice(0, w.start) + token;
  // An attribute's list never leaves out variables: none to ask for.
  const reply = await c.kernel(w.language, head + w.code.slice(w.start + w.token.length), head.length, !w.access).catch(() => null);
  const calls = new Map<string, boolean>();
  if (!reply || reply.from > w.start) return { names: [], calls, variables: null };
  const repeated = head.slice(reply.from, w.start);
  const names: string[] = [];
  let takes: string[] | undefined;
  const variables = reply.variables && new Set<string>();
  for (const [i, m] of reply.matches.entries()) {
    // R's arguments, `na.rm = `, in their order; its `...` as such.
    const argument = w.dialect === "r" ? /^([\w.]+) = $|^`(\.\.\.)`$/.exec(m) : null;
    if (argument) (takes ??= []).push(argument[1] ?? argument[2]!);
    if (!m.startsWith(repeated) || (w.key ? !reply.keys[i] : /\s/.test(m))) continue;
    const name = m.slice(repeated.length);
    names.push(name);
    const call = reply.calls[i];
    if (call !== null && call !== undefined) calls.set(name, call);
    if (reply.variables?.[i]) variables?.add(name);
  }
  return { names: names.sort(byName), calls, variables, takes };
}

/** `make`'s names for `w` (given the word to ask with), asked once per
 *  word and kept in the editor's `slot`; null if they haven't come yet. */
function askOnce(slot: "asked" | "served", w: Word, view: EditorView | undefined, make: (token: string) => Promise<KernelNames | null>): Promise<KernelNames | null> {
  const key = keyOf(w);
  const own = view?.plugin(completing);
  // All of an object's attributes are few; all names in scope are many
  // (IPython's thousands, slow to make): those starting as typed.
  const token = w.access ? "" : w.token;
  let a = own?.[slot];
  // An answer of none (no kernel, or a busy one) isn't kept for a longer word.
  if (!a || a.key !== key || !w.token.startsWith(a.token) || !a.ask.stands || (a.ask.found === null && a.token !== token)) {
    a = { key, token, ask: new Ask(make(token), (found) => found.names.length > 0 || !!found.takes?.length) };
    if (own) own[slot] = a;
  }
  const { ask } = a;
  return ask.soon(view, (now) => keyOf(now) === key && own?.[slot]?.ask === ask);
}

/** The kernel's names for `w`, after its warming ask (it takes one at a time). */
function fromKernel(c: CodeCompleter, w: Word, view: EditorView | undefined): Promise<KernelNames | null> {
  const warming = view?.plugin(completing)?.warming.get(w.language);
  return askOnce("asked", w, view, (token) => (warming && warming.ok === undefined ? warming.done.then(() => kernelNames(c, w, token)) : kernelNames(c, w, token)));
}

let cachedLead: { blocks: readonly CodeBlock[]; language: string; stopVersion: number; lead: string } | null = null;

/** A Rust item at a block's top level, its name. */
const RUST_ITEM = /^(?:pub(?:\([^)]*\))?[ \t]+)?(?:(?:async|const|unsafe|extern(?:[ \t]+"[^"]*")?)[ \t]+)*(?:fn|struct|enum|trait|type|union|const|static(?:[ \t]+mut)?|mod|macro_rules!)[ \t]+([\p{L}_][\p{L}\p{N}_]*)/gmu;

interface RustBlock {
  /** A whole program (it has a `main`), not a helper for later blocks. */
  program: boolean;
  /** The items it defines, and the names it writes besides. */
  defines: ReadonlySet<string>;
  uses: ReadonlySet<string>;
}

const rustBlocks = new BoundedMap<string, RustBlock>(BLOCKS_KEPT);

function rustBlock(code: string): RustBlock {
  let found = rustBlocks.get(code);
  if (!found) {
    const defines = new Set(Array.from(code.matchAll(RUST_ITEM), (m) => m[1]!));
    const uses = new Set(code.replace(/\/\/.*/g, "").match(/[\p{L}_][\p{L}\p{N}_]*/gu));
    for (const name of defines) uses.delete(name);
    rustBlocks.set(code, (found = { program: defines.has("main"), defines, uses }));
  }
  return found;
}

let cachedUsage: { blocks: readonly CodeBlock[]; counts: ReadonlyMap<string, number> } | null = null;

/** How many of the Rust `blocks` write each name. */
function rustUsage(blocks: readonly CodeBlock[]): ReadonlyMap<string, number> {
  if (cachedUsage?.blocks === blocks) return cachedUsage.counts;
  const counts = new Map<string, number>();
  for (const { code } of blocks) for (const name of rustBlock(code).uses) counts.set(name, (counts.get(name) ?? 0) + 1);
  cachedUsage = { blocks, counts };
  return counts;
}

/** Of the Rust blocks before one with `code`, those to read with it: the
 *  helpers, and of the whole programs (each an exercise of its own) only the
 *  last to define a name this one, or one read, uses. */
function rustLead(blocks: readonly string[], code: string): string[] {
  const own = rustBlock(code);
  const needed = new Set(own.uses);
  const lead: string[] = [];
  for (let i = blocks.length - 1; i >= 0; i--) {
    const { program, defines, uses } = rustBlock(blocks[i]!);
    let read = !program;
    for (const name of defines) if (needed.delete(name)) read = true;
    if (!read) continue;
    for (const name of uses) if (!own.defines.has(name)) needed.add(name);
    lead.unshift(blocks[i]!);
  }
  return lead;
}

/** The note's blocks in `own`'s language before the one at `fenceFrom`,
 *  each on its own lines: what a language server reads before that block. */
function leadOf(c: CodeCompleter, state: EditorState, fenceFrom: number, own: Pick<Word, "dialect" | "language" | "code">): string {
  const running = runningBlocks(state, fenceFrom, own);
  const blocks = running.map((b) => b.code);
  if (own.dialect === "rust") return rustLead(blocks, own.code).map((code) => code + "\n").join("");
  const tracker = own.dialect === "python" && c.unreachable ? stopTracker(c.unreachable) : null;
  const stopVersion = tracker?.version ?? 0;
  if (cachedLead?.blocks === running && cachedLead.language === own.language && cachedLead.stopVersion === stopVersion) return cachedLead.lead;
  let lead: string;
  if (own.dialect !== "python") {
    lead = blocks.map((code) => code + "\n").join("");
  } else if (!tracker || !c.unreachable) {
    lead = blocks.map((code) => pythonLead(code, MAY_STOP.test(code))).join("");
  } else {
    checkStops(tracker, c.unreachable, own.language, blocks);
    lead = blocks.map((code) => pythonLead(code, tracker.stopping.get(code) ?? MAY_STOP.test(code))).join("");
  }
  cachedLead = { blocks: running, language: own.language, stopVersion, lead };
  return lead;
}

/** A Python block whose top level may never finish: `raise`, `sys.exit()`,
 *  `assert False`, a `while` loop. The guess until the server has said. */
const MAY_STOP = /^(?:raise\b|assert[ \t]+(?:False|0)\b|while\b|(?:sys\.)?exit[ \t]*\(|quit[ \t]*\(|os\.(?:_exit|abort)[ \t]*\()/m;

/** Python `code` as its server reads it before later blocks. One that may
 *  stop goes under an `if` the server can't decide, or it would take
 *  everything after it as unreachable and offer nothing there. Only those:
 *  under an `if`, a name another block sets again would be either value. */
function pythonLead(code: string, stops: boolean): string {
  if (!stops) return code + "\n";
  return 'if __name__ == "__main__":\n' + code.replace(/^(?=.*\S)/gm, "    ") + "\n    pass\n";
}

interface StopTracker {
  /** Whether each Python block stops, by its code, as the server last found. */
  stopping: BoundedMap<string, boolean>;
  /** Incremented whenever `stopping` changes, invalidating `cachedLead`. */
  version: number;
  /** The blocks last asked about ("\0"-joined), and the asks in turn: they share the server's file. */
  asked: string;
  asking: Promise<unknown>;
}

const stopTrackers = new WeakMap<NonNullable<CodeCompleter["unreachable"]>, StopTracker>();

function stopTracker(unreachable: NonNullable<CodeCompleter["unreachable"]>): StopTracker {
  let tracker = stopTrackers.get(unreachable);
  if (!tracker) {
    tracker = { stopping: new BoundedMap(BLOCKS_KEPT), version: 0, asked: "", asking: Promise.resolve() };
    stopTrackers.set(unreachable, tracker);
  }
  return tracker;
}

/** Has the server say which of `blocks` stop, once per change to them. */
function checkStops(tracker: StopTracker, unreachable: NonNullable<CodeCompleter["unreachable"]>, language: string, blocks: string[]) {
  const key = blocks.join("\0");
  if (key === tracker.asked) return;
  tracker.asked = key;
  tracker.asking = tracker.asking
    .then(() => (tracker.asked === key ? findStops(unreachable, language, blocks) : null))
    .then((found) => {
      if (found) {
        for (let i = 0; i < blocks.length; i++) tracker.stopping.set(blocks[i]!, found[i]!);
        tracker.version++;
      }
      // No server yet: asked again next time.
      else if (found === undefined && tracker.asked === key) tracker.asked = "";
    }, () => {});
}

/** Which of `blocks` stop: what the server finds unreachable, asked again
 *  with each found one under its `if`, till nothing runs on into the next
 *  block (a line after them stands for the block being typed in). Undefined
 *  with no server. */
async function findStops(unreachable: NonNullable<CodeCompleter["unreachable"]>, language: string, blocks: string[]): Promise<boolean[] | undefined> {
  const stops = blocks.map(() => false);
  for (;;) {
    const leads = blocks.map((code, i) => pythonLead(code, stops[i]!));
    // Each block's first line, then the line after them.
    const starts = [0];
    for (const lead of leads) starts.push(starts.at(-1)! + lead.split("\n").length - 1);
    const ranges = await unreachable(language, leads.join("") + "pass\n");
    if (!ranges) return undefined;
    const found = ranges.map(([first, last]) => stopperOf(first, last, starts, leads)).find((i) => i !== null && !stops[i]);
    if (found === undefined || found === null) return stops;
    stops[found] = true;
  }
}

/** The block whose stop makes lines `first`–`last` unreachable, if it runs
 *  on past that block: the one they start in, or the one before with code
 *  if they start with its code; null if they're within one block. */
function stopperOf(first: number, last: number, starts: readonly number[], leads: readonly string[]): number | null {
  let at = starts.length - 1;
  while (starts[at]! > first) at--;
  const codeAt = at < leads.length ? starts[at]! + leads[at]!.split("\n").findIndex((l) => /^\s*[^\s#]/.test(l)) : first;
  if (first > codeAt) return last >= starts[at + 1]! ? at : null;
  do at--;
  while (at >= 0 && !/^\s*[^\s#]/m.test(leads[at]!));
  return at >= 0 ? at : null;
}

let cachedRunning: {
  doc: Text;
  fenceFrom: number;
  dialect: Dialect;
  language: string;
  blocks: readonly CodeBlock[];
} | null = null;

/** The note's blocks in `own`'s language before the one at `fenceFrom`,
 *  excluding file contents and intentional failures: neither supplies definitions for later cells. */
function runningBlocks(state: EditorState, fenceFrom: number, own: Pick<Word, "dialect" | "language">) {
  if (
    cachedRunning
    && cachedRunning.fenceFrom === fenceFrom
    && cachedRunning.dialect === own.dialect
    && (own.dialect !== "other" || cachedRunning.language === own.language)
    && prefixUnchanged(cachedRunning.doc, state, fenceFrom)
  ) {
    cachedRunning.doc = state.doc;
    return cachedRunning.blocks;
  }
  const tree = ensureSyntaxTree(state, fenceFrom, 50) ?? syntaxTree(state);
  const blocks = codeBlocks(state, tree).filter((b) => b.from < fenceFrom && sameLanguage(b.language, own) && !skipBlock(b));
  cachedRunning = { doc: state.doc, fenceFrom, dialect: own.dialect, language: own.language, blocks };
  return blocks;
}

/** What `runningBlocks` matches for Python. */
const PYTHON = { dialect: "python", language: "python" } as const;

/** The file `w`'s server reads, with `token` for the word: the note's blocks
 *  in its language down to `w`'s, and where the word ends in it. */
function serverText(c: CodeCompleter, state: EditorState, w: Word, token: string): { text: string; offset: number } {
  const lead = leadOf(c, state, w.fenceFrom, w);
  const head = lead + w.code.slice(0, w.start) + token;
  return { text: head + w.code.slice(w.start + w.token.length) + "\n", offset: head.length };
}

/** The language server's names for `w`. */
function fromServer(c: CodeCompleter, w: Word, state: EditorState, view: EditorView | undefined): Promise<KernelNames | null> {
  const { server } = c;
  if (!server || w.key || w.quote) return Promise.resolve(null);
  return askOnce("served", w, view, (token) => {
    const { text, offset } = serverText(c, state, w, token);
    return server(w.language, text, offset);
  });
}

/** Whether `q` (lowercased) starts one of `name`'s words after its first:
 *  after `_` or `.`, or a capital after a small letter. */
const startsAWord = (name: string, q: string): boolean => wordStartAt(name, q) > 0;

/** Insert `name`, a function, with its brackets (unless they're there
 *  already, or it's being imported): the caret inside them if it takes
 *  arguments, where closing them steps over the `)`; else after them. */
function withBrackets(name: string, args: boolean, language: string): Completion["apply"] {
  const [open, close] = name === "vec!" ? "[]" : "()";
  return (view, completion, from, to) => {
    const { state } = view;
    const bare = state.sliceDoc(to, to + 1) === open || !bracketsFit(state, to, language);
    const insert = bare || args ? name : name + open + close;
    view.dispatch({
      changes: { from, to, insert },
      selection: { anchor: from + insert.length },
      annotations: pickedCompletion.of(completion),
      userEvent: "input.complete",
    });
    const bracket = !bare && args ? insertBracket(view.state, open) : null;
    if (bracket) view.dispatch(bracket);
    else if (!bare && args) view.dispatch({ changes: { from: from + insert.length, insert: open + close }, selection: { anchor: from + insert.length + 1 } });
  };
}

/** What is known of an option code completion made. */
interface Offer {
  /** Its language; empty for a call's values and keywords. */
  language: string;
  /** A name the block writes. */
  inBlock?: boolean;
  /** Hardly ever meant: only once a letter is typed, and last. */
  minor?: boolean;
  /** Brings an import: from the third letter, and last. */
  importing?: boolean;
  /** Not what's wanted here: only once a letter is typed. */
  waits?: boolean;
}

/** The options code completion made (Tab takes them at once). */
const offered = new WeakMap<Completion, Offer>();

/** Insert Rust's `name` and, below the `use` lines the block starts with
 *  (or its opening comments), the one that brings it from `path`. */
function withImport(name: string, path: string, codeFrom: number): Completion["apply"] {
  return (view, completion, from, to) => {
    const { doc } = view.state;
    let at = codeFrom;
    let used = false;
    for (let line = doc.lineAt(codeFrom); line.to < from; line = doc.line(line.number + 1)) {
      const use = /^(?:pub )?use .*;\s*$/.test(line.text);
      if (use) used = true;
      else if (used || !/^\s*(?:\/\/.*|#!\[.*|:\w.*|%%.*)?$/.test(line.text)) break;
      if (line.text.trim()) at = line.to + 1;
    }
    const insert = `use ${path};\n`;
    view.dispatch({
      changes: [{ from: at, insert }, { from, to, insert: name }],
      selection: { anchor: from + insert.length + name.length },
      annotations: pickedCompletion.of(completion),
      userEvent: "input.complete",
    });
  };
}

/** The names last taken from each language's lists, the latest first. */
const picked = new Map<string, string[]>();
const PICKED_KEPT = 50;

/** Remember that `option`, one of code completion's, was taken. */
function remember(option: Completion) {
  const language = offered.get(option)?.language;
  if (!language) return;
  const rest = (picked.get(language) ?? []).filter((name) => name !== option.label);
  picked.set(language, [option.label, ...rest.slice(0, PICKED_KEPT - 1)]);
}

/** `name`'s kind, for its icon: a keyword, what the block defines it as, a
 *  call (after `.` a method), an attribute, a Python built-in class, else a
 *  variable. */
function kindOf(name: string, args: boolean | undefined, w: Word, defined: ReadonlyMap<string, string>, defs: ReadonlyMap<string, PythonDef>): string {
  if (name.endsWith("=")) return "property";
  if (!w.access) {
    if (KEYWORD_WORDS[w.dialect].has(name)) return "keyword";
    const kind = defined.get(name) ?? defs.get(name)?.kind;
    if (kind) return kind;
  }
  if (args !== undefined) return w.access ? "method" : "function";
  if (w.access) return "property";
  return w.dialect === "python" && BUILTINS.has(name) ? "class" : "variable";
}

/** The names `code` calls (attributes after `.`, `$`, `::` for `w.access`),
 *  each with whether its first call passes something: the fallback when no
 *  kernel or server says (`.title()` written makes `title` a call). */
function calledIn(code: string, w: Word): Map<string, boolean> {
  const found = new Map<string, boolean>();
  for (const m of code.matchAll(CALLED[w.access ? "access" : "plain"][w.dialect])) if (!found.has(m[1]!)) found.set(m[1]!, !m[2]);
  return found;
}

/** Modules hardly ever imported by hand: only once a letter is typed. */
const UNWANTED_MODULE = /^(?:builtins|Main|Core)$|_jll$/;

/** The list for `w`, best first: its block's names, the kernel's, the
 *  server's, then the language's own words, each once, a function with its
 *  brackets. After a `.` the block's names may be any object's: only those
 *  the kernel or server gives this one, unless neither knows it. */
function pool(
  written: readonly string[],
  kernel: KernelNames | null,
  w: Word,
  server: KernelNames | null,
  defined: ReadonlyMap<string, string>,
  defs: ReadonlyMap<string, PythonDef>,
  code: string,
  called?: Calls,
  usage?: ReadonlyMap<string, number>,
  fits: readonly string[] = [],
): Completion[] {
  // rust-analyzer knows the block's scope, and which keywords fit: once it
  // answers, the words kept here and the kernel's (other cells') are noise.
  const scoped = w.dialect === "rust" && !!server?.names.length;
  const keywords = w.access || scoped ? [] : KEYWORDS[w.dialect];
  const seen = new Set<string>();
  const out: Completion[] = [];
  // After `import` or `from`: the modules the kernel and server find, alone.
  const language = w.dialect === "other" ? w.language : w.dialect;
  if (w.place === "module" || w.place === "import") {
    let names = w.place === "import" ? ["import"] : [...new Set([...fits, ...(kernel?.names ?? []), ...(server?.names ?? [])])];
    if (w.place === "module" && usage) {
      // Those the note imports most.
      const uses = (name: string) => usage.get(name) ?? 0;
      names = names.filter((name) => w.token || !UNWANTED_MODULE.test(name)).sort((a, b) => uses(b) - uses(a));
    }
    for (const name of names) {
      const option: Completion = w.place === "import" ? { label: name, type: "keyword", apply: "import " } : { label: name, type: "namespace" };
      offered.set(option, { language });
      out.push(option);
    }
    return out;
  }
  if (w.julia?.kind === "macro") {
    return [...new Set([...fits, ...(kernel?.names ?? [])])].map((name) => {
      const option: Completion = { label: name, type: "function" };
      offered.set(option, { language: "" });
      return option;
    });
  }
  if (w.rust?.kind === "derive") {
    const can = derives(w.rust.given, server?.names);
    // Those the note's blocks derive most come first.
    const uses = (name: string) => usage?.get(name) ?? 0;
    return [...can].sort(([a], [b]) => uses(b) - uses(a)).map(([name, apply]) => {
      const option: Completion = { label: name, type: "class", apply };
      offered.set(option, { language: "" });
      return option;
    });
  }
  if (server?.only) {
    return server.names.map((name) => {
      const args = server.calls.get(name);
      const type = server.kinds?.get(name);
      const option: Completion = args === undefined ? { label: name, type } : { label: name, type, apply: withBrackets(name, args, language) };
      offered.set(option, { language: "" });
      return option;
    });
  }
  // Nothing typed, and the server hasn't said what fits.
  if (w.rust && !w.token && !server) return out;
  const serverNames = server && new Set(server.names);
  const q = w.token ? w.token.toLowerCase() : "";
  const hidePrivate = !!q && w.dialect !== "r" && !w.key && !w.token.startsWith("_");
  const add = (list: Iterable<string>) => {
    for (const name of list) {
      if (seen.has(name) || (w.place === "inside" && STATEMENTS.has(name))) continue;
      if (hidePrivate && name.startsWith("_")) continue;
      if (q) {
        const lower = name.toLowerCase();
        if (!lower.startsWith(q) && wordStartAt(name, q, lower) < 0) continue;
      }
      seen.add(name);
      const def = defs.get(name);
      const args =
        kernel?.calls.get(name)
        ?? (serverNames?.has(name)
          ? server?.calls.get(name)
          : def?.takesArgs
            ?? (w.access ? undefined : KEYWORD_CALLS[w.dialect].get(name))
            ?? (KEYWORD_WORDS[w.dialect].has(name) ? undefined : (called ??= calledIn(code, w)).get(name)));
      const type = kindOf(name, args, w, defined, defs);
      const option: Completion = args === undefined ? { label: name, type } : { label: name, type, apply: withBrackets(name, args, language) };
      if (args !== undefined) {
        const open = name === "vec!" ? "[" : "(";
        plainInsert.set(option, (state, pos) => state.sliceDoc(pos, pos + 1) === open || !bracketsFit(state, pos, language));
      }
      offered.set(option, { language, inBlock: own.has(name), minor: server?.minor?.has(name), waits: !!w.rust && !server?.kinds?.has(name) });
      out.push(option);
    }
  };
  // A macro is written without its `!` here: the server's name has it.
  const named = scoped ? written.map((name) => (!serverNames!.has(name) && serverNames!.has(name + "!") ? name + "!" : name)) : written;
  const own = new Set(named);
  // What fits one of Python's or Julia's places leads.
  add(fits);
  if (w.access && (kernel?.names.length || serverNames?.size)) {
    const kernelNames = kernel && new Set(kernel.names);
    add(written.filter((name) => kernelNames?.has(name) || serverNames?.has(name)));
  } else add(scoped ? named.filter((name) => serverNames!.has(name)) : written);
  add(defs.keys());
  const recent = picked.get(language);
  if (recent) {
    const kernelSet = new Set(kernel?.names);
    add(recent.filter((name) => kernelSet.has(name) || serverNames?.has(name) || keywords.includes(name)));
  }
  // rust-analyzer ranks names by how likely they are; the kernel lists them
  // A to Z. (ty's order is no better than that, so Python keeps it.)
  if (kernel?.names.length && !scoped) add(kernel.names);
  if (scoped && usage?.size) {
    // First those the note's earlier blocks write most.
    const uses = (name: string) => (server.minor?.has(name) ? 0 : (usage.get(name.replace(/!$/, "")) ?? 0));
    add(server.names.filter((name) => uses(name)).sort((a, b) => uses(b) - uses(a)));
  }
  if (server?.names.length) add(server.names);
  if (scoped && !w.access) {
    add(RUST_UNSAID);
    // What the block writes elsewhere (a field, another function's variable).
    add(named);
  }
  if (keywords.length) add(keywords);
  if (!w.access) {
    for (const [name, path] of server?.imports ?? []) {
      if (seen.has(name)) continue;
      const option: Completion = { label: name, type: "class", apply: withImport(name, path, w.codeFrom) };
      offered.set(option, { language, importing: true });
      out.push(option);
    }
  }
  return out;
}

/** Whether `typed` is already the top option in full with nothing longer
 *  starting so, and taking it wouldn't add brackets or quotes. */
function done(found: readonly Completion[], typed: string, state: EditorState, pos: number): boolean {
  if (!typedInFull(found, typed)) return false;
  const first = found[0]!;
  if (typeof first.apply === "string") return first.apply === typed;
  if (typeof first.apply === "function") return plainInsert.get(first)?.(state, pos) ?? false;
  return true;
}

/** What of `options` matches `typed`; null if nothing, or only `typed` itself. */
function chosen(options: readonly Completion[], typed: string, w: Word, state: EditorState, pos: number): Completion[] | null {
  // Python's and Rust's private names wait for a `_`.
  const hides = w.dialect !== "r" && !w.key && !typed.startsWith("_");
  const shown = options.filter((o) =>
    !(hides && o.label.startsWith("_")) && !(!typed && (offered.get(o)?.minor || offered.get(o)?.waits)) && !(offered.get(o)?.importing && (typed.length < 3 || !o.label.startsWith(typed))));
  let found = matching(shown, typed, 0, startsAWord);
  // Two letters are inside too many names: those starting so are enough,
  // but for the block's own.
  if (typed.length < 3 && found[0]?.label.toLowerCase().startsWith(typed.toLowerCase())) {
    found = found.filter((o) => offered.get(o)?.inBlock || o.label.toLowerCase().startsWith(typed.toLowerCase()));
  }
  const last = (o: Completion) => Number(!!offered.get(o)?.minor) + 2 * Number(!!offered.get(o)?.importing);
  if (found.some(last)) found.sort((a, b) => last(a) - last(b));
  // A name the block writes, typed in full, leads however far off it is:
  // Enter is then a new line.
  const whole = found.findIndex((o) => o.label === typed && offered.get(o)?.inBlock);
  if (whole > 0) found.unshift(...found.splice(whole, 1));
  return found.length && !done(found, typed, state, pos) ? found : null;
}

/** What of the call's `values` and `keywords`, then of `names`, matches
 *  `typed`; null if nothing, or only `typed` itself. */
function chosenAll(
  values: readonly Completion[],
  keywords: readonly Completion[],
  names: readonly Completion[],
  typed: string,
  w: Word,
  state: EditorState,
  pos: number,
): Completion[] | null {
  const matchedValues = typed ? matching(values, typed) : values;
  const own = [...matchedValues, ...matching(keywords, typed)];
  const seen = new Set(own.map((o) => o.label));
  const includeNames = fewFit(w) || typed.length >= 2 || (typed && !own.length) || w.access || w.key;
  const rest = includeNames ? (chosen(names, typed, w, state, pos) ?? []) : [];
  const found = [...own, ...rest.filter((o) => !seen.has(o.label))];
  return found.length && !done(found, typed, state, pos) ? found : null;
}

/** `names` without a bare `size` beside the call's `size=` when it's only a
 *  word the block writes (the `def`'s own parameter), not a name the
 *  kernel, server or note defines. */
function withoutBareKeywords(
  names: Completion[],
  keywords: readonly Completion[],
  kernel: KernelNames | null,
  server: KernelNames | null,
  defs: ReadonlyMap<string, PythonDef>,
): Completion[] {
  if (!keywords.length) return names;
  const bare = new Set(keywords.map((k) => k.label.slice(0, -1)));
  const kernelSet = kernel?.names.length ? new Set(kernel.names) : null;
  const serverSet = server?.names.length ? new Set(server.names) : null;
  const known = (name: string) => defs.has(name) || !!kernelSet?.has(name) || !!serverSet?.has(name);
  return names.filter((o) => !bare.has(o.label) || known(o.label));
}

const NO_DEFS: ReadonlyMap<string, PythonDef> = new Map();

/** IPython's own magics: `%%` ones start a cell, `%` ones a line. */
const CELL_MAGICS =
  "bash capture debug error html javascript js latex markdown perl prun pytest python python3 ruby script sh svg sx system time timeit writefile";
const LINE_MAGICS =
  "alias autoawait autocall automagic bookmark cd colors config conda debug dhist dirs doctest_mode edit env gui history "
  + "killbgscripts load load_ext logoff logon logstart logstate logstop lsmagic macro magic mamba matplotlib micromamba "
  + "notebook page pastebin pdb pdef pdoc pfile pinfo pinfo2 pip popd pprint precision prun psearch psource pushd pwd pycat "
  + "pylab quickref recall rehashx reload_ext rerun reset reset_selective run save set_env sx system tb time timeit "
  + "unalias unload_ext who who_ls whos xdel xmode";
const magicOptions = (prefix: string, names: string) => names.split(" ").map((name): Completion => ({ label: prefix + name, type: "keyword" }));
const SHARED = magicOptions("%%", "error writefile");
const RUST = magicOptions("%%", "error package writefile");
const CELL = magicOptions("%%", CELL_MAGICS);
const LINE = magicOptions("%", LINE_MAGICS);
const MAGICS = { cell: CELL, line: LINE, both: [...CELL, ...LINE] };
/** A magic being typed: `%%` and a name on a cell's first line (below
 *  any `# label` lines), `%` and one on any, or a chained `%%` magic on
 *  a cell-magic header line. */
const MAGIC_TYPED = /^[ \t]*(%%?[\p{L}\p{N}_]*)$/u;
const CHAINED_MAGIC_TYPED = /^[ \t]*%%[\p{L}_][\p{L}\p{N}_.-]*(?:[ \t]+.*)?[ \t]+(%%?[\p{L}\p{N}_]*)$/u;

function inOpenQuote(text: string): boolean {
  let quote: string | null = null;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote) quote = null;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    }
  }
  return quote !== null;
}

/** The magics for what's typed at `pos` in a code block, with where it starts; null elsewhere. */
function magicsAt(state: EditorState, pos: number): { from: number; typed: string; options: Completion[] } | null {
  const line = state.doc.lineAt(pos);
  const before = state.sliceDoc(line.from, pos);
  // Most keys type no magic: the regex goes before the syntax tree.
  let chained = false;
  let typed = MAGIC_TYPED.exec(before)?.[1];
  if (!typed) {
    const m = CHAINED_MAGIC_TYPED.exec(before);
    if (!m || inOpenQuote(before.slice(0, before.length - m[1].length))) return null;
    typed = m[1];
    chained = true;
  }
  const fence = fenceAt(state, pos);
  const text = fence?.getChild("CodeText");
  if (!fence || !text || pos < text.from || pos > text.to || line.from < text.from) return null;
  const language = languageOf(fence, (a, b) => state.sliceDoc(a, b));
  const python = isPython(language) && language !== "manim";
  if (!language || (!python && (chained || state.facet(codeCompleter)?.runs?.(language) === false))) return null;
  let first = true;
  for (let n = line.number - 1; first && n >= 1 && state.doc.line(n).from >= text.from; n--) {
    const above = state.doc.line(n).text.trimStart();
    first = !above || above.startsWith("#") || (!python && /^(?:\/\/|--)/.test(above));
  }
  const cell = chained || typed.startsWith("%%");
  if ((cell || !python) && !first) return null;
  const options = matching(!python ? (dialectOf(language) === "rust" ? RUST : SHARED) : !first ? MAGICS.line : cell ? MAGICS.cell : MAGICS.both, typed);
  return options.length && !typedInFull(options, typed) ? { from: pos - typed.length, typed, options } : null;
}

/** Magics as a list, narrowing as the name is typed. */
function magicResult(state: EditorState, pos: number): CompletionResult | null {
  const found = magicsAt(state, pos);
  if (!found) return null;
  const update = (current: CompletionResult, at: number, _to: number, ucx: CompletionContext): CompletionResult | null => {
    const now = magicsAt(ucx.state, ucx.pos);
    return now && now.from === found.from && at === found.from ? withMatches({ ...current, options: now.options }, now.typed) : null;
  };
  return withMatches({ from: found.from, options: found.options, filter: false, update }, found.typed);
}

const FILE_LINE_TYPED = /^[ \t]*(--?(?: +[\w./-]*)?)$/;

/** The `-- lib.rs --` lines a `%%package` cell may want next, as one is
 *  typed: the modules it declares and has no file for, then the usual files. */
function packageFileResult(state: EditorState, pos: number): CompletionResult | null {
  const line = state.doc.lineAt(pos);
  if (pos !== line.to) return null;
  const typed = FILE_LINE_TYPED.exec(state.sliceDoc(line.from, pos))?.[1];
  if (!typed) return null;
  const fence = fenceAt(state, pos);
  const text = fence?.getChild("CodeText");
  if (!fence || !text || line.from <= text.from || pos > text.to) return null;
  const code = state.sliceDoc(text.from, text.to);
  const header = cellMagic(code);
  if (header?.packageName === undefined || line.from - text.from < header.body) return null;
  const files = packageFiles(code, header.body);
  const has = new Set(files.map((f) => f.path.replace(/^src\//, "")));
  const modules = files.filter(isRustFile).flatMap((f) =>
    [...code.slice(f.start, f.end).matchAll(/^[ \t]*(?:pub(?:\([^)]*\))? +)?mod +(\w+) *;/gm)].map((m) => {
      const parent = f.path.replace(/^src\//, "").replace(/\.rs$/, "").replace(/\/mod$/, "");
      return parent && !/^(?:lib|main)$|^bin\//.test(parent) ? `${parent}/${m[1]}` : m[1];
    }));
  const wanted = [...modules.filter((m) => !has.has(`${m}/mod.rs`)).map((m) => `${m}.rs`), "lib.rs", "main.rs", "Cargo.toml"];
  const name = typed.replace(/^--? */, "");
  const options = [...new Set(wanted)]
    .filter((path) => !has.has(path) && path.startsWith(name))
    .map((path): Completion => ({ label: `-- ${path} --`, type: "keyword" }));
  return options.length ? { from: pos - typed.length, options, filter: false } : null;
}

export const codeCompletionSource: CompletionSource = async (cx: CompletionContext) => {
  const c = cx.state.facet(codeCompleter);
  if (!c?.enabled()) return null;
  const magics = magicResult(cx.state, cx.pos);
  if (magics) return magics;
  const files = packageFileResult(cx.state, cx.pos);
  if (files) return files;
  const w = wordAt(cx.state, cx.pos);
  const value = !!w && (w.quote || !!w.call?.keyword || (!!w.call && !w.token));
  if (!w || (!cx.explicit && !w.access && !fewFit(w) && !value && w.token.length < 2)) return null;
  // Opened by itself, not by Tab.
  const unasked = !cx.explicit || cx.view?.plugin(completing)?.opened === cx.state.doc;
  const fits = w.python || w.julia || w.r ? readOptions(cx.state, w) : [];
  if (readable(w) && w.token.length < 2) return earlyList(fits ?? takenByR(await fromKernel(c, w, cx.view), w, unasked), w, cx);
  const takes = w.call ? resolveArguments(c, w, cx.state, cx.view) : null;
  const code = codeOnly(cx.state, w.codeFrom, w.codeFrom + w.code.length);
  const named = !w.quote && (w.access || fewFit(w) || w.token.length >= 2 || (cx.explicit && !!w.token));
  const { written, own, calls } = w.key || !named ? { written: [], own: null, calls: undefined } : writtenNames(code, w);
  // The note's own functions (not an attribute's): read while the kernel and server answer.
  const defs = named && !w.access && w.dialect === "python" ? definitionsFor(cx.state, w.fenceFrom) : NO_DEFS;
  // Ask `orchid-cells` in parallel with the kernel/server when filtering variables may be needed.
  const mayFilter = named && !w.access && w.place !== "module" && !!c.analyze;
  const [answer, args, served, theirs] = await Promise.all([
    named && w.place !== "import" && (!fewFit(w) || w.token || w.julia || w.r) ? fromKernel(c, w, cx.view) : null,
    takes,
    named ? fromServer(c, w, cx.state, cx.view) : null,
    mayFilter ? analyzedElsewhere(c, cx.state, w) : null,
  ]);
  if (cx.aborted) return null;
  // Not the other blocks' variables (though the server read them).
  const ownSet = own ?? new Set(Array.from(namesIn(code, w), ([name]) => name));
  const empty = new Set<string>();
  // A module may share its name with another block's variable.
  const strip = (found: KernelNames | null) => (found?.names.length && !found.only && !w.access && w.place !== "module" ? withoutOtherBlocks(found, ownSet, theirs ?? empty) : found);
  const [kernel, server] = [strip(answer), strip(served)];
  // R's arguments and values aren't names, so they lead by themselves.
  const apart = !!w.r && readable(w);
  const values = apart ? (fits ?? takenByR(answer, w, false)) : valueOptions(args, w);
  const keywords = args && (w.token || !unasked || wantsKeyword(args, w)) ? keywordOptions(args, w) : [];
  const names = named ? withoutBareKeywords(pool(written, kernel, w, server, definedIn(code), defs, code, calls, usageFor(cx.state, w), apart ? [] : fits?.map((o) => o.label)), keywords, kernel, server, defs) : [];
  const options = chosenAll(values, keywords, names, w.token, w, cx.state, cx.pos);
  if (!options) return null;
  const from = w.codeFrom + w.start;
  // Typing on in the word filters the same list again.
  const update = (current: CompletionResult, at: number, _to: number, ucx: CompletionContext): CompletionResult | null => {
    const now = wordAt(ucx.state, ucx.pos);
    if (!now || now.quote !== w.quote) return null;
    // Opened early, without the kernel: by the second letter it has its say.
    if (w.place === "module" && w.token.length < 2 && now.token.length >= 2) return null;
    if (!w.token && !now.token && w.call?.keyword && now.call?.keyword === w.call.keyword && now.codeFrom + now.start >= from) {
      const all = chosenAll(values, keywords, names, "", w, ucx.state, ucx.pos);
      return all && withMatches({ ...current, from: now.codeFrom + now.start, options: all }, "");
    }
    if (at !== current.from || now.codeFrom + now.start !== current.from || !now.token.startsWith(w.token)) return null;
    const narrowed = chosenAll(values, keywords, names, now.token, w, ucx.state, ucx.pos);
    return narrowed && withMatches({ ...current, options: narrowed }, now.token);
  };
  return withMatches({ from, options, filter: false, update }, w.token);
};

/** How often the note's earlier blocks write Rust's names, or import Python's modules. */
const usageFor = (state: EditorState, w: Word): ReadonlyMap<string, number> | undefined =>
  w.dialect === "rust"
    ? rustUsage(runningBlocks(state, w.fenceFrom, w))
    : w.place === "module"
      ? (w.r ? rPackages : w.julia ? juliaModules : moduleUses)(runningBlocks(state, w.fenceFrom, w).map((b) => b.code).join("\n"))
      : undefined;

/** The arguments left to `w`'s call that R's kernel says it takes. Opened by
 *  itself, none where any number may come by place. */
function takenByR(found: KernelNames | null, w: Word, unasked: boolean): Completion[] {
  const at = w.r;
  if (at?.kind !== "argument" || !found?.takes || (unasked && !w.token && !at.given.length && found.takes.includes("..."))) return [];
  const left = found.takes.filter((name) => name !== "..." && !at.given.includes(name));
  return left.slice(at.placed).map((name) => {
    const option: Completion = { ...rArgument(name) };
    offered.set(option, { language: "" });
    return option;
  });
}

/** `options`, what fits `w`, until its second letter: then all names join. */
function earlyList(options: Completion[], w: Word, cx: CompletionContext): CompletionResult | null {
  const from = w.codeFrom + w.start;
  const pick = (typed: string, state: EditorState, pos: number) => {
    const found = matching(options, typed, 0, startsAWord);
    return found.length && !done(found, typed, state, pos) ? found : null;
  };
  const found = pick(w.token, cx.state, cx.pos);
  if (!found) return null;
  const update = (current: CompletionResult, at: number, _to: number, ucx: CompletionContext): CompletionResult | null => {
    const now = wordAt(ucx.state, ucx.pos);
    if (!now || !readable(now) || at !== from || now.codeFrom + now.start !== from || now.token.length >= 2) return null;
    const narrowed = pick(now.token, ucx.state, ucx.pos);
    return narrowed && withMatches({ ...current, options: narrowed }, now.token);
  };
  return withMatches({ from, options: found, filter: false, update }, w.token);
}

/** Put `option`, code completion's, in place of the word being typed. */
function take(view: EditorView, option: Completion, w: Word) {
  const [from, to] = [w.codeFrom + w.start, view.state.selection.main.head];
  closeCompletion(view);
  if (typeof option.apply === "function") option.apply(view, option, from, to);
  else {
    const insert = typeof option.apply === "string" ? option.apply : option.label;
    view.dispatch({ changes: { from, to, insert }, selection: { anchor: from + insert.length }, annotations: pickedCompletion.of(option), userEvent: "input.complete" });
  }
}

/** Tab: takes the highlighted completion; in code after a word (or `.`),
 *  opens the list; anywhere else it's left to indent. */
export function tabComplete(view: EditorView): boolean {
  const { main } = view.state.selection;
  const option = selectedCompletion(view.state);
  if (option) {
    if (acceptCompletion(view)) return true;
    // Within CodeMirror's guard: code's word is known, so it's taken now.
    const w = offered.has(option) ? wordAt(view.state, main.head) : null;
    if (w) take(view, option, w);
    else setTimeout(() => acceptCompletion(view), ACCEPT_AGAIN_MS);
    return true;
  }
  const c = view.state.facet(codeCompleter);
  if (!c?.enabled() || !main.empty) return false;
  const w = wordAt(view.state, main.head);
  if (!w || (!w.token && !w.access && !w.call && !fewFit(w))) return false;
  // Nothing to list there: Tab indents.
  if (!w.token && !w.call && readable(w) && readOptions(view.state, w)?.length === 0) return false;
  const own = view.plugin(completing);
  if (own) own.opened = null;
  startCompletion(view);
  return true;
}

/** A parameter as the kernel says it, as written: `*args`, `how="inner"`. */
function paramText(a: KernelArgument): string {
  if (a.kind === "varargs") return `*${a.name}`;
  if (a.kind === "varkw") return `**${a.name}`;
  return a.default !== null ? `${a.name}=${a.default}` : a.name;
}

/** The code block whose code `pos` is in: its language and where that code is; null outside one. */
function codeAt(state: EditorState, pos: number) {
  const fence = fenceAt(state, pos);
  const node = fence?.getChild("CodeText");
  if (!fence || !node || pos < node.from || pos >= node.to) return null;
  const language = languageOf(fence, (a, b) => state.sliceDoc(a, b));
  const body = codeBody(state, node, language, pos);
  return body && pos >= body.from ? { fence, language, from: body.from, code: state.sliceDoc(body.from, body.to) } : null;
}

/** What a code block's call takes: the kernel's answer (Python, once the
 *  cell has run: it knows what the name is), else the language server's,
 *  reading the note's blocks in the language down to this one. */
export const codeSignature: SignatureSource = async (state, open, name, view) => {
  const c = state.facet(codeCompleter);
  const at = c?.enabled() ? codeAt(state, open) : null;
  if (!c || !at) return null;
  const { fence, language, code } = at;
  const asked = isPython(language) && c.arguments ? askArguments(c.arguments, language, name, view?.plugin(completing)) : null;
  if (asked?.found?.length) return { name, params: asked.found.map(paramText) };
  // Both asked at once: the kernel's answer wins when it has one.
  const dialect = dialectOf(language);
  const lead = c.signature ? leadOf(c, state, fence.from, { dialect, language, code }) : "";
  const [args, served] = await Promise.all([
    asked?.answer ?? null,
    c.signature?.(language, lead + code + "\n", lead.length + open + 1 - at.from, name).catch(() => null) ?? null,
  ]);
  if (args?.length) return { name, params: args.map(paramText) };
  if (served) return served;
  // Neither knows it: the note's own `def` or `class`, if a plain name.
  const def = dialect === "python" && !name.includes(".") ? definitionsFor(state, fence.from).get(name) : undefined;
  return def?.params ? { name, params: def.params } : null;
};

/** The docs of the name at `pos` in a code block, from its language server,
 *  reading the note's blocks in the language down to this one. */
export async function codeBlockDocs(c: CodeCompleter, state: EditorState, pos: number, signal?: AbortSignal): ReturnType<Docs> {
  const at = c.docs ? codeAt(state, pos) : null;
  if (!at) return null;
  const { fence, language, code } = at;
  const lead = leadOf(c, state, fence.from, { dialect: dialectOf(language), language, code });
  return c.docs!(language, lead + code + "\n", lead.length + pos - at.from, codeKeywordAt(state, pos), signal);
}
