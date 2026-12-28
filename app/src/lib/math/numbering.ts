// Equation numbers across a note, as LaTeX gives them. Temml numbers each
// formula on its own (with a CSS counter, which miscounts in an editor that
// draws only what's on screen), so the numbering is done here and handed to
// it as TeX: each numbered row gets an explicit `\tag{n}`, and `\eqref{x}` /
// `\ref{x}` become the number they point to, `(??)` / `??` for none.
//
// Numbered: each row of `equation`, `align`, `gather`, `alignat` and
// `flalign` (not starred, nor marked `\notag` / `\nonumber`), `multline` once,
// and any other formula with a `\label` (its tag shown only in display math).

import { tryNumberFormulasWasm } from "../wasm/textWasm";

export interface Formula {
  /** Where it starts in the note: the key of its result. */
  from: number;
  tex: string;
  display: boolean;
}

const NUMBERED = new Set(["equation", "align", "gather", "multline", "alignat", "flalign"]);
const TOKEN = /\\\\|\\begin\{([^{}]*)\}|\\end\{([^{}]*)\}|\\label\{([^{}]*)\}|\\tag\*?\{([^{}]*)\}|\\(?:notag|nonumber)(?![a-zA-Z])|\\(eq)?ref\{([^{}]*)\}/g;

/** Whether `tex` has anything numbering would change. */
export const hasNumbering = (tex: string) => /\\(?:label|eqref|ref)\{|\\begin\{(?:equation|align|gather|multline|alignat|flalign)\}/.test(tex);

interface Row {
  labels: string[];
  /** Its own `\tag{…}`'s text, or null. */
  tag: string | null;
  unnumbered: boolean;
  /** Where its `\tag{n}` goes: before its `\\` or the environment's `\end`. */
  end: number;
}

type Edit = { from: number; to: number; insert: string };

/** The TeX each formula of `formulas` (in note order) is typeset from, by
 *  its `from` (only those numbering changes), plus a `key` that changes only
 *  when assigned tags or label targets change (not when a formula's own body
 *  is edited without affecting numbering). */
export function numberFormulasWithKey(formulas: readonly Formula[]): { tex: Map<number, string>; key: string } {
  if (formulas.length >= 4) {
    const compiled = tryNumberFormulasWasm(formulas);
    if (compiled) return compiled;
  }
  const labels = new Map<string, string>();
  const edits = new Map<number, Edit[]>();
  const refs: { formula: Formula; from: number; to: number; label: string; eq: boolean }[] = [];
  const assigned: string[] = [];
  let count = 0;
  const number = (row: Row) => {
    const shown = row.tag ?? String(++count);
    for (const l of row.labels) labels.set(l, shown);
    return shown;
  };

  for (let i = 0; i < formulas.length; i++) {
    const f = formulas[i];
    if (!hasNumbering(f.tex)) continue;
    const out: Edit[] = [];
    const tags: string[] = [];
    // The numbered environments open, innermost last, each with its rows.
    const open: { name: string; rows: Row[] }[] = [];
    // Labels and tags outside any numbered environment: the formula's own.
    const outside: Row = { labels: [], tag: null, unnumbered: false, end: f.tex.length };
    let depth = 0; // environments open inside the innermost numbered one
    // A label in a `split` or matrix inside belongs to the row holding it.
    const row = () => open.at(-1)?.rows.at(-1) ?? outside;
    for (const m of f.tex.matchAll(TOKEN)) {
      const [token, begin, end, label, tag, eq, ref] = m;
      const at = m.index;
      if (begin !== undefined) {
        if (NUMBERED.has(begin) && depth === 0) open.push({ name: begin, rows: [{ labels: [], tag: null, unnumbered: false, end: -1 }] });
        else if (open.length) depth++;
      } else if (end !== undefined) {
        if (depth > 0) depth--;
        else if (open.at(-1)?.name === end) {
          const env = open.pop()!;
          env.rows.at(-1)!.end = at;
          const rows = env.name === "multline" ? multline(env.rows, out) : env.rows;
          for (const r of rows) {
            if (r.unnumbered) continue;
            const shown = number(r);
            tags.push(shown);
            if (r.tag === null) out.push({ from: r.end, to: r.end, insert: `\\tag{${shown}}` });
          }
        }
      } else if (token === "\\\\") {
        const env = open.at(-1);
        if (env && depth === 0) {
          env.rows.at(-1)!.end = at;
          env.rows.push({ labels: [], tag: null, unnumbered: false, end: -1 });
        }
      } else if (label !== undefined) row().labels.push(label);
      else if (tag !== undefined) row().tag = tag;
      else if (ref !== undefined) refs.push({ formula: f, from: at, to: at + token.length, label: ref, eq: eq !== undefined });
      else row().unnumbered = true;
    }
    if (outside.labels.length || outside.tag !== null) {
      const shown = number(outside);
      tags.push(shown);
      if (outside.tag === null && f.display) out.push({ from: f.tex.length, to: f.tex.length, insert: `\\tag{${shown}}` });
    }
    if (tags.length) assigned.push(`${i}:${tags.join(",")}`);
    edits.set(f.from, out);
  }

  for (const r of refs) {
    const shown = labels.get(r.label) ?? "??";
    edits.get(r.formula.from)!.push({ from: r.from, to: r.to, insert: `\\text{${r.eq ? `(${shown})` : shown}}` });
  }

  const result = new Map<number, string>();
  for (const f of formulas) {
    const out = edits.get(f.from);
    if (!out?.length) continue;
    let tex = f.tex;
    for (const e of out.sort((a, b) => b.from - a.from)) tex = tex.slice(0, e.from) + e.insert + tex.slice(e.to);
    result.set(f.from, tex);
  }
  const labelPart = labels.size ? [...labels].map(([k, v]) => `${k}=${v}`).join(",") : "";
  return { tex: result, key: `${assigned.join(";")}|${labelPart}` };
}

/** `multline` is one equation over several rows: numbered on its last, the
 *  others `\notag` (Temml would number its first). Its labels and tag may be
 *  on any row. */
function multline(rows: Row[], out: Edit[]): Row[] {
  const last: Row = { ...rows.at(-1)!, labels: rows.flatMap((r) => r.labels) };
  last.tag = rows.find((r) => r.tag !== null)?.tag ?? null;
  last.unnumbered = rows.some((r) => r.unnumbered);
  for (const r of rows.slice(0, -1)) if (!r.unnumbered && r.tag === null) out.push({ from: r.end, to: r.end, insert: "\\notag" });
  return [last];
}
