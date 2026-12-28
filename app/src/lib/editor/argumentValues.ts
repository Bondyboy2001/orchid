import type { KernelArgument } from "@orchid/shared/gen/KernelArgument";
import { signatureFields } from "../wasm/textWasm";
import { splitTop } from "./signatureLine";

interface ParameterContext {
  callee: string | null;
  method: string;
  allParams?: readonly string[];
  defaultVal?: string | null;
}

const PYTHON_NAME = /^[\p{L}_][\p{L}\p{N}_]*$/u;

const CODEC_METHODS = new Set([
  "open",
  "read_text",
  "write_text",
  "encode",
  "decode",
  "TextIOWrapper",
  "IncrementalDecoder",
  "IncrementalEncoder",
  "StreamReader",
  "StreamWriter",
  "reconfigure",
  "run",
  "Popen",
  "check_output",
  "getoutput",
]);

const KNOWN_ENCODINGS = ['"utf-8"', '"utf-8-sig"', '"ascii"', '"latin-1"', '"cp1252"', '"utf-16"', '"utf-32"'] as const;
const KNOWN_ERRORS = ['"strict"', '"ignore"', '"replace"', '"backslashreplace"', '"xmlcharrefreplace"', '"namereplace"', '"surrogateescape"'] as const;
const KNOWN_NEWLINES = ['""', '"\\n"', '"\\r\\n"', '"\\r"', "None"] as const;
const KNOWN_LINE_TERMINATORS = ['"\\n"', '"\\r\\n"'] as const;
const KNOWN_TARFILE_MODES = ['"r"', '"r:gz"', '"r:bz2"', '"r:xz"', '"w"', '"w:gz"', '"w:bz2"', '"w:xz"', '"a"', '"x"'] as const;
const KNOWN_ZIP_MODES = ['"r"', '"w"', '"a"', '"x"'] as const;
const KNOWN_OPEN_MODES = ['"r"', '"w"', '"a"', '"x"', '"rb"', '"wb"', '"ab"', '"r+"', '"w+"'] as const;
const KNOWN_BYTEORDERS = ['"big"', '"little"'] as const;
const KNOWN_COMPRESSIONS = ['"infer"', '"gzip"', '"bz2"', '"zip"', '"xz"', '"zstd"', "None"] as const;
const KNOWN_LINESTYLES = ['"-"', '"--"', '"-."', '":"', '"none"'] as const;
const KNOWN_HTTP_METHODS = ['"GET"', '"POST"', '"PUT"', '"PATCH"', '"DELETE"', '"HEAD"', '"OPTIONS"'] as const;
const KNOWN_DIGESTS = ['"sha256"', '"sha512"', '"sha1"', '"md5"', '"blake2b"'] as const;
const KNOWN_LOG_LEVELS = ['"DEBUG"', '"INFO"', '"WARNING"', '"ERROR"', '"CRITICAL"'] as const;

function findTopLevelChar(text: string, target: string): number {
  let depth = 0;
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if ((ch === ")" || ch === "]" || ch === "}") && depth > 0) depth--;
    else if (ch === target && depth === 0) return i;
  }
  return -1;
}

function splitTopLevel(text: string, sep: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote = "";
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if ((ch === ")" || ch === "]" || ch === "}") && depth > 0) depth--;
    else if (ch === sep && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

const ESCAPES: Record<string, string> = { n: "\n", r: "\r", t: "\t" };

/** Parse a single-line Python string literal into a JSON double-quoted string; null if not one. */
function normalizeStringLiteral(text: string): string | null {
  const quote = text[0];
  if ((quote !== '"' && quote !== "'") || text.length < 2 || text[text.length - 1] !== quote) return null;
  let out = "";
  for (let i = 1; i < text.length - 1; i++) {
    const ch = text[i]!;
    if (ch === "\\") {
      if (i + 1 >= text.length - 1) return null;
      const next = text[++i]!;
      out += ESCAPES[next] ?? next;
    } else if (ch === quote) {
      return null;
    } else {
      out += ch;
    }
  }
  return JSON.stringify(out);
}

/** Normalize a Python literal value (string, number, bool, None) into code; null if not a simple literal. */
function normalizeLiteral(raw: string): string | null {
  const text = raw.trim();
  if (!text) return null;
  if (text.startsWith('"') || text.startsWith("'")) return normalizeStringLiteral(text);
  if (/^-?\d+(?:\.\d+)?$/.test(text) || text === "True" || text === "False" || text === "None") return text;
  return null;
}

/** Extract the bracketed body of a generic like `Literal[...]` if `text` matches `prefix[...]`. */
function unwrapGeneric(text: string, prefixRe: RegExp): string | null {
  const m = prefixRe.exec(text);
  if (!m || !text.endsWith("]")) return null;
  return text.slice(m[0].length, -1);
}

function collectAllowed(annotation: string, depth = 0): string[] {
  if (depth > 6) return [];
  const text = annotation.trim();
  if (!text) return [];
  if (text === "bool") return ["True", "False"];
  if (text === "None" || text === "NoneType") return ["None"];

  const unionParts = splitTopLevel(text, "|");
  if (unionParts.length > 1) {
    const out: string[] = [];
    for (const part of unionParts) {
      for (const v of collectAllowed(part, depth + 1)) {
        if (!out.includes(v)) out.push(v);
      }
    }
    return out;
  }

  const literalBody = unwrapGeneric(text, /^(?:typing\.)?Literal\s*\[/);
  if (literalBody !== null) {
    const out: string[] = [];
    for (const item of splitTop(literalBody)) {
      const val = normalizeLiteral(item);
      if (val && !out.includes(val)) out.push(val);
    }
    return out;
  }

  const annotatedBody = unwrapGeneric(text, /^(?:typing\.)?Annotated\s*\[/);
  if (annotatedBody !== null) {
    const first = splitTop(annotatedBody)[0];
    return first ? collectAllowed(first, depth + 1) : [];
  }

  const optionalBody = unwrapGeneric(text, /^(?:typing\.)?Optional\s*\[/);
  if (optionalBody !== null) {
    const out = collectAllowed(optionalBody, depth + 1);
    if (out.length && !out.includes("None")) out.push("None");
    return out;
  }

  const unionBody = unwrapGeneric(text, /^(?:typing\.)?Union\s*\[/);
  if (unionBody !== null) {
    const out: string[] = [];
    for (const part of splitTop(unionBody)) {
      for (const v of collectAllowed(part, depth + 1)) {
        if (!out.includes(v)) out.push(v);
      }
    }
    return out;
  }

  return [];
}

function allowedFromAnnotation(annotation: string): string[] {
  const values = collectAllowed(annotation);
  return values.length === 1 && values[0] === "None" ? [] : values;
}

function promoteDefault(values: readonly string[], defaultVal: string | null | undefined, allowNone = false): string[] {
  if (!defaultVal || (!allowNone && defaultVal === "None")) return [...values];
  const idx = values.indexOf(defaultVal);
  if (idx <= 0) return [...values];
  return [defaultVal, ...values.slice(0, idx), ...values.slice(idx + 1)];
}

/** Parse Python parameter strings (from LSP signatureHelp or local `def`) into `KernelArgument[]`. */
export function argumentsFromSignature(params: readonly string[], useWasm = params.length >= 8 || params.some(p => p.length >= 40)): KernelArgument[] {
  const fields = useWasm && signatureFields(params);
  if (fields) {
    const args: KernelArgument[] = [];
    for (let i = 0; i < fields.length - 1;) {
      const name = fields[i++]!;
      const kind = fields[i++]!;
      const value = fields[i++] || null;
      const values: string[] = [];
      while (fields[i]) values.push(fields[i++]!);
      i++;
      args.push({ name, kind, values, default: value });
    }
    return args;
  }
  const slashIdx = params.findIndex((p) => p.trim() === "/");
  let keywordOnly = false;
  const out: KernelArgument[] = [];

  for (let i = 0; i < params.length; i++) {
    const raw = params[i]!.trim();
    if (!raw || raw === "/") continue;
    if (raw === "*") {
      keywordOnly = true;
      continue;
    }

    let kind: KernelArgument["kind"];
    let body = raw;
    if (body.startsWith("**")) {
      kind = "varkw";
      body = body.slice(2).trim();
    } else if (body.startsWith("*")) {
      kind = "varargs";
      keywordOnly = true;
      body = body.slice(1).trim();
    } else if (slashIdx >= 0 && i < slashIdx) {
      kind = "positional";
    } else if (keywordOnly) {
      kind = "keyword";
    } else {
      kind = "either";
    }

    const eqIdx = findTopLevelChar(body, "=");
    const lhs = (eqIdx >= 0 ? body.slice(0, eqIdx) : body).trim();
    const rhs = eqIdx >= 0 ? body.slice(eqIdx + 1).trim() : null;

    const colonIdx = findTopLevelChar(lhs, ":");
    const name = (colonIdx >= 0 ? lhs.slice(0, colonIdx) : lhs).trim();
    const annotation = colonIdx >= 0 ? lhs.slice(colonIdx + 1).trim() : "";

    if (!PYTHON_NAME.test(name)) continue;

    const defaultVal = rhs !== null ? normalizeLiteral(rhs) : null;
    let values = annotation ? allowedFromAnnotation(annotation) : [];
    if (!values.length && (defaultVal === "True" || defaultVal === "False")) {
      values = ["True", "False"];
    }
    if (defaultVal !== null && values.includes(defaultVal)) {
      values = promoteDefault(values, defaultVal, true);
    }

    out.push({ name, kind, values, default: defaultVal });
  }

  return out;
}

/** Curated Python parameter value options when the function itself provides no explicit values. */
export function knownParameterValues(paramName: string, ctx: ParameterContext): readonly string[] {
  let values: readonly string[] | null = null;
  switch (paramName) {
    case "encoding":
      values = KNOWN_ENCODINGS;
      break;
    case "errors":
      if (ctx.allParams?.includes("encoding") || CODEC_METHODS.has(ctx.method)) {
        values = KNOWN_ERRORS;
      }
      break;
    case "newline":
      values = KNOWN_NEWLINES;
      break;
    case "lineterminator":
      values = KNOWN_LINE_TERMINATORS;
      break;
    case "mode":
      if (ctx.callee === "tarfile.open" || ctx.callee?.endsWith(".tarfile.open")) {
        values = KNOWN_TARFILE_MODES;
      } else if (ctx.method === "ZipFile") {
        values = KNOWN_ZIP_MODES;
      } else if (ctx.method === "open") {
        values = KNOWN_OPEN_MODES;
      }
      break;
    case "byteorder":
      values = KNOWN_BYTEORDERS;
      break;
    case "compression":
      values = KNOWN_COMPRESSIONS;
      break;
    case "linestyle":
      values = KNOWN_LINESTYLES;
      break;
    case "method":
      if (ctx.method === "request" || ctx.method === "Request") {
        values = KNOWN_HTTP_METHODS;
      }
      break;
    case "digestmod":
      values = KNOWN_DIGESTS;
      break;
    case "name":
      if (ctx.callee === "hashlib.new") {
        values = KNOWN_DIGESTS;
      }
      break;
    case "level":
      if (ctx.callee?.startsWith("logging.") || ctx.method === "basicConfig" || ctx.method === "setLevel") {
        values = KNOWN_LOG_LEVELS;
      }
      break;
  }
  if (!values) return [];
  return promoteDefault(values, ctx.defaultVal);
}
