// Pluto.jl (.jl) notebook converter for MockBackend (the native app uses
// crates/orchid-run/src/notebook/convert.rs).

import { splitFencedBlocks } from "./jupyter";
import { fenceFor } from "./notebook";
import { parseSlider } from "./sliders";

const PLUTO_HEADER = "### A Pluto.jl notebook ###";
const PLUTO_CELL = "# ╔═╡ ";
const PLUTO_ORDER = "# ╔═╡ Cell order:";
const PLUTO_BIND_MACRO = `# This Pluto notebook uses @bind for interactivity. When running this notebook outside of Pluto, the following 'mock version' of @bind gives bound variables a default value (instead of an error).
macro bind(def, element)
    #! format: off
    quote
        local iv = try Base.loaded_modules[Base.PkgId(Base.UUID("6e696c72-6542-2067-7265-42206c756150"), "AbstractPlutoDingetjes")].Bonds.initial_value catch; b -> missing; end
        local el = $(esc(element))
        global $(esc(def)) = Core.applicable(Base.get, el) ? Base.get(el) : iv(el)
        el
    end
    #! format: on
end

`;

function nextUuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
  });
}

function isPackageCellId(id: string): boolean {
  return id.length === 36 && id.startsWith("00000000-0000-0000-0000-00000000000") && (id[35] === "1" || id[35] === "2");
}

function cellCode(lines: string[]): string {
  let code = lines.join("\n").replace(/\s+$/, "");
  if (code.startsWith("#=╠═╡\n") && code.endsWith("╠═╡ =#")) {
    const inner = code.slice("#=╠═╡\n".length, -"╠═╡ =#".length).replace(/[ \t\r]+$/, "");
    if (inner.endsWith("\n")) return inner.slice(0, -1);
  }
  return code;
}

export function isPluto(text: string): boolean {
  return text.startsWith(PLUTO_HEADER);
}

function plutoCells(text: string): string[] {
  const cells = new Map<string, string[]>();
  const seenOrder: string[] = [];
  const order: string[] = [];
  let currentId: string | null = null;
  let inOrder = false;

  for (const rawLine of text.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.startsWith(PLUTO_ORDER)) {
      inOrder = true;
      currentId = null;
      continue;
    }
    if (inOrder) {
      const rest = line.startsWith("# ╠═") || line.startsWith("# ╟─") ? line.slice("# ╠═".length) : null;
      const id = rest?.trimStart().split(/\s+/)[0];
      if (id) order.push(id);
      continue;
    }
    if (line.startsWith(PLUTO_CELL)) {
      const id = line.slice(PLUTO_CELL.length).trim();
      if (!cells.has(id)) seenOrder.push(id);
      cells.set(id, []);
      currentId = id;
      continue;
    }
    if (currentId !== null) {
      const buf = cells.get(currentId)!;
      if (buf.length === 0 && line.startsWith("# ╠═╡ ")) continue;
      buf.push(line);
    }
  }

  const ids = order.length ? order : seenOrder;
  return ids.filter((id) => !isPackageCellId(id) && cells.has(id)).map((id) => cellCode(cells.get(id)!));
}

function unescapePlutoMd(raw: string): string {
  return raw.replace(/\\([$"])|\\\\/g, (_m, ch) => ch ?? "\\").trim();
}

function markdownOf(code: string): string | null {
  if (code.startsWith('md"""') && code.endsWith('"""')) {
    let inner = code.slice('md"""'.length, -3);
    if (inner.startsWith("\n")) inner = inner.slice(1);
    if (inner.endsWith("\n")) inner = inner.slice(0, -1);
    return unescapePlutoMd(inner);
  }
  if (code.startsWith('md"') && code.endsWith('"')) {
    const inner = code.slice('md"'.length, -1);
    if (!/(?<!\\)(?:\\\\)*"/.test(inner)) return unescapePlutoMd(inner);
  }
  return null;
}

const SLIDER_RE =
  /^@bind\s+([A-Za-z_][A-Za-z0-9_]*)\s+(?:PlutoUI\.)?Slider\(\s*(-?\d+(?:\.\d+)?)\s*:\s*(-?\d+(?:\.\d+)?)(?:\s*:\s*(-?\d+(?:\.\d+)?))?([\s\S]*)\)$/;

function sliderOf(code: string): string | null {
  const m = SLIDER_RE.exec(code.trim());
  if (!m) return null;
  const [, name, lo, midOrHi, maybeHi, tail] = m;
  const step = maybeHi ? ` step ${midOrHi}` : "";
  const hi = maybeHi ?? midOrHi;
  const def = /default\s*=\s*(-?\d+(?:\.\d+)?)/.exec(tail);
  const start = def ? ` = ${def[1]}` : "";
  return `#| slider: ${name} ${lo}..${hi}${step}${start}`;
}

export function fromPluto(text: string): string {
  const parts: string[] = [];
  for (const code of plutoCells(text)) {
    if (!code.trim()) continue;
    const md = markdownOf(code);
    if (md !== null) {
      if (md) parts.push(md);
      continue;
    }
    const fence = fenceFor(code);
    const body = sliderOf(code) ?? code;
    parts.push(`${fence}julia\n${body}\n${fence}`);
  }
  return `${parts.join("\n\n")}\n`;
}

export function toPluto(text: string, uuid: () => string = nextUuid): string {
  const cells: { id: string; code: string; folded: boolean }[] = [];
  let sliders = false;

  for (const part of splitFencedBlocks(text, (lang) => {
    const lower = lang.toLowerCase();
    return lower === "julia" || lower === "jl";
  })) {
    if (part.md) {
      const md = part.text.trim();
      if (!md) continue;
      const escaped = md.replace(/\\/g, "\\\\").replace(/\$/g, "\\$").replace(/"""/g, '\\"\\"\\"');
      cells.push({ id: uuid(), code: `md"""\n${escaped}\n"""`, folded: true });
      continue;
    }
    const rest: string[] = [];
    for (const line of part.text.split("\n")) {
      const s = parseSlider(line);
      if (!s) {
        rest.push(line);
        continue;
      }
      sliders = true;
      const range = s.int && s.step === 1 ? `${s.min}:${s.max}` : `${s.min}:${s.step}:${s.max}`;
      const start = s.value === s.min ? "" : `, default=${s.value}`;
      cells.push({ id: uuid(), code: `@bind ${s.name} Slider(${range}${start}, show_value=true)`, folded: false });
    }
    const code = rest.join("\n").trim();
    if (code) cells.push({ id: uuid(), code, folded: false });
  }

  if (sliders) cells.unshift({ id: uuid(), code: "using PlutoUI", folded: false });

  const lines = [PLUTO_HEADER, "# v0.20.4", "", "using Markdown", "using InteractiveUtils", ""];
  if (sliders) lines.push(PLUTO_BIND_MACRO.trimEnd(), "");
  for (const c of cells) lines.push(`${PLUTO_CELL}${c.id}`, c.code, "");
  lines.push(PLUTO_ORDER);
  for (const c of cells) lines.push(`${c.folded ? "# ╟─" : "# ╠═"}${c.id}`);
  return `${lines.join("\n")}\n`;
}
