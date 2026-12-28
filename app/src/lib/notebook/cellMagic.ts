// Pure cell-magic header parsing, kept free of CodeMirror imports so
// startup code (`notebooks.svelte.ts`) never pulls `@codemirror/view` into
// the initial bundle.

const sharedHeader = /^(?:[ \t]*(?:(?:#|\/\/|--)[^\n]*)?\n)*[ \t]*(%%(?:error|writefile))(?=\s|$)/;
const pythonHeader = /^(?:[ \t]*(?:#[^\n]*)?\n)*[ \t]*(%%(?:error|writefile|file))(?=\s|$)/;

/** Offsets are relative to the code, including any label lines. */
export function cellMagic(code: string, python = false) {
  const match = (python ? pythonHeader : sharedHeader).exec(code);
  if (!match) return null;
  const name = match[1];
  const to = match[0].length;
  const lineEnd = code.indexOf("\n", to);
  const stop = lineEnd < 0 ? code.length : lineEnd;
  const body = lineEnd < 0 ? code.length : lineEnd + 1;
  const writesFile = name !== "%%error";
  const args = python && writesFile ? code.slice(to, stop).trim() : "";
  const target = args ? writefileTarget(args) : undefined;
  return { writesFile, from: to - name.length, to, body, foreign: !!target && foreignTarget(target), writeTarget: target };
}

function writefileTarget(args: string): string {
  return args.replace(/^(?:-a|--append)\s+/, "").replace(/^(['"])(.*)\1$/, "$2").trim();
}

function foreignTarget(target: string): boolean {
  const file = target.slice(target.lastIndexOf("/") + 1);
  return file.lastIndexOf(".") > 0 && !/\.pyi?$/i.test(file);
}

/** The Python module name a `%%writefile` target provides, or null for non-Python files. */
export function writefileModule(target: string): string | null {
  const file = target.slice(target.lastIndexOf("/") + 1);
  const dot = file.lastIndexOf(".");
  if (dot > 0 && !/\.pyi?$/i.test(file)) return null;
  const stem = dot > 0 ? file.slice(0, dot) : file;
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(stem) ? stem : null;
}

/** Avoid reading a large block unless the prefix ends inside its header or labels. */
export function magicAt(read: (from: number, to: number) => string, from: number, to: number, python: boolean) {
  const stop = Math.min(to, from + 256);
  const head = read(from, stop);
  const header = cellMagic(head, python);
  if (stop === to || (header && head.indexOf("\n", header.to) >= 0)) return header;
  if (header) return cellMagic(read(from, to), python);
  const possible = /^(?:[ \t]*(?:(?:#|\/\/|--)[^\n]*)?\n)*[ \t]*(?:(?:#|\/\/|--|%)[^\n]*|[/-])?$/;
  return possible.test(head) ? cellMagic(read(from, to), python) : null;
}
