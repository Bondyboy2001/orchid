// Where in Python only a few names fit (after `except`, `@`, an annotation's
// `:`, a class's bases…): there the list opens before a letter is typed.
// The language server offers every name in all of them, so what fits is read
// from the code: Python's own exceptions and types, the classes the note
// writes and the names it imports.
import { codeBefore, counted, type Fit, listedModules, mostUsed, openBracket, spaces } from "./placeText";

export interface PythonPlace {
  kind: "except" | "raise" | "decorator" | "type" | "check" | "base";
  /** Right in a class's body: its methods' decorators fit. */
  inClass: boolean;
  /** What the same brackets already name, or can't. */
  given: readonly string[];
}

/** Where a Python `from module import a, b as c, ` takes its next name. */
export const FROM_IMPORT = /^\s*from\s+\.*[\p{L}_][\p{L}\p{N}_.]*\s+import\s+\(?\s*(?:[\p{L}_][\p{L}\p{N}_]*(?:\s+as\s+[\p{L}_][\p{L}\p{N}_]*)?\s*,\s*)*$/u;
/** Where an `import` or `from` line takes a module's name. */
export const MODULE_HERE = /^\s*(?:from\s+\.*|import\s+(?:[\p{L}_][\p{L}\p{N}_.]*(?:\s+as\s+[\p{L}_][\p{L}\p{N}_]*)?\s*,\s*)*)$/u;
/** `from module `: only `import` comes next. */
export const IMPORT_NEXT = /^\s*from\s+(?:\.+|\.*[\p{L}_][\p{L}\p{N}_.]*)\s+$/u;

const STRING_OR_COMMENT = /#.*|("""|''')[^]*?(?:\1|$)|"(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?/g;
/** `code` with its strings and comments blanked. */
export const blanked = (code: string) => code.replace(STRING_OR_COMMENT, spaces);

/** What can come just before such a place. */
const MAY_LEAD = /(?:[@:[(,>]|\b(?:except\*?|raise))[ \t\n]*$/;
/** These take types in their `[]`. */
const GENERIC = /\b(?:list|dict|set|tuple|frozenset|type|Optional|Union|Sequence|Iterable|Iterator|Mapping|Callable|Generator)$/;
/** A line's `name: ` with no annotation after it. */
const NOT_ANNOTATED = /^\s*(?:else|try|finally|except|lambda)\b/;

/** Whether the line `code` ends in is directly in a class's body. */
function inClassBody(code: string): boolean {
  let end = code.lastIndexOf("\n");
  const indent = code.slice(end + 1).search(/[^ \t]|$/);
  while (indent && end > 0) {
    const from = code.lastIndexOf("\n", end - 1) + 1;
    const line = code.slice(from, end);
    const at = line.search(/\S/);
    // Not the `)` closing a call or the bases over several lines.
    if (at >= 0 && at < indent && !/[)\]}]/.test(line[at]!)) return /^\s*class\b/.test(line);
    end = from - 1;
  }
  return false;
}

/** The place a word starting at the end of `before` is in; null where
 *  anything may go. */
export function pythonPlace(before: string): PythonPlace | null {
  const code = codeBefore(before, MAY_LEAD, blanked);
  if (code === null) return null;
  const line = code.slice(code.lastIndexOf("\n") + 1);
  const place = (kind: PythonPlace["kind"], given: string[] = []): PythonPlace => ({ kind, given, inClass: kind === "decorator" && inClassBody(before) });
  if (/^\s*@$/.test(line)) return place("decorator");
  if (/^\s*raise\s+$/.test(line)) return place("raise");
  if (/^\s*except\*?\s+$/.test(line)) return place("except");

  const open = openBracket(code);
  const head = code.slice(Math.max(0, open - 400), Math.max(0, open)).trimEnd();
  if (open < 0) return /^\s*[A-Za-z_][\w.]*\s*:\s+$/.test(line) && !NOT_ANNOTATED.test(line) ? place("type") : /^\s*(?:async\s+)?def\b.*\)\s*->\s+$/.test(line) || /^\s*\)\s*->\s+$/.test(line) ? place("type") : null;
  const inside = code.slice(open + 1);
  // Straight after a comma nothing opens: Enter there is for a new line.
  const next = /^\s*$/.test(inside) || /,\s+$/.test(inside);
  if (code[open] === "[") return next && GENERIC.test(head) ? place("type") : null;
  if (code[open] !== "(") return null;
  if (/\bdef\s+\w+(?:\s*\[[^\]]*\])?$/.test(head)) return /(?:^|,)\s*\*{0,2}\w+\s*:\s+$/.test(inside) ? place("type") : null;
  if (!next) return null;
  const given = inside.match(/[\w.]+/g) ?? [];
  if (/\bexcept\*?$/.test(head)) return place("except", given);
  // Nor is a class its own base.
  const self = /\bclass\s+(\w+)(?:\s*\[[^\]]*\])?$/.exec(head)?.[1];
  if (self) return place("base", [self, ...given]);
  // `isinstance(x, ` and in its `(int, `.
  if (/(?<![\w.])(?:isinstance|issubclass)$/.test(head)) return inside.trim() ? place("check") : null;
  if (/(?<![\w.])(?:isinstance|issubclass)\s*\([^()]+,$/.test(head)) return place("check", given);
  return null;
}

/** Python's exceptions, those caught and raised most first. */
const EXCEPTIONS = (
  "ValueError TypeError KeyError IndexError AttributeError FileNotFoundError ZeroDivisionError RuntimeError NotImplementedError "
  + "Exception StopIteration OSError ImportError ModuleNotFoundError NameError PermissionError TimeoutError AssertionError "
  + "KeyboardInterrupt ConnectionError OverflowError ArithmeticError LookupError UnicodeDecodeError UnicodeEncodeError UnicodeError "
  + "FileExistsError IsADirectoryError NotADirectoryError EOFError MemoryError RecursionError SyntaxError IndentationError SystemExit "
  + "FloatingPointError BufferError ConnectionRefusedError ConnectionResetError ConnectionAbortedError BrokenPipeError InterruptedError "
  + "ProcessLookupError ChildProcessError BlockingIOError ReferenceError SystemError UnboundLocalError GeneratorExit "
  + "StopAsyncIteration ExceptionGroup BaseException Warning UserWarning DeprecationWarning RuntimeWarning FutureWarning"
).split(" ");
const KNOWN_EXCEPTIONS = new Set(EXCEPTIONS);
const EXCEPTION_NAME = /(?:Error|Exception|Warning|Interrupt|Timeout)$/;
const TYPES = "str int float bool list dict tuple set None bytes object complex frozenset type".split(" ");
/** The types a module is mostly imported for. */
const MODULE_TYPES: Record<string, readonly string[]> = { pandas: ["DataFrame", "Series"], polars: ["DataFrame", "Series", "LazyFrame"], numpy: ["ndarray"], torch: ["Tensor"], "torch.nn": ["Module"] };
/** The decorators in the standard library's modules, and well-known ones. */
const MODULE_DECORATORS: Record<string, readonly string[]> = {
  dataclasses: ["dataclass"],
  functools: ["cache", "lru_cache", "wraps", "cached_property", "total_ordering", "singledispatch"],
  contextlib: ["contextmanager", "asynccontextmanager"],
  abc: ["abstractmethod"],
  typing: ["overload", "override", "final", "runtime_checkable"],
  atexit: ["register"],
  numba: ["njit", "jit"],
  pytest: ["fixture"],
};
/** Those only a class's method takes. */
const METHOD_DECORATORS = new Set(["abstractmethod", "cached_property", "override"]);

const MODULE_EXCEPTIONS: Record<string, readonly string[]> = {
  subprocess: ["CalledProcessError", "TimeoutExpired"], json: ["JSONDecodeError"], sqlite3: ["Error"], httpx: ["HTTPError"], requests: ["RequestException"],
  "urllib.error": ["URLError", "HTTPError"],
};
const MODULE_BASES: Record<string, readonly string[]> = { "torch.nn": ["Module"], unittest: ["TestCase"], enum: ["Enum", "StrEnum", "IntEnum"], abc: ["ABC"] };

/** Where each kind's names are written: a list of them, or one. */
const WRITTEN: Record<PythonPlace["kind"], RegExp> = {
  except: /^[ \t]*except\*?[ \t]*([^\n:]*?)(?=[ \t]+as\b|:)/gm,
  raise: /^[ \t]*raise[ \t]+([\w.]+)/gm,
  decorator: /^[ \t]*@([\w.]+)/gm,
  base: /^[ \t]*class[ \t]+\w+[ \t]*\(([^)=\n]*)\)/gm,
  type: /(?<=\w[ \t]*:|->)[ \t]*((?:[\w.]|\[|, )+)/g,
  check: /\b(?:isinstance|issubclass)\([^,\n]*,[ \t]*\(?([\w., ]+)/g,
};
/** `import urllib.error` goes by `urllib`. */
const wasModule = (modules: ReadonlyMap<string, string>, name: string) => [...modules.keys()].some((module) => name.startsWith(module + "."));

interface Names {
  /** Classes written, with their bases. */
  classes: Map<string, readonly string[]>;
  /** Names `from … import`ed, with their modules. */
  imported: Map<string, string>;
  /** Modules `import`ed, by the name they go by. */
  modules: Map<string, string>;
  /** Functions with one inside, which a decorator is. */
  wrappers: string[];
}

function namesIn(code: string): Names {
  const classes = new Map<string, readonly string[]>();
  for (const m of code.matchAll(/^[ \t]*class[ \t]+(\w+)(?:\[[^\]\n]*\])?[ \t]*(?:\(([^)]*)\))?[ \t]*:/gm)) {
    classes.set(m[1]!, (m[2] ?? "").split(",").map((base) => base.trim().split(".").pop()!.replace(/\[.*/s, "")).filter(Boolean));
  }
  const imported = new Map<string, string>();
  for (const m of code.matchAll(/^[ \t]*from[ \t]+([\w.]+)[ \t]+import[ \t]+(\([^)]*\)|[^\n]*)/gm)) {
    for (const part of m[2]!.replace(/[()]/g, "").split(",")) {
      const name = /(\w+)\s*$/.exec(part)?.[1];
      if (name) imported.set(name, m[1]!);
    }
  }
  const modules = new Map<string, string>();
  for (const m of code.matchAll(/^[ \t]*import[ \t]+([^\n]+)/gm)) {
    for (const part of m[1]!.split(",")) {
      const [, module, as] = /^\s*([\w.]+)(?:\s+as\s+(\w+))?\s*$/.exec(part) ?? [];
      if (module) modules.set(as ?? module, module);
    }
  }
  const wrappers: string[] = [];
  let def: string | null = null;
  for (const line of code.split("\n")) {
    const m = /^([ \t]*)(?:async[ \t]+)?def[ \t]+(\w+)/.exec(line);
    if (m && !m[1]) def = m[2]!;
    else if (/^[^\s)\]}]/.test(line)) def = null;
    else if (m && def) {
      wrappers.push(def);
      def = null;
    }
  }
  // `from torch import nn` may bring a module too.
  for (const [name, module] of imported) if (!modules.has(name)) modules.set(name, `${module}.${name}`);
  return { classes, imported, modules, wrappers };
}

/** A class by convention: `DataFrame`, not `MAX_SIZE` or `T`. */
const isClassName = (name: string) => /^[A-Z]\w*[a-z]/.test(name);

/** What fits `place`, likeliest first; `source` is the note's code. */
export function pythonFits(place: PythonPlace, source: string): Fit[] {
  const code = blanked(source);
  const { classes, imported, modules, wrappers } = namesIn(code);
  const raises = (name: string, seen = new Set<string>()): boolean =>
    KNOWN_EXCEPTIONS.has(name) || (seen.has(name) || !classes.has(name) ? EXCEPTION_NAME.test(name) && !classes.has(name) : classes.get(name)!.some((base) => raises(base, seen.add(name))));
  const own = [...classes.keys()].reverse();
  const brought = [...imported.keys()].filter(isClassName);
  const from = (table: Record<string, readonly string[]>) => Array.from(modules, ([as, module]) => (table[module] ?? []).map((name) => `${as}.${name}`)).flat();
  // Those already written in such a place (`torch.Tensor`), most written first.
  const uses = counted(Array.from(code.matchAll(WRITTEN[place.kind]), (m) => m[1]!.match(/[A-Za-z_][\w.]*\w/g) ?? []).flat());
  const root = (name: string) => name.split(".", 1)[0]!;
  const written = [...uses.keys()].filter((name) => name.includes(".") && (modules.has(root(name)) || wasModule(modules, name)));
  let names: string[];
  switch (place.kind) {
    case "except":
    case "raise":
      names = mostUsed([...[...own, ...brought].filter((name) => raises(name)), ...written, ...EXCEPTIONS.slice(0, 3), ...from(MODULE_EXCEPTIONS), ...EXCEPTIONS], uses);
      break;
    case "decorator": {
      const known = [...[...imported].filter(([name, module]) => MODULE_DECORATORS[module]?.includes(name)).map(([name]) => name), ...from(MODULE_DECORATORS)];
      names = [...(place.inClass ? ["property", "staticmethod", "classmethod"] : wrappers.reverse()), ...known.filter((name) => place.inClass || !METHOD_DECORATORS.has(name.split(".").pop()!)), ...written];
      break;
    }
    case "base":
      names = [...mostUsed([...own, ...brought, ...written, ...from(MODULE_BASES)], uses), ...EXCEPTIONS.filter((name) => name.endsWith("Error") || name === "Exception").sort((a, b) => Number(b === "Exception") - Number(a === "Exception"))];
      break;
    default: {
      const types = [...own, ...brought].filter((name) => !raises(name));
      names = mostUsed([...types, ...written, ...from(MODULE_TYPES), ...TYPES.filter((name) => place.kind === "type" || name !== "None")], uses);
      // What's caught is often told apart by its class.
      if (place.kind === "check") names.push(...own.filter((name) => raises(name)), ...EXCEPTIONS);
    }
  }
  const typeOf = (name: string) => (place.kind === "decorator" ? "function" : name === "None" ? "keyword" : "class");
  return [...new Set(names)].filter((name) => !place.given.includes(name)).map((label) => ({ label, type: typeOf(label) }));
}

/** The modules `code` imports, as often as it does. */
export function moduleUses(code: string): Map<string, number> {
  const lines = code.matchAll(/^[ \t]*(?:from[ \t]+(\w+)|import[ \t]+([^\n#]+))/gm);
  return counted(Array.from(lines, (m) => (m[1] ? [m[1]] : listedModules(m[2]!))).flat());
}
