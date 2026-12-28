// Synchronous wrapper around the Rust `orchid-paste-wasm` WebAssembly module
// (compiled from `crates/orchid-sites/src/paste.rs`). Streams the binary
// `.wasm` asset directly in WebKit (or reads from disk in Node/Vitest).
import { loadWasm } from "../primitives/wasm";
import pasteWasmUrl from "./paste.wasm?url";

interface PasteWasmExports {
  memory: WebAssembly.Memory;
  alloc_input(len: number): number;
  html_to_markdown(len: number): number;
  rich_paste(len: number): number;
  output_ptr(): number;
}

const wasm = await loadWasm<PasteWasmExports>(pasteWasmUrl);
const enc = new TextEncoder();
const dec = new TextDecoder();

function writeInput(text: string): number {
  const maxBytes = text.length * 3;
  const inPtr = wasm.alloc_input(maxBytes);
  return enc.encodeInto(text, new Uint8Array(wasm.memory.buffer, inPtr, maxBytes)).written;
}

/** Convert clipboard HTML to Markdown using the Rust `orchid-sites` parser. */
export function htmlToMarkdownWasm(html: string): string {
  if (!html) return "";
  const written = writeInput(html);
  const outLen = wasm.html_to_markdown(written);
  if (outLen === 0) return "";
  const outPtr = wasm.output_ptr();
  return dec.decode(new Uint8Array(wasm.memory.buffer, outPtr, outLen));
}

/** Convert clipboard HTML to Markdown only if it adds formatting and wasn't copied from a code editor. */
export function richPasteWasm(html: string): string | null {
  if (!html) return null;
  const written = writeInput(html);
  const outLen = wasm.rich_paste(written);
  if (outLen < 0) return null;
  if (outLen === 0) return "";
  const outPtr = wasm.output_ptr();
  return dec.decode(new Uint8Array(wasm.memory.buffer, outPtr, outLen));
}
