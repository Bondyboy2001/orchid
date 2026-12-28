// Loads the `.wasm` files built from `crates/orchid-*-wasm` (see
// `scripts/build-wasm.sh`), given their `?url` import.

const inNode = typeof process !== "undefined" && !!process.versions?.node;

/** Under Vitest: the module's exports, read from disk. Undefined in the app. */
export function loadWasmInNode<Exports>(url: string): Exports | undefined {
  if (!inNode) return undefined;
  const { getBuiltinModule } = process as unknown as { getBuiltinModule(id: string): unknown };
  const { readFileSync } = getBuiltinModule("node:fs") as { readFileSync(path: string | URL): Uint8Array };
  // Vitest gives `?url` imports as `/src/…`, from the app's folder.
  const path = url.startsWith("file://") ? new URL(url) : url.startsWith("/src/") ? `${process.cwd()}${url}` : url;
  const module = new WebAssembly.Module(readFileSync(path) as BufferSource);
  return new WebAssembly.Instance(module).exports as Exports;
}

/** The module's exports, compiled as they stream in. */
export async function loadWasm<Exports>(url: string): Promise<Exports> {
  const local = loadWasmInNode<Exports>(url);
  if (local) return local;
  const res = await fetch(url);
  // Streaming needs the right content type, which not every scheme's server sends.
  const { instance } =
    typeof WebAssembly.instantiateStreaming === "function" &&
    res.headers.get("content-type")?.includes("application/wasm")
      ? await WebAssembly.instantiateStreaming(res)
      : await WebAssembly.instantiate(await res.arrayBuffer());
  return instance.exports as Exports;
}
