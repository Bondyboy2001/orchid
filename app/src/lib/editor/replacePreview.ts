import { type Extension, StateEffect, StateField } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, WidgetType } from "@codemirror/view";

interface Preview {
  from: number;
  to: number;
  text: string;
}

const setPreview = StateEffect.define<Preview | null>();

class NewText extends WidgetType {
  constructor(readonly text: string) {
    super();
  }
  eq(other: NewText) {
    return other.text === this.text;
  }
  toDOM() {
    const span = document.createElement("span");
    span.className = "cm-replace-new";
    span.textContent = this.text;
    return span;
  }
}

const previewField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(set, tr) {
    for (const e of tr.effects) {
      if (!e.is(setPreview)) continue;
      const p = e.value;
      if (!p) return Decoration.none;
      const marks = [Decoration.widget({ widget: new NewText(p.text), side: 1 }).range(p.to)];
      if (p.to > p.from) marks.unshift(Decoration.mark({ class: "cm-replace-old" }).range(p.from, p.to));
      return Decoration.set(marks);
    }
    return tr.docChanged ? Decoration.none : set;
  },
  provide: (f) => EditorView.decorations.from(f),
});

const previewing = EditorView.editorAttributes.compute([previewField], (state): Record<string, string> =>
  state.field(previewField).size ? { class: "cm-replace-previewing" } : {},
);

const previewTheme = EditorView.baseTheme({
  "&.cm-replace-previewing .cm-selectionBackground": { background: "transparent !important" },
  ".cm-replace-old": {
    color: "var(--fg-faint)",
    textDecoration: "line-through",
    textDecorationColor: "color-mix(in srgb, var(--danger) 60%, transparent)",
    background: "color-mix(in srgb, var(--danger) 8%, transparent)",
  },
  ".cm-replace-new": {
    whiteSpace: "pre-wrap",
    background: "color-mix(in srgb, var(--success) 12%, transparent)",
    borderRadius: "2px",
  },
});

const extension: Extension = [previewField, previewing, previewTheme];

/** Where `text` is in the note now: at `from`…`to` if it is still there,
 *  else its nearest copy (the note was edited since); null if it's gone. */
export function findSelected(doc: string, text: string, from: number, to: number): { from: number; to: number } | null {
  if (doc.slice(from, to) === text) return { from, to };
  if (!text) return null;
  const left = doc.lastIndexOf(text, from);
  const right = doc.indexOf(text, from);
  const best = right < 0 || (left >= 0 && from - left <= right - from) ? left : right;
  return best < 0 ? null : { from: best, to: best + text.length };
}

/** Show `text` in place of `from`…`to` (null: put the preview away). */
export function previewReplace(view: EditorView, preview: Preview | null) {
  const effects: StateEffect<unknown>[] = [];
  if (!view.state.field(previewField, false)) {
    if (!preview) return;
    effects.push(StateEffect.appendConfig.of(extension));
  }
  effects.push(setPreview.of(preview));
  if (preview) effects.push(EditorView.scrollIntoView(preview.from, { y: "nearest" }));
  view.dispatch({ effects });
}

/** A reply as text to put in a note: a reply that is one fenced block or
 *  one quote gives what is inside it. */
export function replyText(reply: string): string {
  const text = reply.trim();
  const fenced = /^(`{3,}|~{3,})[^\n]*\n([\s\S]*?)\n\1$/.exec(text);
  if (fenced) return fenced[2];
  const lines = text.split("\n");
  if (lines.every((l) => /^>\s?/.test(l))) return lines.map((l) => l.replace(/^>\s?/, "")).join("\n");
  return text;
}
