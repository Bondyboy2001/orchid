// What a call takes, shown while the caret is in its brackets: a line above
// the call, `get(key, default=None)`, the parameter being written picked out
// (by its place, or its `name=`). Names and parameters only: no docs. Where
// a signature comes from is the editor's (`signatures`): a source file's
// language server, a code block's kernel or server.
import { type EditorState, type Extension, Facet, StateEffect, StateField } from "@codemirror/state";
import { EditorView, keymap, showTooltip, type Tooltip, ViewPlugin, type ViewUpdate } from "@codemirror/view";

/** A function's name and its parameters, as written (`key`, `default=None`). */
export interface Signature {
  name: string;
  params: string[];
}

/** What the function whose `(` is at `open` takes; null if unknown. */
export type SignatureSource = (state: EditorState, open: number, name: string, view: EditorView) => Promise<Signature | null>;

/** The editor's signatures, and where calls are looked for (a note's code blocks only). */
const signatures = Facet.define<{ source: SignatureSource; where: (state: EditorState) => boolean }, { source: SignatureSource; where: (state: EditorState) => boolean } | null>({
  combine: (v) => v[0] ?? null,
});

/** How far back a call's `(` is looked for. */
const REACH = 2000;
const CALLEE = /([\p{L}_$][\p{L}\p{N}_$]*(?:(?:\.|::)[\p{L}_$][\p{L}\p{N}_$]*)*!?)\s*$/u;
/** Brackets after these aren't a call. */
const NOT_CALLED = new Set([
  "if", "elif", "while", "for", "return", "and", "or", "not", "in", "match", "switch", "catch", "print!",
  "except", "assert", "yield", "raise", "with", "await", "del", "as", "from", "import",
]);
/** A method's own receiver, never written in the call. */
const RECEIVER = /^(&\s*(mut\s+)?)?(self|cls|this)\b/;

/** Where the `(` that `at` in `text` is directly inside is, looking back
 *  no further than `from`; -1 if none, or a `[` or `{` comes first. A
 *  string is stepped over (one left unclosed ends at its line's end). */
export function openParen(text: string, at: number, from = 0): number {
  let depth = 0;
  let quote = "";
  for (let i = at - 1; i >= from; i--) {
    const ch = text[i]!;
    if (quote) {
      if ((ch === quote && text[i - 1] !== "\\") || ch === "\n") quote = "";
      continue;
    }
    // Rust lifetimes (`'a`, `'static`, `'_`) are followed by an identifier
    // character rather than closing a char/string literal.
    if (ch === "'" && i + 1 < text.length && /[A-Za-z_]/.test(text[i + 1]!)) continue;
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === ")" || ch === "]" || ch === "}") depth++;
    else if (ch === "(" || ch === "[" || ch === "{") {
      if (depth) depth--;
      else return ch === "(" ? i : -1;
    }
  }
  return -1;
}

/** `text` split at its own commas (none inside brackets `nest` opens or string literals). */
export function splitTop(text: string, nest = "([{", unnest = ")]}"): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote = "";
  let escaped = false;
  let part = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      part += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === quote || ch === "\n") {
        quote = "";
      }
      continue;
    }
    if (ch === '"' || ch === "`" || (ch === "'" && !(i > 0 && /[<&+]/.test(text[i - 1]!)))) {
      quote = ch;
      part += ch;
      continue;
    }
    if (nest.includes(ch)) depth++;
    else if (unnest.includes(ch) && depth > 0) depth--;
    if (ch === "," && !depth) {
      parts.push(part);
      part = "";
    } else part += ch;
  }
  parts.push(part);
  return parts;
}

/** The call whose brackets the caret is directly in: its `(` and name. */
function callAround(state: EditorState): { open: number; name: string } | null {
  const { head, empty } = state.selection.main;
  if (!empty) return null;
  const from = Math.max(0, head - REACH);
  const text = state.sliceDoc(from, head);
  const i = openParen(text, text.length);
  if (i < 0) return null;
  // Only the call's own line matters for its name: not the whole text before it.
  const lead = text.slice(Math.max(0, i - 200), i);
  const name = CALLEE.exec(lead)?.[1];
  if (!name || NOT_CALLED.has(name) || /\b(def|fn|function|class)\s+$/.test(lead.slice(0, lead.length - name.length))) return null;
  return { open: from + i, name };
}

/** Which of `sig`'s parameters the caret is on: its `name=`'s, else by
 *  the commas before it at the call's own depth. */
function activeParam(state: EditorState, open: number, sig: Signature): number {
  const parts = splitTop(state.sliceDoc(open + 1, state.selection.main.head));
  const index = parts.length - 1;
  const keyword = /^\s*([\p{L}_][\p{L}\p{N}_]*)\s*=(?!=)/u.exec(parts[index]!)?.[1];
  if (keyword) {
    const at = sig.params.findIndex((p) => paramName(p) === keyword);
    if (at >= 0) return at;
  }
  // Past a `*args`, every further one is it; skip `/` and `*` separator markers.
  let posIndex = 0;
  for (let i = 0; i < sig.params.length; i++) {
    const p = sig.params[i]!.trim();
    if (p === "/" || p === "*") continue;
    if (/^\*[^*]/.test(p)) return i;
    if (posIndex === index) return i;
    posIndex++;
  }
  return sig.params.length;
}

const paramName = (param: string) => /^[*&\s]*(?:mut\s+)?([\p{L}_][\p{L}\p{N}_]*)/u.exec(param)?.[1] ?? "";

/** `params` without a method's receiver (`self`, `&mut self`). */
export const withoutReceiver = (params: string[]) => (params[0] && RECEIVER.test(params[0].trim()) ? params.slice(1) : params);

/** A parameter list's parts, split at its own commas (`a: dict[str, int], b`). */
export const splitParams = (list: string): string[] => splitTop(list, "([{<", ")]}>").map((p) => p.trim()).filter(Boolean);

/** Whether a function with `params` is given arguments (not just a
 *  method's receiver, or a `/` or `*` marker). */
export const takesArguments = (params: string[]) => withoutReceiver(params).some((p) => p !== "/" && p !== "*");

interface Shown {
  open: number;
  sig: Signature;
}

const show = StateEffect.define<Shown | null>();

const shown = StateField.define<Shown | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(show)) return e.value;
    if (!value || !tr.docChanged) return value;
    const open = tr.changes.mapPos(value.open, 1);
    return tr.state.sliceDoc(open, open + 1) === "(" ? { ...value, open } : null;
  },
  provide: (f) => showTooltip.compute([f], (state): Tooltip | null => {
    const value = state.field(f);
    if (!value) return null;
    return {
      pos: value.open,
      above: true,
      strictSide: true,
      arrow: false,
      create: (view) => {
        const dom = document.createElement("div");
        dom.className = "cm-signature";
        let lastSig: Signature | null = null;
        let lastActive = -1;
        const draw = (s: EditorState) => {
          const now = s.field(f);
          if (!now) return;
          const active = activeParam(s, now.open, now.sig);
          if (now.sig === lastSig && active === lastActive) return;
          lastSig = now.sig;
          lastActive = active;
          // The function's own name: `get`, not `d.get`.
          dom.replaceChildren(now.sig.name.split(/\.|::/).pop() ?? now.sig.name, "(");
          now.sig.params.forEach((p, i) => {
            if (i) dom.append(", ");
            const span = dom.appendChild(document.createElement("span"));
            if (i === active) span.className = "cm-signature-active";
            span.textContent = p;
          });
          dom.append(")");
        };
        draw(view.state);
        return { dom, update: (u: ViewUpdate) => (u.docChanged || u.selectionSet ? draw(u.state) : undefined) };
      },
    };
  }),
});

/** Asks for the signature as the caret enters a call; drops it as it leaves. */
const follow = ViewPlugin.fromClass(
  class {
    /** The call last asked about (its `(`), so each is asked once. */
    asked = -1;
    constructor(readonly view: EditorView) {}
    update(u: ViewUpdate) {
      if (!u.docChanged && !u.selectionSet) return;
      const given = u.state.facet(signatures);
      const call = given?.where(u.state) ? callAround(u.state) : null;
      const current = u.state.field(shown);
      if (!call) {
        this.asked = -1;
        if (current) queueMicrotask(() => this.view.dispatch({ effects: show.of(null) }));
        return;
      }
      if (current?.open === call.open || this.asked === call.open) return;
      this.asked = call.open;
      const { view } = this;
      void given!.source(u.state, call.open, call.name, view)
        .catch(() => null)
        .then((sig) => {
          const still = callAround(view.state);
          if (still?.open !== call.open || this.asked !== call.open) return;
          view.dispatch({ effects: show.of(sig && { open: call.open, sig }) });
        });
    }
  },
);

/** The signature line, from `source`, for calls where `where` says (by
 *  default anywhere). */
export function signatureLine(source: SignatureSource, where: (state: EditorState) => boolean = () => true): Extension {
  return [
    signatures.of({ source, where }),
    shown,
    follow,
    keymap.of([
      {
        key: "Escape",
        run: (view) => {
          if (view.state.field(shown)) view.dispatch({ effects: show.of(null) });
          return false;
        },
      },
    ]),
  ];
}
