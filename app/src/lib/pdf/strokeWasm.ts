// Synchronous wrapper around the Rust `orchid-stroke-wasm` WebAssembly module
// (built from `crates/orchid-stroke-wasm`). Instantiates asynchronously in the
// background in WebKit (no top-level await blocking `pdf.js` evaluation), and
// synchronously on demand in Node/Vitest.
import { loadWasm, loadWasmInNode } from "../primitives/wasm";
import strokeWasmUrl from "./stroke.wasm?url";

interface StrokeWasmExports {
  memory: WebAssembly.Memory;
  alloc_input(len: number): number;
  stroke_outline(pointCount: number, radius: number, straightenTol: number, arcTol: number): number;
  output_ptr(): number;
}

let wasm = loadWasmInNode<StrokeWasmExports>(strokeWasmUrl);
if (!wasm) void loadWasm<StrokeWasmExports>(strokeWasmUrl).then((loaded) => (wasm = loaded));

/** Widen an open polyline `[x0, y0, x1, y1, ...]` by half-width `radius` with
 *  round joins and round caps, returning `[x0, y0, ...]` corners (outer closed
 *  contour + opposite-wound holes linked back to `edge[0]`). */
export function strokeOutlineWasm(
  points: readonly number[],
  radius: number,
  straightenTol: number,
  arcTol: number,
): Float64Array {
  const len = points.length;
  const count = len >> 1;
  if (count < 2) return new Float64Array(0);
  if (!wasm) throw new Error("stroke.wasm has not finished loading yet");
  const inPtr = wasm.alloc_input(len);
  new Float64Array(wasm.memory.buffer, inPtr, len).set(points);
  const outLen = wasm.stroke_outline(count, radius, straightenTol, arcTol);
  if (outLen === 0) return new Float64Array(0);
  const outPtr = wasm.output_ptr();
  return new Float64Array(wasm.memory.buffer, outPtr, outLen).slice();
}
