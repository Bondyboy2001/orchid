// Wrapper around the Rust `orchid-text-wasm` WebAssembly module
// (`crates/orchid-text-wasm`) for Markdown, code completion and file ordering.
// Loaded lazily on demand so editor chunk evaluation never blocks on WASM fetch.
import type { Heading } from "../ipc";
import { lazy } from "../lazy";
import { loadWasm } from "../primitives/wasm";
import type { TextChange } from "../textChange";
import textWasmUrl from "./text.wasm?url";
import { registerVaultOrder } from "./vaultOrderRef";

interface TextWasmExports {
  memory: WebAssembly.Memory;
  alloc_input(len: number): number;
  output_bytes_ptr(): number;
  output_bytes_len(): number;
  output_u32_ptr(): number;
  output_f64_ptr(): number;
  outline_markdown_wasm(len: number): number;
  completion_names_wasm(len: number, r: boolean, rust: boolean): number;
  block_line_wasm(len: number, offset: number): number;
  mentions_wasm(len: number, target: number): number;
  vault_order_wasm(len: number): number;
  grid_order_wasm(len: number, descending: boolean, numeric: boolean): number;
  match_labels_wasm(len: number): number;
  rank_names_wasm(len: number, count: number, tokenLength: number, filterPythonKw: boolean, caret: number): number;
  signature_wasm(len: number): number;
  call_wasm(len: number): number;
  python_wasm(len: number): number;
  table_wasm(len: number): number;
  table_column_widths_wasm(bodyLen: number, headerLen: number, headerCount: number): number;
  links_wasm(len: number): number;
  note_changes_wasm(len: number): number;
  lint_passes_wasm(len: number): number;
  number_formulas_wasm(len: number, count: number): number;
  references_wasm(len: number): number;
  footnotes_wasm(len: number): number;
  superscripts_wasm(len: number): number;
  citations_wasm(len: number): number;
  code_outline_wasm(len: number, lang: number): number;
}

const wasm = lazy(() => loadWasm<TextWasmExports>(textWasmUrl));
const enc = new TextEncoder();
const dec = new TextDecoder();

/** Start loading `text.wasm` once (idempotent); resolves true once ready. */
export const preloadTextWasm = (): Promise<boolean> => wasm.load().then(() => true, () => false);

/** Whether `text.wasm` has finished loading and synchronous calls will run. */
export const isTextWasmReady = (): boolean => wasm.value !== undefined;

function encodeInput(mod: TextWasmExports, text: string): number {
  const maxBytes = text.length * 3;
  if (maxBytes === 0) return 0;
  const ptr = mod.alloc_input(maxBytes);
  const view = new Uint8Array(mod.memory.buffer, ptr, maxBytes);
  return enc.encodeInto(text, view).written;
}

function runOutlineWasm(mod: TextWasmExports, text: string): Heading[] {
  const u32Count = mod.outline_markdown_wasm(encodeInput(mod, text));
  if (u32Count === 0) return [];
  const raw = new Uint32Array(mod.memory.buffer, mod.output_u32_ptr(), u32Count);
  const outBytes = new Uint8Array(mod.memory.buffer, mod.output_bytes_ptr());
  const out: Heading[] = [];
  for (let i = 0; i < u32Count; i += 4) {
    out.push({
      level: raw[i],
      text: dec.decode(outBytes.subarray(raw[i + 2], raw[i + 2] + raw[i + 3])),
      line: raw[i + 1],
    });
  }
  return out;
}

function decodeInsert(outBytes: Uint8Array, start: number, len: number): string {
  if (len === 0) return "";
  if (len === 1 && outBytes[start] === 10) return "\n";
  if (len === 2 && outBytes[start] === 10 && outBytes[start + 1] === 10) return "\n\n";
  return dec.decode(outBytes.subarray(start, start + len));
}

function runNoteChangesWasm(mod: TextWasmExports, text: string): TextChange[] | null {
  const u32Count = mod.note_changes_wasm(encodeInput(mod, text));
  if (u32Count < 0) return null;
  if (u32Count === 0) return [];
  const raw = new Uint32Array(mod.memory.buffer, mod.output_u32_ptr(), u32Count);
  const outBytes = new Uint8Array(mod.memory.buffer, mod.output_bytes_ptr());
  const out: TextChange[] = [];
  for (let i = 0; i < u32Count; i += 4) {
    out.push({ from: raw[i], to: raw[i + 1], insert: decodeInsert(outBytes, raw[i + 2], raw[i + 3]) });
  }
  return out;
}

function readyOrWarm(): TextWasmExports | null {
  if (wasm.value) return wasm.value;
  void preloadTextWasm();
  return null;
}

/** Extract Markdown headings via `text.wasm` if already loaded; otherwise warm
 *  it in the background and return `null` so callers can use the Lezer fallback. */
export function tryOutlineMarkdownWasm(text: string): Heading[] | null {
  const mod = readyOrWarm();
  return mod ? runOutlineWasm(mod, text) : null;
}

/** Compute `noteChanges` via `text.wasm` if already loaded; otherwise warm
 *  it in the background and return `null` so callers use the Lezer fallback, as
 *  they do for a note CommonMark would read otherwise than the editor. */
export function tryNoteChangesWasm(text: string): TextChange[] | null {
  const mod = readyOrWarm();
  return mod ? runNoteChangesWasm(mod, text) : null;
}

/** Start/end pairs in UTF-16 units. Consume synchronously before
 * another text operation reuses the module's output buffer. */
export function tryCompletionNamesWasm(code: string, dialect: string, token = ""): Uint32Array | null {
  const mod = readyOrWarm();
  if (!mod) return null;
  // Append the token for the ranking pass. Only ASCII has identical UTF-8 and UTF-16 offsets.
  const capacity = (code.length + token.length) * 3;
  const ptr = mod.alloc_input(capacity);
  const input = new Uint8Array(mod.memory.buffer, ptr, capacity);
  if (enc.encodeInto(code, input).written !== code.length ||
      enc.encodeInto(token, input.subarray(code.length)).written !== token.length) return null;
  const count = mod.completion_names_wasm(code.length, dialect === "r", dialect === "rust");
  return new Uint32Array(mod.memory.buffer, mod.output_u32_ptr(), count);
}

export function signatureFields(params: readonly string[]): string[] | null {
  const mod = readyOrWarm();
  if (!mod || params.some(p => /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(p))) return null;
  const input = params.join("\0");
  const len = encodeInput(mod, input);
  if (len !== input.length) return null;
  const count = mod.signature_wasm(len);
  return dec.decode(new Uint8Array(mod.memory.buffer, mod.output_bytes_ptr(), count)).split("\0");
}

/** Borrowed offsets into ASCII input. Read before the next WASM call. */
export function scanText(text: string, scan: "table_wasm" | "call_wasm" | "python_wasm" | "links_wasm" | "mentions_wasm", target = 0): Uint32Array | null {
  const mod = readyOrWarm();
  if (!mod) return null;
  const len = encodeInput(mod, text);
  if (len !== text.length) return null;
  const count = mod[scan](len, target);
  return new Uint32Array(mod.memory.buffer, mod.output_u32_ptr(), count);
}

export function rankedNames(code: string, dialect: string, token: string, caret: number) {
  const spans = tryCompletionNamesWasm(code, dialect, token);
  const mod = wasm.value;
  if (!mod || !spans) return null;
  const filterPythonKw = dialect === "python" && code.includes("=");
  const count = mod.rank_names_wasm(code.length, spans.length, token.length, filterPythonKw, caret);
  const rows = new Uint32Array(mod.memory.buffer, mod.output_u32_ptr(), count);
  const written: string[] = [];
  const own = new Set<string>();
  const calls = new Map<string, boolean>();
  for (let i = 0; i < count; i += 4) {
    const name = code.slice(rows[i], rows[i + 1]);
    own.add(name);
    if (rows[i + 2]) calls.set(name, rows[i + 2] === 2);
    if (rows[i + 3]) written.push(name);
  }
  return { written, own, calls };
}

const VAULT_ALLOWED = (() => {
  const ok = new Uint8Array(128);
  for (let c = 48; c <= 57; c++) ok[c] = 2; // 0-9
  for (let c = 65; c <= 90; c++) ok[c] = 1; // A-Z
  for (let c = 97; c <= 122; c++) ok[c] = 1; // a-z
  ok[32] = 1; // ' '
  ok[45] = 1; // '-'
  ok[46] = 1; // '.'
  ok[95] = 1; // '_'
  return ok;
})();

/** The leading byte keeps folders ahead of files. Natural-number sorting
 * is locale dependent, so fall back for other locales and alphabets. */
export function vaultOrder(entries: readonly { name: string; folder: number }[], collator: Intl.Collator): Uint32Array | null {
  const mod = readyOrWarm();
  const n = entries.length;
  if (!mod || !n) return null;
  const options = collator.resolvedOptions();
  if (!/^en(-|$)/.test(options.locale) || options.collation !== "default" || options.ignorePunctuation ||
      !options.numeric || options.sensitivity !== "base") return null;
  let total = n * 2 - 1;
  for (let i = 0; i < n; i++) total += entries[i]!.name.length;
  const ptr = mod.alloc_input(total);
  const buf = new Uint8Array(mod.memory.buffer, ptr, total);
  let pos = 0;
  for (let i = 0; i < n; i++) {
    if (i > 0) buf[pos++] = 0;
    const e = entries[i]!;
    buf[pos++] = e.folder ? 97 : 98; // 'a' : 'b'
    const name = e.name;
    let digits = 0;
    for (let j = 0; j < name.length; j++) {
      const c = name.charCodeAt(j);
      if (c >= 128) return null;
      const cls = VAULT_ALLOWED[c]!;
      if (cls === 0) return null;
      if (cls === 2) {
        if (++digits >= 255) return null;
      } else {
        digits = 0;
      }
      buf[pos++] = c;
    }
  }
  const count = mod.vault_order_wasm(pos);
  return new Uint32Array(mod.memory.buffer, mod.output_u32_ptr(), count);
}
registerVaultOrder(vaultOrder);

/** Undefined while loading, null when absent. The low bit flags a standalone ID. */
export function blockLineWasm(text: string, id: string) {
  const mod = readyOrWarm();
  if (!mod) return undefined;
  const capacity = 3 * (text.length + id.length);
  const ptr = mod.alloc_input(capacity);
  const input = new Uint8Array(mod.memory.buffer, ptr, capacity);
  const offset = enc.encodeInto(text, input).written;
  const len = offset + enc.encodeInto(id, input.subarray(offset)).written;
  const result = mod.block_line_wasm(len, offset);
  return result < 0 ? null : { line: result >> 1, standalone: Boolean(result & 1) };
}

export function gridOrder(rows: readonly { index: number; cells: readonly string[] }[], column: number, descending: boolean, numeric: boolean) {
  const mod = readyOrWarm();
  if (!mod) return null;
  let size = rows.length * 8;
  if (numeric) size *= 2;
  else for (const row of rows) size += (row.cells[column] ?? "").length;
  const ptr = mod.alloc_input(size);
  const bytes = new Uint8Array(mod.memory.buffer, ptr, size);
  const view = new DataView(bytes.buffer, ptr, size);
  let at = 0;
  for (const row of rows) {
    const key = (row.cells[column] ?? "").trim();
    view.setUint32(at, row.index, true);
    const len = numeric && key ? 8 : key.length;
    view.setUint32(at + 4, len, true);
    at += 8;
    if (numeric) {
      if (key) view.setFloat64(at, Number(key.replace(/[,_%]/g, "")), true);
    } else {
      for (let i = 0; i < key.length; i++) {
        const c = key.charCodeAt(i);
        if (c > 127) return null;
        bytes[at + i] = c >= 65 && c <= 90 ? c + 32 : c;
      }
    }
    at += len;
  }
  const count = mod.grid_order_wasm(at, descending, numeric);
  return new Uint32Array(mod.memory.buffer, mod.output_u32_ptr(), count);
}

/** Pack an immutable completion dictionary once, preserving the editor's label order. */
export function labelMatcher<T extends { label: string }>(options: readonly T[], skip: number) {
  const labels = options.map(o => o.label.slice(skip));
  const packed = labels.some(s => /[^\x01-\x7f]/.test(s)) ? null : enc.encode(labels.join("\0"));
  return (query: string) => {
    const mod = readyOrWarm();
    if (!mod || !packed || !query || /[^\x01-\x7f]/.test(query)) return null;
    const len = query.length + 1 + packed.length;
    const ptr = mod.alloc_input(len);
    const bytes = new Uint8Array(mod.memory.buffer, ptr, len);
    for (let i = 0; i < query.length; i++) bytes[i] = query.charCodeAt(i);
    bytes[query.length] = 0;
    bytes.set(packed, query.length + 1);
    const n = mod.match_labels_wasm(len);
    const indices = new Uint32Array(mod.memory.buffer, mod.output_u32_ptr(), n);
    const result = new Array<T>(n);
    for (let i = 0; i < n; i++) result[i] = options[indices[i]!]!;
    return result;
  };
}

/** Number LaTeX formulas via `text.wasm` if loaded; returns `null` to fall back to TS. */
export function tryNumberFormulasWasm(
  formulas: readonly { from: number; tex: string; display: boolean }[],
): { tex: Map<number, string>; key: string } | null {
  const mod = readyOrWarm();
  if (!mod) return null;
  const n = formulas.length;
  if (n === 0) return { tex: new Map(), key: "|" };
  let totalChars = 0;
  for (let i = 0; i < n; i++) totalChars += formulas[i]!.tex.length;
  const maxBytes = n * 4 + totalChars * 3;
  const ptr = mod.alloc_input(maxBytes);
  const bytes = new Uint8Array(mod.memory.buffer, ptr, maxBytes);
  const dv = new DataView(mod.memory.buffer, ptr, n * 4);
  let pos = n * 4;
  for (let i = 0; i < n; i++) {
    const f = formulas[i]!;
    const written = f.tex.length === 0 ? 0 : enc.encodeInto(f.tex, bytes.subarray(pos)).written;
    dv.setUint32(i * 4, (written << 1) | (f.display ? 1 : 0), true);
    pos += written;
  }
  const u32Count = mod.number_formulas_wasm(pos, n);
  const raw = new Uint32Array(mod.memory.buffer, mod.output_u32_ptr(), u32Count);
  const outBytes = new Uint8Array(mod.memory.buffer, mod.output_bytes_ptr());
  const key = dec.decode(outBytes.subarray(raw[0]!, raw[0]! + raw[1]!));
  const tex = new Map<number, string>();
  for (let i = 2; i < u32Count; i += 3) {
    tex.set(formulas[raw[i]!]!.from, dec.decode(outBytes.subarray(raw[i + 1]!, raw[i + 1]! + raw[i + 2]!)));
  }
  return { tex, key };
}

/** Scan a full Markdown note for cross-reference events via `text.wasm` if loaded.
 *  All offsets in the returned buffer are UTF-16 code unit offsets into `text`.
 *  Consume synchronously before the next WASM call. */
export function tryScanReferencesWasm(text: string): Uint32Array | null {
  const mod = readyOrWarm();
  if (!mod) return null;
  const count = mod.references_wasm(encodeInput(mod, text));
  return new Uint32Array(mod.memory.buffer, mod.output_u32_ptr(), count);
}

/** Scan Markdown footnotes via `text.wasm` if loaded; returns `null` to fall back to TS. */
export function tryScanFootnotesWasm(text: string): {
  refs: { label: string; from: number; to: number }[];
  defs: { label: string; lineFrom: number; from: number; to: number; raw: string }[];
} | null {
  const mod = readyOrWarm();
  if (!mod) return null;
  const u32Count = mod.footnotes_wasm(encodeInput(mod, text));
  if (u32Count < 2) return null;
  const raw = new Uint32Array(mod.memory.buffer, mod.output_u32_ptr(), u32Count);
  const outBytes = new Uint8Array(mod.memory.buffer, mod.output_bytes_ptr());
  const refCount = raw[0]!;
  const defCount = raw[1]!;
  const refs = new Array<{ label: string; from: number; to: number }>(refCount);
  let pos = 2;
  for (let i = 0; i < refCount; i++) {
    refs[i] = {
      from: raw[pos]!,
      to: raw[pos + 1]!,
      label: dec.decode(outBytes.subarray(raw[pos + 2]!, raw[pos + 2]! + raw[pos + 3]!)),
    };
    pos += 4;
  }
  const defs = new Array<{ label: string; lineFrom: number; from: number; to: number; raw: string }>(defCount);
  for (let i = 0; i < defCount; i++) {
    defs[i] = {
      lineFrom: raw[pos]!,
      from: raw[pos + 1]!,
      to: raw[pos + 2]!,
      label: dec.decode(outBytes.subarray(raw[pos + 3]!, raw[pos + 3]! + raw[pos + 4]!)),
      raw: dec.decode(outBytes.subarray(raw[pos + 5]!, raw[pos + 5]! + raw[pos + 6]!)),
    };
    pos += 7;
  }
  return { refs, defs };
}

/** Scan `<sup>N</sup>` footnote pairs via `text.wasm` if loaded; returns `null` to fall back to TS. */
export function tryScanSuperscriptsWasm(text: string): {
  label: string;
  definition: number;
  references: number[];
  raw: string;
}[] | null {
  const mod = readyOrWarm();
  if (!mod) return null;
  const u32Count = mod.superscripts_wasm(encodeInput(mod, text));
  if (u32Count === 0) return [];
  const raw = new Uint32Array(mod.memory.buffer, mod.output_u32_ptr(), u32Count);
  const outBytes = new Uint8Array(mod.memory.buffer, mod.output_bytes_ptr());
  const out: { label: string; definition: number; references: number[]; raw: string }[] = [];
  let pos = 0;
  while (pos < u32Count) {
    const definition = raw[pos]!;
    const label = dec.decode(outBytes.subarray(raw[pos + 1]!, raw[pos + 1]! + raw[pos + 2]!));
    const body = dec.decode(outBytes.subarray(raw[pos + 3]!, raw[pos + 3]! + raw[pos + 4]!));
    const refCount = raw[pos + 5]!;
    const references = new Array<number>(refCount);
    pos += 6;
    for (let i = 0; i < refCount; i++) references[i] = raw[pos + i]!;
    pos += refCount;
    out.push({ label, definition, references, raw: body });
  }
  return out;
}

/** Scan bibliography sections and first in-text citations via `text.wasm` if loaded. */
export function tryScanCitationsWasm(text: string): {
  key: string;
  from: number;
  first?: number;
  raw: string;
}[] | null {
  const mod = readyOrWarm();
  if (!mod) return null;
  const u32Count = mod.citations_wasm(encodeInput(mod, text));
  if (u32Count === 0) return [];
  const raw = new Uint32Array(mod.memory.buffer, mod.output_u32_ptr(), u32Count);
  const outBytes = new Uint8Array(mod.memory.buffer, mod.output_bytes_ptr());
  const out = new Array<{ key: string; from: number; first?: number; raw: string }>(u32Count / 6);
  for (let i = 0, j = 0; i < u32Count; i += 6, j++) {
    const first = raw[i + 1]!;
    out[j] = {
      from: raw[i]!,
      first: first === 0xffff_ffff ? undefined : first,
      key: dec.decode(outBytes.subarray(raw[i + 2]!, raw[i + 2]! + raw[i + 3]!)),
      raw: dec.decode(outBytes.subarray(raw[i + 4]!, raw[i + 4]! + raw[i + 5]!)),
    };
  }
  return out;
}

const CODE_OUTLINE_LANG: Record<string, number> = {
  py: 1,
  pyi: 1,
  rs: 2,
  go: 3,
  sh: 4,
  bash: 4,
  zsh: 4,
  fish: 5,
  r: 6,
  zig: 7,
  js: 8,
  mjs: 8,
  cjs: 8,
  jsx: 8,
  ts: 8,
  mts: 8,
  cts: 8,
  tsx: 8,
  svelte: 8,
  vue: 8,
  jl: 9,
  c: 10,
  h: 10,
  cc: 10,
  cpp: 10,
  cxx: 10,
  hpp: 10,
  hh: 10,
  java: 11,
  cs: 11,
  kt: 12,
  kts: 12,
  scala: 12,
  swift: 12,
  rb: 13,
  php: 14,
  lua: 15,
  m: 16,
  sql: 17,
  lean: 18,
};

/** Extract code outline via `text.wasm` for supported languages if loaded; returns `null` to fall back to TS. */
export function tryCodeOutlineWasm(lang: string, text: string): Heading[] | null {
  const code = CODE_OUTLINE_LANG[lang];
  if (!code || text.includes("\0")) return null;
  const mod = readyOrWarm();
  if (!mod) return null;
  return decodePackedHeadings(mod, mod.code_outline_wasm(encodeInput(mod, text), code));
}

const ESCAPED_CELL_FLAG = 0x8000_0000;

/** Parse GFM table body rows (supporting escapes, inline code, wikilinks and Unicode)
 *  and optionally compute `columnWidths` in the same pass when `header` is provided. */
export function tryTableRowsWasm(
  body: string,
  width: number,
  header?: readonly string[],
): { rows: string[][]; widths: number[] | null } | null {
  const mod = readyOrWarm();
  if (!mod) return null;
  const headerPacked = header && header.length > 0 ? header.join("\0") : "";
  const maxBytes = (body.length + headerPacked.length) * 3;
  const ptr = maxBytes > 0 ? mod.alloc_input(maxBytes) : 0;
  const view = maxBytes > 0 ? new Uint8Array(mod.memory.buffer, ptr, maxBytes) : null;
  const bodyLen = body.length > 0 && view ? enc.encodeInto(body, view).written : 0;
  const headerLen = headerPacked.length > 0 && view ? enc.encodeInto(headerPacked, view.subarray(bodyLen)).written : 0;
  const u32Count = mod.table_wasm(bodyLen);
  const spans = new Uint32Array(mod.memory.buffer, mod.output_u32_ptr(), u32Count);
  const outBytes = new Uint8Array(mod.memory.buffer, mod.output_bytes_ptr());
  const rows: string[][] = [];
  for (let i = 0; i < u32Count; ) {
    const count = spans[i++]!;
    const row = new Array<string>(width);
    for (let j = 0; j < width; j++) {
      if (j < count) {
        const s = spans[i + 2 * j]!;
        const e = spans[i + 2 * j + 1]!;
        if ((s & ESCAPED_CELL_FLAG) !== 0) {
          row[j] = dec.decode(outBytes.subarray(s & 0x7fff_ffff, e));
        } else {
          row[j] = body.slice(s, e);
        }
      } else {
        row[j] = "";
      }
    }
    rows.push(row);
    i += count * 2;
  }
  let widths: number[] | null = null;
  if (header && rows.length >= 500) {
    const wCount = mod.table_column_widths_wasm(bodyLen, headerLen, header.length);
    if (wCount > 0) {
      const f64 = new Float64Array(mod.memory.buffer, mod.output_f64_ptr(), wCount);
      widths = Array.from(f64);
    }
  }
  return { rows, widths };
}

/** Run typed-bullet, wide-bullet, inline-code, and blank-line lint passes via `text.wasm`.
 *  Returns `null` if WASM is not loaded yet or if CommonMark would
 *  read the note otherwise than the editor. */
export function tryLintPassesWasm(text: string): { length: number; changes: TextChange[] }[] | null {
  const mod = readyOrWarm();
  if (!mod) return null;
  const u32Count = mod.lint_passes_wasm(encodeInput(mod, text));
  if (u32Count < 0) return null;
  if (u32Count === 0) return [];
  const raw = new Uint32Array(mod.memory.buffer, mod.output_u32_ptr(), u32Count);
  const outBytes = new Uint8Array(mod.memory.buffer, mod.output_bytes_ptr());
  const passes: { length: number; changes: TextChange[] }[] = [];
  let pos = 0;
  while (pos < u32Count) {
    const length = raw[pos++]!;
    const count = raw[pos++]!;
    const changes = new Array<TextChange>(count);
    for (let i = 0; i < count; i++) {
      changes[i] = {
        from: raw[pos]!,
        to: raw[pos + 1]!,
        insert: decodeInsert(outBytes, raw[pos + 2]!, raw[pos + 3]!),
      };
      pos += 4;
    }
    passes.push({ length, changes });
  }
  return passes;
}

function decodePackedHeadings(mod: TextWasmExports, u32Count: number): Heading[] {
  if (u32Count === 0) return [];
  const raw = new Uint32Array(mod.memory.buffer, mod.output_u32_ptr(), u32Count);
  const byteLen = mod.output_bytes_len();
  const names = byteLen > 0 ? dec.decode(new Uint8Array(mod.memory.buffer, mod.output_bytes_ptr(), byteLen)).split("\0") : [];
  const n = u32Count >> 1;
  const out = new Array<Heading>(n);
  for (let i = 0; i < n; i++) {
    out[i] = { level: raw[i * 2]!, line: raw[i * 2 + 1]!, text: names[i] ?? "" };
  }
  return out;
}
