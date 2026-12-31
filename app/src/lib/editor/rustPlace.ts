// Where in Rust only a few things fit (a `derive`'s brackets, a struct
// literal's fields, a `match`'s arms, a type…): there the list opens before
// a letter is typed, showing those alone. rust-analyzer says what they are;
// here is where they go, and which of its answers are they.
import type * as lsp from "vscode-languageserver-protocol";
import { codeBefore, openBracket, spaces } from "./placeText";

export interface RustPlace {
  kind: "derive" | "attribute" | "lint" | "option" | "field" | "arm" | "use" | "type" | "trait" | "value" | "own";
  /** What's already there: a `derive`'s traits, the patterns a `match` has whole arms for. */
  given: string[];
}

const STRING_OR_COMMENT = /\/\/.*|\/\*[^]*?(?:\*\/|$)|r(#*)"[^]*?(?:"\1|$)|"(?:\\[^]|[^"\\])*(?:"|$)|'(?:\\[^']+|[^'\\\n])'/g;
const blanked = (code: string) => code.replace(STRING_OR_COMMENT, spaces);
/** What can come just before such a place. */
const MAY_LEAD = /(?:[[({<,}>:]|\b(?:impl|dyn|for|use))\s*$/;

const DECLARES = /\b(?:struct|enum|union|trait|impl|mod|fn)\b[^{};=]*$/;
const TYPE_NAME = /(?:^|[^\w:])(?:\w+::)*[A-Z]\w*(?:::<[^{}]*>)?$/;

/** Nothing but names in a pattern's brackets: it takes every value. */
const BINDINGS = String.raw`(?:[\s,&_.]|\b[a-z]\w*\b)*`;
const ALL_BINDINGS = new RegExp(`^${BINDINGS}$`);
const WHOLE_ARM = new RegExp(String.raw`((?:\w+::)*[A-Z]\w*)\s*(?:\(${BINDINGS}\)|\{\})?\s*(?=\||=>)`, "g");

/** The patterns `arms` (a `match`'s so far) already take whole: `A`,
 *  `B(x)`; not `B(1)` or one with an `if`, nor those of a `match` inside. */
function covered(arms: string): string[] {
  for (let was = ""; was !== arms; ) {
    was = arms;
    arms = arms.replace(/\{([^{}]+)\}/g, (_all, inner: string) => (ALL_BINDINGS.test(inner) ? "{}" : "[?]"));
  }
  return Array.from(arms.matchAll(WHOLE_ARM), (m) => m[1]!);
}

const place = (kind: RustPlace["kind"], given: string[] = []): RustPlace => ({ kind, given });

/** The place a word starting at the end of `before` is in, `after` the code
 *  behind the caret; null where anything may go. */
export function rustPlace(before: string, after = ""): RustPlace | null {
  const code = codeBefore(before, MAY_LEAD, blanked);
  if (code === null) return null;
  const last = code.trimEnd().at(-1)!;
  const spaced = /\s$/.test(code);
  const open = openBracket(code);
  const head = code.slice(Math.max(0, open - 400), Math.max(0, open)).trimEnd();
  const bracket = code[open];

  if (bracket === "[" && /#!?$/.test(head)) return last === "[" ? place("attribute") : null;
  const attribute = bracket === "(" ? /#!?\[[^\]]*?(\w+)$/.exec(head)?.[1] : undefined;
  if (attribute) {
    if (last !== "(" && last !== ",") return null;
    if (attribute === "derive") {
      const rest = /^[\w\s,:]*(?=\))/.exec(after)?.[0].replace(/^\w+/, "") ?? "";
      return place("derive", `${code.slice(open + 1)},${rest}`.match(/\w+/g) ?? []);
    }
    if (/^(?:allow|warn|deny|expect|forbid)$/.test(attribute)) return place("lint");
    return /^(?:cfg|cfg_attr|repr)$/.test(attribute) ? place("option") : null;
  }

  if (/\buse\s+$/.test(code) || (bracket === "{" && "{,".includes(last) && /\buse\s[^;]*::$/.test(head))) return place("use");
  if (/(?:^|[;{}\n])\s*(?:unsafe\s+)?impl(?:\s*<[^{};]*>)?\s+$/.test(code)) return place("trait");
  if (/\b(?:impl|dyn)\s+$/.test(code)) return place("trait");
  if (/\bimpl\b[^{};()]*\sfor\s+$/.test(code)) return place("own");
  if (/->\s+$/.test(code) || /\b[A-Z]\w*(?:::)?<$/.test(code) || /\blet\s+(?:mut\s+)?\w+\s*:\s+$/.test(code)) return place("type");
  if (/<(?:[^<>(){};]*,\s*)?[A-Z]\w*\s*:\s+$/.test(code) || /\bwhere\s[^{};]*\b\w+\s*:\s+$/.test(code)) return place("trait");

  const named = /[({,]\s*(?:pub(?:\([^)]*\))?\s+)?(?:mut\s+)?\w+\s*:\s+$/.test(code);
  if (bracket === "(") {
    if (/\bfn\s+\w+(?:\s*<.*>)?$/s.test(head)) return named ? place("type") : null;
    const called = /[\w>]$/.test(head) && !/\b(?:if|while|match|in|return|let|else|fn|struct|enum|pub)$/.test(head) && !DECLARES.test(head);
    return called && (last === "(" || (last === "," && spaced)) ? place("value") : null;
  }
  if (bracket !== "{") return null;
  if (named) {
    if (/\b(?:struct|union)\b[^{};=]*$/.test(head)) return place("type");
    return TYPE_NAME.test(head) && !DECLARES.test(head) ? place("value") : null;
  }
  // Not straight after the `{`: Enter there is for a new line.
  if (!spaced) return null;
  if (/\bmatch\s[^{};]*$/.test(head)) return "{,}".includes(last) ? place("arm", covered(code.slice(open + 1))) : null;
  return "{,".includes(last) && TYPE_NAME.test(head) && !DECLARES.test(head) ? place("field") : null;
}

/** The standard library's derives, and what each needs derived beside it. */
const DERIVES: Record<string, readonly string[]> = {
  Debug: [], Clone: [], Copy: ["Clone"], PartialEq: [], Eq: ["PartialEq"], Hash: [], Default: [],
  PartialOrd: ["PartialEq"], Ord: ["PartialEq", "Eq", "PartialOrd"],
};

/** The traits a `derive` with `given` may still take, by name, and what
 *  taking each writes (`Eq`: `PartialEq, Eq`); with any `others` a crate brings. */
export function derives(given: readonly string[], others: readonly string[] = []): Map<string, string> {
  const left = (names: readonly string[]) => names.filter((name) => !given.includes(name));
  return new Map(left([...new Set([...Object.keys(DERIVES), ...others])]).map((name) => [name, [...left(DERIVES[name] ?? []), name].join(", ")]));
}

/** The lints most often named, best known first. */
const COMMON_LINTS = ["dead_code", "unused_variables", "unused_mut", "unused_imports", "unused_assignments", "unused_must_use", "unreachable_code", "unused", "non_snake_case", "warnings"];

/** Below this a name's score (rust-analyzer's `sortText`, best smallest)
 *  says its type is what's wanted here. */
const FITS_TYPE = "7fffffe0";
/** The same for a pattern: any that beats a name of no interest. */
const FITS_PATTERN = "7ffffff0";

const PATHS = new Set([9, 14]);

/** Of rust-analyzer's `items` (best first) those fitting `at`, and the
 *  `list` to filter by what's typed: only those where nothing else can go.
 *  `code` is the code before, for the types it declares. */
export function fitting(at: RustPlace, items: readonly lsp.CompletionItem[], code: string): { fits: ReadonlySet<lsp.CompletionItem>; list: readonly lsp.CompletionItem[]; only: boolean } {
  const own = (name: string) => new RegExp(String.raw`\b(?:struct|enum|union|type)\s+${name}\b`).test(code);
  const score = (item: lsp.CompletionItem, limit: string) => item.sortText !== undefined && item.sortText < limit;
  const test = (item: lsp.CompletionItem): boolean => {
    const kind = item.kind ?? 0;
    switch (at.kind) {
      case "derive": return kind === 3;
      case "attribute": return kind === 3 && /^\w+(?!\w*::)/.test(item.label) && !/^(?:global_allocator|automatically_derived|diagnostic|rustfmt|clippy|miri|proc_macro\w*)/.test(item.label);
      case "lint": case "option": return !PATHS.has(kind);
      case "field": return kind === 5;
      case "arm": return !at.given.includes(item.label.replace(/[ (].*$/s, "")) && (kind === 6 || kind === 20) && score(item, FITS_PATTERN);
      case "use": return true;
      case "type": return !PATHS.has(kind) && kind !== 8 && kind !== 3;
      case "trait": return kind === 8;
      case "own": return [7, 13, 22].includes(kind) && own(item.label.replace(/\W.*$/s, ""));
      case "value": return [5, 6, 10, 20, 21].includes(kind) && score(item, FITS_TYPE);
    }
  };
  const fits = items.filter(test);
  if (at.kind === "lint") {
    const rank = (item: lsp.CompletionItem) => (COMMON_LINTS.indexOf(item.label) + 1 || COMMON_LINTS.length + 1);
    fits.sort((a, b) => rank(a) - rank(b));
  }
  const alone = !["type", "trait", "own", "value"].includes(at.kind);
  const only = alone && fits.length > 0;
  return { fits: new Set(fits), list: only ? fits : items, only };
}
