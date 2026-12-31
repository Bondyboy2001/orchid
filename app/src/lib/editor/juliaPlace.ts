// Where in Julia only a few names fit (after `::`, `@`, `using`, in `throw(`,
// a call's keywords after its `;`…): there the list opens before a letter is
// typed. LanguageServer.jl answers nothing in most of them, so what fits is
// read from the code: Julia's own names, the note's types, macros and
// functions, and what the modules it uses bring.
import { closing, codeBefore, counted, type Fit, listedModules, mostUsed, openBracket, spaces } from "./placeText";
import { splitTop } from "./signatureLine";

export interface JuliaPlace {
  kind: "type" | "super" | "throw" | "macro" | "module" | "member" | "keyword" | "value";
  /** What the same brackets or line already name, or can't. */
  given: readonly string[];
  /** The module a `member` is from, or the function a `keyword` or `value` is for. */
  of: string;
  /** The keyword a `value` is for. */
  keyword: string;
  /** Right after the `(`, where most calls take something else first. */
  first: boolean;
}

// A `'` after a name or a bracket is a transpose, not a character's quote.
const STRING_OR_COMMENT = /#=[^]*?(?:=#|$)|#.*|"""[^]*?(?:"""|$)|"(?:\\[^]|[^"\\])*(?:"|$)|`[^`]*(?:`|$)|(?<![\w)\]}.'])'(?:\\[^'\n]+|[^'\\\n])'/g;
const blanked = (code: string) => code.replace(STRING_OR_COMMENT, spaces).replaceAll("'", " ");

/** What can come just before such a place. */
const MAY_LEAD = /(?:::|<:|[@({,;=]|:[ \t]|\b(?:isa|using|import|test_throws))[ \t\n]*$/;
const NAME = String.raw`[A-Za-z_][\w!]*`;
/** `Vector{`, `Dict{String, `: where a type's own types go. */
const PARAMETRIC = /(?:^|[^\w!])[A-Z]\w*$/;

/** The place a word starting at the end of `before` is in; null where
 *  anything may go. */
export function juliaPlace(before: string): JuliaPlace | null {
  const code = codeBefore(before, MAY_LEAD, blanked);
  if (code === null) return null;
  const line = code.slice(code.lastIndexOf("\n") + 1);
  const place = (kind: JuliaPlace["kind"], given: string[] = [], of = "", keyword = ""): JuliaPlace => ({ kind, given, of, keyword, first: false });
  if (/(?:^|[^\w!.@])@$/.test(line)) return place("macro");
  if (/^\s*(?:using|import)\s+(?:[\w.]+\s*,\s+)*$/.test(line)) return place("module", line.match(/[\w.]+/g)!.slice(1));
  const member = /^\s*(?:using|import)\s+([\w.]+)\s*:\s+((?:@?[\w!]+\s*,\s+)*)$/.exec(line);
  if (member) return place("member", member[2]!.match(/@?[\w!]+/g) ?? [], member[1]);
  if (/<:\s*$/.test(code)) {
    const own = /\b(?:struct|abstract\s+type)\s+(\w+)(?:\{[^{}]*\})?\s*<:\s*$/.exec(line)?.[1];
    return place("super", own ? [own] : []);
  }
  if (/::$/.test(code) || /\bisa\s+$/.test(line)) return place("type");
  if (/(?:^|[^\w!.])@test_throws\s+$/.test(line)) return place("throw");

  const open = openBracket(code);
  if (open < 0) return null;
  const head = code.slice(Math.max(0, open - 200), open);
  const inside = code.slice(open + 1);
  if (code[open] === "{") return PARAMETRIC.test(head) && (/^\s*$/.test(inside) || /,\s+$/.test(inside)) ? place("type") : null;
  if (code[open] !== "(") return null;
  const of = new RegExp(`(?:^|[^\\w!.@])((?:\\w+\\.)*${NAME})$`).exec(head)?.[1];
  // Not where a function is being written.
  if (!of || /\b(?:function|macro)\s+[\w.!]+$/.test(head)) return null;
  if (of === "throw") return inside.trim() ? null : place("throw");
  if (!inside) return { ...place("keyword", [], of), first: true };
  const parts = splitTop(inside.replace(/;/g, ","));
  const last = parts.pop()!;
  const keyword = /^\s*(\w+)\s*=\s*$/.exec(last)?.[1];
  if (keyword) return place("value", [], of, keyword);
  // Straight after a comma nothing opens: Enter there is for a new line.
  const fresh = !last.trim() && /[;,]\s+$/.test(inside);
  // After a `;`, or once one is given by name.
  if (!fresh || (atSemicolon(inside).length < 2 && !/^\s*\w+\s*=(?!=)/.test(parts.at(-1) ?? ""))) return null;
  return place("keyword", parts.map((part) => /^\s*(\w+)/.exec(part)?.[1] ?? "").filter(Boolean), of);
}

/** A call's brackets before and after the `;` that's outside its own. */
function atSemicolon(inside: string): string[] {
  return splitTop(inside.replaceAll(",", "\u0001").replaceAll(";", ",")).map((part) => part.replaceAll("\u0001", ","));
}

const words = (text: string) => text.split(" ");
/** Julia's own names, the most written first. */
const TYPES = words(
  "Int Float64 String Bool Vector Matrix Dict Tuple Any Nothing Symbol Function Char Number Real Integer AbstractString Array Set NamedTuple Union "
  + "AbstractVector AbstractMatrix AbstractArray Type Int64 Int32 Int8 Int16 Int128 UInt8 UInt16 UInt32 UInt64 UInt128 UInt Float32 Float16 BigInt BigFloat "
  + "Complex ComplexF64 Rational Missing Pair AbstractFloat Signed Unsigned AbstractDict AbstractSet AbstractRange UnitRange StepRange Ref IO IOBuffer Regex RegexMatch "
  + "BitVector BitMatrix SubString SubArray Some Val Module Expr Method DataType Task Channel VersionNumber CartesianIndex AbstractChar AbstractUnitRange AbstractVecOrMat VecOrMat Ptr Cmd NTuple Vararg Exception",
);
const ABSTRACT = words(
  "Number Real Integer AbstractFloat AbstractString AbstractArray AbstractVector AbstractMatrix AbstractDict AbstractSet AbstractRange AbstractChar "
  + "Signed Unsigned Exception Function IO Any AbstractUnitRange OrdinalRange AbstractIrrational AbstractChannel AbstractDisplay",
);
const EXCEPTIONS = words(
  "ArgumentError ErrorException BoundsError DomainError KeyError DimensionMismatch MethodError TypeError UndefVarError DivideError OverflowError InexactError "
  + "AssertionError EOFError SystemError StackOverflowError OutOfMemoryError InterruptException UndefRefError UndefKeywordError LoadError InitError StringIndexError "
  + "FieldError TaskFailedException CompositeException CapturedException InvalidStateException ProcessFailedException MissingException CanonicalIndexError ReadOnlyMemoryError Exception",
);
const KNOWN_EXCEPTIONS = new Set(EXCEPTIONS);
const MACROS = words(
  "time show assert info warn error elapsed allocated inbounds views view simd sync async kwdef enum eval macroexpand debug inline noinline doc "
  + "timed timev allocations boundscheck atomic fastmath generated static something coalesce isdefined deprecate evalpoly lock label goto main ccall threadcall showtime "
  + "invoke invokelatest specialize nospecialize NamedTuple __DIR__ __FILE__ __LINE__ __MODULE__",
);
const MODULES = words(
  "Statistics LinearAlgebra Random Dates Printf Test Pkg DelimitedFiles SparseArrays Distributed InteractiveUtils Logging Markdown Unicode Serialization "
  + "Sockets TOML UUIDs Base64 SHA Profile REPL Downloads Mmap SharedArrays FileWatching Libdl LibGit2 Tar Artifacts CRC32c Future StyledStrings Base",
);
/** What the common modules bring that's used by name. */
const MEMBERS: Record<string, readonly string[]> = {
  Base: words("show + - * / == < isless length getindex setindex! iterate size eltype convert promote_rule hash copy similar push! pop! append! firstindex lastindex zero one abs print string isequal keys values in"),
  Statistics: words("mean median std var cor cov quantile middle mean! median! quantile! stdm varm"),
  LinearAlgebra: words(
    "dot norm det tr I inv transpose cross rank eigen eigvals eigvecs svd qr lu cholesky diag diagm normalize normalize! mul! ldiv! nullspace pinv kron triu tril cond opnorm issymmetric ishermitian isposdef "
    + "Diagonal Symmetric Hermitian UpperTriangular LowerTriangular Tridiagonal SymTridiagonal Bidiagonal Adjoint Transpose UniformScaling",
  ),
  Random: words("seed! shuffle shuffle! randperm randstring rand! randn! randexp randsubseq randcycle bitrand default_rng AbstractRNG MersenneTwister Xoshiro RandomDevice"),
  Dates: words("Date DateTime Time now today Day Month Year Week Hour Minute Second Millisecond year month day hour minute second dayofweek dayname monthname format firstdayofmonth lastdayofmonth DateFormat Period"),
  Printf: words("@printf @sprintf Format format"),
  Test: words("@test @testset @test_throws @test_broken @test_skip @test_logs @test_nowarn @test_warn @test_deprecated @inferred"),
  DelimitedFiles: words("readdlm writedlm"),
  BenchmarkTools: words("@btime @benchmark @belapsed @benchmarkable"),
  InteractiveUtils: words("@which @code_warntype @code_typed @code_lowered @code_llvm @code_native @edit @less methodswith subtypes supertypes varinfo versioninfo"),
};
/** The types those modules bring to annotate or extend. */
const MODULE_TYPES: Record<string, readonly string[]> = {
  Dates: words("Date DateTime Time Period"),
  LinearAlgebra: words("Diagonal Symmetric Hermitian UpperTriangular LowerTriangular"),
  Random: ["AbstractRNG"],
  DataFrames: ["DataFrame", "DataFrameRow", "GroupedDataFrame"],
};
const SORT = "by rev lt alg order";
/** The keywords of Julia's own functions that have them. */
const KEYWORDS: Record<string, string> = {
  sort: `${SORT} dims`, "sort!": `${SORT} dims`, sortperm: `${SORT} dims`, partialsort: "by rev lt order", issorted: "by rev lt order", searchsortedfirst: "by rev lt", searchsorted: "by rev lt", searchsortedlast: "by rev lt",
  round: "digits sigdigits base", floor: "digits sigdigits base", ceil: "digits sigdigits base", trunc: "digits sigdigits base",
  split: "limit keepempty", rsplit: "limit keepempty", parse: "base", string: "base pad", digits: "base pad", replace: "count",
  sum: "dims init", prod: "dims init", maximum: "dims init", minimum: "dims init", any: "dims", all: "dims", count: "dims init", extrema: "dims init", findmax: "dims", findmin: "dims", argmax: "dims", argmin: "dims",
  reduce: "dims init", mapreduce: "dims init", foldl: "init", foldr: "init", accumulate: "dims init", cumsum: "dims", cumprod: "dims", cat: "dims", reverse: "dims", unique: "dims", eachslice: "dims drop", mapslices: "dims",
  mean: "dims", median: "dims", std: "corrected mean dims", var: "corrected mean dims", cov: "corrected dims", quantile: "sorted alpha beta",
  isapprox: "atol rtol nans norm", range: "start stop length step", open: "read write create truncate append lock", eachline: "keep", readline: "keep", readlines: "keep",
  printstyled: "bold italic underline blink reverse hidden color", rm: "force recursive", cp: "force follow_symlinks", mv: "force", mkpath: "mode", readdir: "join sort", walkdir: "topdown follow_symlinks onerror", run: "wait",
  svd: "full alg", eigen: "permute scale sortby", dropdims: "dims",
};
const TRUE_OR_FALSE = new Set(words("rev keepempty corrected sorted nans read write create truncate append lock keep bold italic underline blink reverse hidden force recursive follow_symlinks join sort topdown wait full permute scale drop"));

interface Definitions {
  /** Types written, with what each is a kind of, and whether it's abstract. */
  types: Map<string, { parent: string; abstract: boolean }>;
  macros: string[];
  modules: Set<string>;
}

function definitionsIn(code: string): Definitions {
  const types: Definitions["types"] = new Map();
  for (const m of code.matchAll(/^[ \t]*(?:@[\w.]+[ \t]+)*(mutable[ \t]+struct|struct|abstract[ \t]+type|primitive[ \t]+type)[ \t]+(\w+)(?:\{[^\n]*?\})?(?:[ \t]*<:[ \t]*([\w.]+))?/gm)) {
    types.set(m[2]!, { parent: m[3]?.split(".").pop() ?? "", abstract: m[1]!.startsWith("abstract") });
  }
  for (const m of code.matchAll(/^[ \t]*@enum[ \t]+(\w+)/gm)) types.set(m[1]!, { parent: "Enum", abstract: false });
  const macros = Array.from(code.matchAll(/^[ \t]*macro[ \t]+([\w!]+)/gm), (m) => m[1]!);
  return { types, macros, modules: new Set(juliaModules(code).keys()) };
}

/** The modules `code` brings in, as often as it does. */
export function juliaModules(code: string): Map<string, number> {
  const lines = code.matchAll(/^[ \t]*(?:using|import)[ \t]+([\w., \t]+)/gm);
  return counted(Array.from(lines, (m) => listedModules(m[1]!)).flat());
}

/** What follows the brackets of `area(r) = …`. */
const DEFINES = /^\)\s*(?:::[^\n=]+?)?\s*(?:where\b[^\n=]*)?=(?!=)/;

/** The keywords the note's own `name` takes, each with whether it's true or
 *  false; those of a `@kwdef` struct are its fields. */
function ownKeywords(code: string, name: string): { found: Map<string, boolean>; fields: boolean } {
  const found = new Map<string, boolean>();
  const escaped = name.replace(/[.!]/g, "\\$&");
  const take = (part: string) => {
    const m = /^\s*(\w+)\s*(?:::\s*([^=]+?))?\s*(?:=(?!=)\s*([^]*))?$/.exec(part);
    if (m) found.set(m[1]!, m[2] === "Bool" || /^(?:true|false)\s*$/.test(m[3] ?? ""));
  };
  for (const m of code.matchAll(new RegExp(`^[ \\t]*(?:@[\\w.]+[ \\t]+)*(function[ \\t]+)?${escaped}(?:\\{[^\\n(]*\\})?\\(`, "gm"))) {
    const from = m.index + m[0].length;
    const end = closing(code, from);
    // `area(1; exact=true)` alone is a call.
    if (end < 0 || (!m[1] && !DEFINES.test(code.slice(end, end + 300)))) continue;
    const keywords = atSemicolon(code.slice(from, end)).slice(1).join(" ");
    if (keywords) splitTop(keywords).forEach(take);
  }
  const fields = new RegExp(`@kwdef[ \\t]+(?:mutable[ \\t]+)?struct[ \\t]+${escaped}\\b[^\\n]*\\n([^]*?)\\n[ \\t]*end\\b`).exec(code)?.[1];
  if (fields) for (const line of fields.split("\n")) take(line);
  return { found, fields: fields !== undefined };
}

/** What fits `place`, likeliest first; `source` is the note's code. */
export function juliaFits(place: JuliaPlace, source: string): Fit[] {
  const code = blanked(source);
  const named = (names: readonly string[], type: Fit["type"]): Fit[] =>
    [...new Set(names)].filter((name) => !place.given.includes(name)).map((label) => ({ label, type }));
  if (place.kind === "keyword" || place.kind === "value") {
    const { found, fields } = ownKeywords(code, place.of);
    const listed = found.size || fields ? [] : words(KEYWORDS[place.of.split(".").pop()!] ?? "").filter(Boolean);
    if (place.kind === "value") {
      const yesOrNo = found.get(place.keyword) || (listed.includes(place.keyword) && TRUE_OR_FALSE.has(place.keyword));
      return yesOrNo ? named(["true", "false"], "constant") : [];
    }
    // Only a `@kwdef` struct takes nothing else.
    if (place.first && !fields) return [];
    return named([...found.keys(), ...listed], "property").map((fit) => ({ ...fit, label: `${fit.label}=` }));
  }
  const { types, macros, modules } = definitionsIn(code);
  const raises = (name: string, depth = 0): boolean => KNOWN_EXCEPTIONS.has(name) || (depth < 20 && types.has(name) && raises(types.get(name)!.parent, depth + 1));
  const own = [...types.keys()].reverse();
  const from = (table: Record<string, readonly string[]>) => [...modules].flatMap((name) => table[name] ?? []);
  /** The names written where `pattern` finds them, as often as they are. */
  const written = (pattern: RegExp) => counted(Array.from(code.matchAll(pattern), (m) => m[1]!));
  switch (place.kind) {
    case "module":
      return named([...modules, ...MODULES], "namespace");
    case "member":
      return named(MEMBERS[place.of] ?? [], "function").map((fit) => (/^[A-Z]/.test(fit.label) ? { ...fit, type: "class" as const } : fit));
    case "macro": {
      const uses = written(/(?<![\w!.@])@([A-Za-z_]\w*!?)/g);
      const brought = from(MEMBERS).filter((name) => name.startsWith("@")).map((name) => name.slice(1));
      return named(mostUsed([...macros.reverse(), ...brought, ...MACROS, ...uses.keys()], uses), "function");
    }
    case "throw":
      return named([...own.filter((name) => raises(name) && !types.get(name)!.abstract), ...EXCEPTIONS], "class");
    case "super":
      return named([...own.filter((name) => types.get(name)!.abstract), ...ABSTRACT, ...written(/<:\s*([A-Z]\w*)/g).keys()], "class");
    default: {
      // Those the note annotates with most.
      const uses = written(/(?:::|\bisa\s+|[A-Z]\w*\{(?:[\w.]+,\s*)*)([A-Z]\w*)/g);
      const names = [...own.filter((name) => !raises(name)), ...from(MODULE_TYPES), ...TYPES, ...uses.keys(), ...own.filter((name) => raises(name)), ...EXCEPTIONS];
      return named(mostUsed(names, uses), "class");
    }
  }
}
