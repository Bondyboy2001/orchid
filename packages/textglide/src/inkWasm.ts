import type { InkClassification, InkTextBox } from "./inkProbe.ts";

interface InkWasmExports {
  memory: WebAssembly.Memory;
  alloc_rgba(byteLen: number): number;
  alloc_boxes(boxCount: number): number;
  classify_ink(width: number, height: number, boxCount: number): number;
  bits_ptr(): number;
  box_labels_ptr(): number;
  paper_ptr(): number;
}

const wasmUrl = new URL("./ink.wasm", import.meta.url);
let wasm: InkWasmExports | null = null;
let loadStarted = false;

function tryLoadSyncInNode(): InkWasmExports | null {
  try {
    const proc = (globalThis as { process?: { versions?: { node?: string }; getBuiltinModule?: (id: string) => unknown } }).process;
    if (!proc?.versions?.node || typeof proc.getBuiltinModule !== "function") return null;
    const fs = proc.getBuiltinModule("node:fs") as { readFileSync(path: URL): Uint8Array };
    const mod = new WebAssembly.Module(fs.readFileSync(wasmUrl) as BufferSource);
    return new WebAssembly.Instance(mod).exports as unknown as InkWasmExports;
  } catch {
    return null;
  }
}

/** Kick off background WASM compilation once; falls back to JS cleanly until ready. */
export function warmInkWasm(): void {
  if (wasm || loadStarted) return;
  loadStarted = true;
  wasm = tryLoadSyncInNode();
  if (wasm || typeof fetch !== "function" || typeof WebAssembly === "undefined") return;
  void (async () => {
    try {
      const res = await fetch(wasmUrl);
      if (!res.ok) return;
      const instantiated =
        typeof WebAssembly.instantiateStreaming === "function" &&
        res.headers.get("content-type")?.includes("application/wasm")
          ? await WebAssembly.instantiateStreaming(res)
          : await WebAssembly.instantiate(await res.arrayBuffer());
      wasm = instantiated.instance.exports as unknown as InkWasmExports;
    } catch {
      // Keep JS fallback if WASM is blocked (e.g. strict CSP) or SIMD128 unsupported.
    }
  })();
}

/** Run SIMD128 WASM classification when ready, else return null so caller runs JS fallback. */
export function classifyInkPixelsWasm(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  boxes: readonly InkTextBox[],
): InkClassification | null {
  if (!wasm) {
    warmInkWasm();
    if (!wasm) return null;
  }
  const rgbaPtr = wasm.alloc_rgba(data.byteLength);
  new Uint8Array(wasm.memory.buffer, rgbaPtr, data.byteLength).set(data);
  const nBoxes = boxes.length;
  if (nBoxes > 0) {
    const boxPtr = wasm.alloc_boxes(nBoxes);
    const boxView = new Int32Array(wasm.memory.buffer, boxPtr, nBoxes * 6);
    for (let i = 0; i < nBoxes; i++) {
      const b = boxes[i];
      const o = i * 6;
      boxView[o] = b.x0;
      boxView[o + 1] = b.y0;
      boxView[o + 2] = b.x1;
      boxView[o + 3] = b.y1;
      boxView[o + 4] = b.order;
      boxView[o + 5] = b.sample ? 1 : 0;
    }
  }
  const unfinished = wasm.classify_ink(width, height, nBoxes) !== 0;
  const bits = new Uint8Array(wasm.memory.buffer, wasm.bits_ptr(), width * height).slice();
  const boxLabels = new Uint8Array(wasm.memory.buffer, wasm.box_labels_ptr(), nBoxes).slice();
  const paperView = new Float64Array(wasm.memory.buffer, wasm.paper_ptr(), 3);
  const paper: [number, number, number] = [paperView[0], paperView[1], paperView[2]];
  return { bits, paper, boxLabels, unfinished };
}
