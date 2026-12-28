// Jupyter (.ipynb) notebook converter for MockBackend (the native app uses
// crates/orchid-run/src/notebook/convert.rs).

import type { CellOutput } from "@orchid/shared/gen/CellOutput";
import type { ExportedOutputs } from "@orchid/shared/gen/ExportedOutputs";
import type { JupyterCell } from "@orchid/shared/gen/JupyterCell";
import type { JupyterCellKind } from "@orchid/shared/gen/JupyterCellKind";
import type { JupyterNotebook } from "@orchid/shared/gen/JupyterNotebook";
import { LANGUAGES } from "@orchid/shared/gen/languages";
import { canonicalLanguage, fenceFor } from "./notebook";
import { frontmatterEnd } from "../noteText";

interface SavedOutputs {
  code: string;
  language: string;
  status: string;
  count: number | null;
  millis: number | null;
  outputs: CellOutput[];
  error: string | null;
  at: number;
}

interface OrchidNotebook {
  text: string;
  outputs: SavedOutputs[];
}

const DISPLAY_NAMES = new Map(LANGUAGES.map((l) => [l.id, l.name]));

let idCounter = 1;
function nextCellId(): string {
  return ((idCounter++ * 2654435761) >>> 0 | 0x1000_0000).toString(16).padStart(8, "0");
}

function fenceOf(language: string): string {
  return canonicalLanguage(language) || "python";
}

function joinedValue(val: unknown): string | null {
  if (typeof val === "string") return val;
  if (Array.isArray(val)) return val.filter((v): v is string => typeof v === "string").join("");
  return null;
}

function hasTruthyMedia(data: Record<string, unknown>, mime: string): string | null {
  const val = data[mime];
  if (val === null || val === false || val === undefined) return null;
  if (typeof val === "string") return val.length ? val : null;
  if (Array.isArray(val)) return val.filter((v): v is string => typeof v === "string").join("");
  return null;
}

const RICH_MIMES: readonly [string, "image" | "markup" | "value"][] = [
  ["image/png", "image"],
  ["image/jpeg", "image"],
  ["image/gif", "image"],
  ["image/webp", "image"],
  ["image/svg+xml", "image"],
  ["text/html", "markup"],
  ["text/latex", "markup"],
  ["text/markdown", "markup"],
  ["text/plain", "value"],
];

function displayOutput(data: Record<string, unknown>): CellOutput | null {
  for (const [mime, kind] of RICH_MIMES) {
    const raw = data[mime];
    const val = kind === "image" ? hasTruthyMedia(data, mime) : raw == null ? null : joinedValue(raw);
    if (val === null) continue;
    if (kind === "image") return { type: "image", mime, data: val };
    if (kind === "markup") return { type: "markup", mime, text: val };
    return { type: "value", text: val };
  }
  return null;
}

function outputOf(raw: Record<string, unknown>): CellOutput | null {
  const type = raw.output_type;
  if (type === "stream") {
    return { type: "stream", stderr: raw.name === "stderr", text: joinedValue(raw.text) ?? "" };
  }
  if (type === "error") {
    const tb = Array.isArray(raw.traceback) ? raw.traceback.filter((v): v is string => typeof v === "string") : [];
    return {
      type: "error",
      name: typeof raw.ename === "string" ? raw.ename : "Error",
      message: typeof raw.evalue === "string" ? raw.evalue : "",
      traceback: tb,
    };
  }
  if ((type === "execute_result" || type === "display_data") && raw.data && typeof raw.data === "object") {
    return displayOutput(raw.data as Record<string, unknown>);
  }
  return null;
}

function splitLinesKeepingNl(text: string): string[] {
  return text ? text.split(/(?<=\n)/) : [""];
}

function jupyterOutputs(outputs: readonly CellOutput[], count: number | null): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const streams: string[] = [];

  const push = (o: CellOutput) => {
    if (o.type === "stream") {
      const name = o.stderr ? "stderr" : "stdout";
      const last = out[out.length - 1];
      if (last && last.output_type === "stream" && last.name === name) {
        streams[streams.length - 1] += o.text;
        return;
      }
      streams.push(o.text);
      out.push({ output_type: "stream", name, text: null });
    } else if (o.type === "value") {
      out.push({ output_type: "execute_result", execution_count: count, data: { "text/plain": splitLinesKeepingNl(o.text) }, metadata: {} });
    } else if (o.type === "markup") {
      out.push({ output_type: "display_data", data: { [o.mime]: splitLinesKeepingNl(o.text) }, metadata: {} });
    } else if (o.type === "image") {
      const data = o.mime === "image/svg+xml" ? splitLinesKeepingNl(o.data) : o.data;
      out.push({ output_type: "display_data", data: { [o.mime]: data }, metadata: {} });
    } else if (o.type === "error") {
      out.push({ output_type: "error", ename: o.name, evalue: o.message, traceback: o.traceback });
    } else if (o.type === "display") {
      push(o.output);
    }
  };

  for (const o of outputs) push(o);
  let idx = 0;
  for (const item of out) {
    if (item.output_type === "stream") item.text = splitLinesKeepingNl(streams[idx++]);
  }
  return out;
}

interface NotebookPart {
  md: boolean;
  text: string;
}

export function splitFencedBlocks(text: string, keepCode: (lang: string) => boolean): NotebookPart[] {
  const all = splitLinesKeepingNl(text.slice(frontmatterEnd(text)));
  const parts: NotebookPart[] = [];
  let prose = "";
  const flush = () => {
    const source = prose.replace(/^\n+|\n+$/g, "");
    if (source) parts.push({ md: true, text: source });
    prose = "";
  };

  let i = 0;
  while (i < all.length) {
    const open = /^(`{3,}|~{3,})\s*(\S*)/.exec(all[i]);
    if (!open) {
      prose += all[i++];
      continue;
    }
    const ch = open[1][0];
    const len = open[1].length;
    const lang = open[2];
    let j = i + 1;
    while (j < all.length) {
      const line = all[j];
      let k = 0;
      while (k < line.length && line[k] === ch) k++;
      if (k >= len && !line.slice(k).trim()) break;
      j++;
    }
    if (lang && keepCode(lang)) {
      flush();
      let code = all.slice(i + 1, j).join("");
      if (code.endsWith("\n")) code = code.slice(0, -1);
      parts.push({ md: false, text: code });
    } else {
      prose += all.slice(i, Math.min(j + 1, all.length)).join("");
    }
    i = j + 1;
  }
  flush();
  return parts;
}

function asObject(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
}

export function parseJupyter(json: string): JupyterNotebook {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (e) {
    throw new Error(`Invalid notebook JSON: ${e instanceof Error ? e.message : String(e)}`);
  }
  const nb = asObject(parsed);
  const meta = asObject(nb.metadata);
  const info = asObject(meta.language_info);
  const spec = asObject(meta.kernelspec);
  const kernel =
    (typeof info.name === "string" && info.name) ||
    (typeof spec.language === "string" && spec.language) ||
    (typeof spec.name === "string" && spec.name) ||
    "python";
  const rawCells = Array.isArray(nb.cells) ? nb.cells : [];
  const cells: JupyterCell[] = rawCells.map((entry) => {
    const raw = asObject(entry);
    const kind: JupyterCellKind = raw.cell_type === "code" ? "code" : raw.cell_type === "markdown" ? "markdown" : "raw";
    const src = (joinedValue(raw.source) ?? "").replace(/\r\n/g, "\n").replace(/\n+$/, "");
    const outputs: CellOutput[] = [];
    if (Array.isArray(raw.outputs)) {
      for (const o of raw.outputs) {
        const mapped = o && typeof o === "object" ? outputOf(o as Record<string, unknown>) : null;
        if (mapped) outputs.push(mapped);
      }
    }
    const ec = raw.execution_count;
    const count = typeof ec === "number" && Number.isInteger(ec) && ec >= 0 ? ec : null;
    return { kind, source: src, outputs, count };
  });
  return { language: fenceOf(kernel), cells };
}

export function toOrchidNotebook(nb: JupyterNotebook): OrchidNotebook {
  let text = "";
  const outputs: SavedOutputs[] = [];
  for (const cell of nb.cells) {
    if (text) text += "\n";
    if (cell.kind !== "code") {
      if (cell.source) text += `${cell.source}\n`;
      continue;
    }
    const fence = fenceFor(cell.source);
    const at = text.length;
    text += `${fence}${nb.language}\n${cell.source}${cell.source ? "\n" : ""}${fence}\n`;
    if (!cell.outputs.length) continue;
    const failed = cell.outputs.some((o) => o.type === "error");
    outputs.push({
      code: cell.source,
      language: nb.language,
      status: failed ? "error" : "ok",
      count: cell.count,
      millis: null,
      outputs: cell.outputs,
      error: null,
      at,
    });
  }
  return { text, outputs };
}

export function fromOrchidNotebook(text: string, language: string, saved: readonly ExportedOutputs[]): string {
  const target = fenceOf(language);
  const byCode = new Map<string, ExportedOutputs[]>();
  for (const entry of saved) {
    let queue = byCode.get(entry.code);
    if (!queue) {
      queue = [];
      byCode.set(entry.code, queue);
    }
    queue.push(entry);
  }
  const cells = splitFencedBlocks(text, (lang) => fenceOf(lang) === target).map((part) => {
    if (part.md) {
      return { cell_type: "markdown", id: nextCellId(), metadata: {}, source: splitLinesKeepingNl(part.text) };
    }
    const ran = byCode.get(part.text)?.shift();
    return {
      cell_type: "code",
      execution_count: ran?.count ?? null,
      id: nextCellId(),
      metadata: {},
      outputs: ran ? jupyterOutputs(ran.outputs, ran.count) : [],
      source: splitLinesKeepingNl(part.text),
    };
  });
  const notebook = {
    cells,
    metadata: {
      kernelspec: {
        display_name: DISPLAY_NAMES.get(language) ?? language,
        language,
        name: language === "python" ? "python3" : language,
      },
      language_info: { name: language },
    },
    nbformat: 4,
    nbformat_minor: 5,
  };
  return `${JSON.stringify(notebook, null, 1)}\n`;
}
