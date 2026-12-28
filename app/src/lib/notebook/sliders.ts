// Sliders in notebook cells: a comment line `#| slider: n 1..200` (`//|` in
// languages whose comments start `//`) draws a slider for `n`. When the cell
// runs, that line becomes an assignment of the slider's value, so the cell
// defines `n` and the cells using it re-run as it moves. Options after the
// range: `step 0.5`, and `= 50` for where it starts (else at its minimum).

import { cellMagic } from "./cellMagic";

export interface Slider {
  name: string;
  min: number;
  max: number;
  step: number;
  /** Where it starts. */
  value: number;
  /** Whole numbers only (every number written was whole). */
  int: boolean;
}

const NUMBER = String.raw`-?(?:\d+\.?\d*|\.\d+)`;
const LINE = new RegExp(
  String.raw`^\s*(?:#|//)\|\s*slider:\s*([A-Za-z_][A-Za-z0-9_.]*)\s+(${NUMBER})\s*\.\.\s*(${NUMBER})(?:\s+step\s+(${NUMBER}))?(?:\s*=\s*(${NUMBER}))?\s*$`,
);

/** The slider a line declares, or null. */
export function parseSlider(line: string): Slider | null {
  const m = LINE.exec(line);
  if (!m) return null;
  const [, name, lo, hi, stepText, startText] = m;
  const int = [lo, hi, stepText, startText].every((t) => t === undefined || !/[.]/.test(t));
  const [min, max] = [Number(lo), Number(hi)].sort((a, b) => a - b);
  if (min === max) return null;
  const step = stepText ? Math.abs(Number(stepText)) || 1 : int ? 1 : (max - min) / 100;
  const start = startText === undefined ? min : Math.min(max, Math.max(min, Number(startText)));
  return { name, min, max, step, value: start, int };
}

/** How `language` assigns `value` to `name`. */
function assignment(language: string, name: string, value: number): string {
  const v = String(value);
  switch (language) {
    case "r":
      return `${name} <- ${v}`;
    case "rust":
      return `let ${name} = ${Number.isInteger(value) && !v.includes("e") ? v : `${v}_f64`};`;
    case "typescript":
    case "javascript":
      return `var ${name} = ${v};`;
    case "c":
    case "cpp":
      return `auto ${name} = ${v};`;
    default:
      return `${name} = ${v}`;
  }
}

/** `code` as the kernel runs it: each slider line an assignment of its
 *  value from `values` (else where it starts), keeping its indentation. */
export function withSliderValues(code: string, language: string, values: Readonly<Record<string, number>>): string {
  if (!code.includes("slider:")) return code;
  return code
    .split("\n")
    .map((line) => {
      const s = parseSlider(line);
      if (!s) return line;
      const indent = /^\s*/.exec(line)![0];
      return indent + assignment(language, s.name, values[s.name] ?? s.value);
    })
    .join("\n");
}

/** What the kernel gets when `code`, a `language` cell, runs with its sliders
 *  at `values`. A file a cell writes is kept as written. */
export function sentCode(code: string, language: string, values: Readonly<Record<string, number>>): string {
  if (!code.includes("slider:") || cellMagic(code, language === "python")?.writesFile) return code;
  return withSliderValues(code, language, values);
}

/** A value on `s`'s steps, within its range (floating-point noise rounded off). */
export function snap(s: Slider, value: number): number {
  const stepped = s.min + Math.round((value - s.min) / s.step) * s.step;
  const clamped = Math.min(s.max, Math.max(s.min, stepped));
  return s.int ? Math.round(clamped) : Number(clamped.toPrecision(12));
}
