// Synchronous wrapper around the Rust `orchid-diff-wasm` WebAssembly module
// (built from `crates/orchid-diff-wasm`, powered by `similar`). Top-level await
// instantiates the binary `.wasm` once (streaming in WebKit, readFile in Node/Vitest)
// with zero JSON marshaling overhead.
import { loadWasm } from "../primitives/wasm";
import diffWasmUrl from "./diff.wasm?url";

interface DiffWasmExports {
  memory: WebAssembly.Memory;
  alloc_input(len: number): number;
  output_bytes_ptr(): number;
  output_u32_ptr(): number;
  diff_hunks_wasm(aLen: number, bLen: number, aEmpty: number, bEmpty: number, sep: number): number;
  line_diff_hunks_wasm(aLen: number, bLen: number): number;
  unified_diff_wasm(aLen: number, bLen: number, context: number): number;
  merge3_wasm(baseLen: number, mineLen: number, theirsLen: number): number;
}

const wasm = await loadWasm<DiffWasmExports>(diffWasmUrl);
const enc = new TextEncoder();
const dec = new TextDecoder();

/** Pack two UTF-8 strings contiguously into `INPUT_BUF` without intermediate copies. */
function writeTwo(a: string, b: string): [number, number] {
  const maxBytes = (a.length + b.length) * 3;
  const ptr = wasm.alloc_input(maxBytes);
  const view = new Uint8Array(wasm.memory.buffer, ptr, maxBytes);
  const aLen = enc.encodeInto(a, view).written;
  const bLen = enc.encodeInto(b, view.subarray(aLen)).written;
  return [aLen, bLen];
}

/** Pack three UTF-8 strings contiguously into `INPUT_BUF`. */
function writeThree(a: string, b: string, c: string): [number, number, number] {
  const maxBytes = (a.length + b.length + c.length) * 3;
  const ptr = wasm.alloc_input(maxBytes);
  const view = new Uint8Array(wasm.memory.buffer, ptr, maxBytes);
  const aLen = enc.encodeInto(a, view).written;
  const bLen = enc.encodeInto(b, view.subarray(aLen)).written;
  const cLen = enc.encodeInto(c, view.subarray(aLen + bLen)).written;
  return [aLen, bLen, cLen];
}

export interface Hunk {
  from: number;
  to: number;
  lines: string[];
}

/** The hunks that turn `a` into `b`, computed by Rust `similar`. */
export function diffHunksWasm(a: string[], b: string[]): Hunk[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const n = a.length - start - end;
  const m = b.length - start - end;
  if (n === 0 && m === 0) return [];
  if (n === 0 || m === 0) return [{ from: start, to: start + n, lines: b.slice(start, start + m) }];

  const aSlice = start === 0 && end === 0 ? a : a.slice(start, a.length - end);
  const bSlice = start === 0 && end === 0 ? b : b.slice(start, b.length - end);

  // Pick a separator not present in any element (usually `\0`).
  const sep = aSlice.some((s) => s.includes("\0")) || bSlice.some((s) => s.includes("\0")) ? "\u001f" : "\0";
  const aStr = aSlice.join(sep);
  const bStr = bSlice.join(sep);

  const [aLen, bLen] = writeTwo(aStr, bStr);
  const count = wasm.diff_hunks_wasm(aLen, bLen, aSlice.length === 0 ? 1 : 0, bSlice.length === 0 ? 1 : 0, sep.charCodeAt(0));
  if (count === 0) return [];

  const outPtr = wasm.output_u32_ptr();
  const raw = new Uint32Array(wasm.memory.buffer, outPtr, count);
  const hunks: Hunk[] = [];
  for (let i = 0; i < count; i += 4) {
    hunks.push({
      from: start + raw[i],
      to: start + raw[i + 1],
      lines: bSlice.slice(raw[i + 2], raw[i + 3]),
    });
  }
  return hunks;
}

/** Hunk ranges for `splitLines(a)` -> `splitLines(b)` without joining arrays. */
export function lineDiffHunksWasm(a: string, b: string): { from: number; to: number; bFrom: number; bTo: number }[] {
  if (a === b) return [];
  const [aLen, bLen] = writeTwo(a, b);
  const count = wasm.line_diff_hunks_wasm(aLen, bLen);
  if (count === 0) return [];
  const raw = new Uint32Array(wasm.memory.buffer, wasm.output_u32_ptr(), count);
  const out: { from: number; to: number; bFrom: number; bTo: number }[] = [];
  for (let i = 0; i < count; i += 4) {
    out.push({ from: raw[i], to: raw[i + 1], bFrom: raw[i + 2], bTo: raw[i + 3] });
  }
  return out;
}

/** Unified diff (`@@ -1,3 +1,4 @@` hunks, `context` lines around each change). */
export function unifiedDiffWasm(a: string, b: string, context = 3): string {
  if (a === b) return "";
  const [aLen, bLen] = writeTwo(a, b);
  const outLen = wasm.unified_diff_wasm(aLen, bLen, context);
  if (outLen === 0) return "";
  const outPtr = wasm.output_bytes_ptr();
  return dec.decode(new Uint8Array(wasm.memory.buffer, outPtr, outLen));
}

/** Three-way line merge (editor/`mine` wins on conflicting spans). */
export function merge3Wasm(base: string, mine: string, theirs: string): string {
  if (mine === theirs || theirs === base) return mine;
  if (mine === base) return theirs;
  const [baseLen, mineLen, theirsLen] = writeThree(base, mine, theirs);
  const outLen = wasm.merge3_wasm(baseLen, mineLen, theirsLen);
  if (outLen === 0) return "";
  const outPtr = wasm.output_bytes_ptr();
  return dec.decode(new Uint8Array(wasm.memory.buffer, outPtr, outLen));
}
