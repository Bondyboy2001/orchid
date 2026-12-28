// The corrections shown in a piece of writing: the words struck through and
// what they should be beside them, only drawn, so the text stays as it was
// written until one is taken. Typing over one takes it away.
import { isolateHistory } from "@codemirror/commands";
import { type Extension, StateEffect, StateField } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, WidgetType } from "@codemirror/view";
import type { Fix } from "./correct";

/** A fix by where it is in the note. */
export interface Shown {
  from: number;
  to: number;
  fix: Fix;
}

interface Listener {
  code: string;
  onpick(shown: Shown, rect: DOMRect): void;
  onedit(): void;
}

const show = StateEffect.define<readonly Shown[]>();

class Right extends WidgetType {
  constructor(readonly text: string, readonly index: number, readonly before: boolean) {
    super();
  }
  override eq(other: Right) {
    return other.text === this.text && other.index === this.index && other.before === this.before;
  }
  toDOM(view: EditorView) {
    const el = document.createElement("span");
    el.className = `cm-fix cm-fix-right${this.before ? " cm-fix-before" : ""}`;
    el.dataset.fix = String(this.index);
    el.lang = listeners.get(view)?.code ?? "";
    el.textContent = this.text;
    return el;
  }
  override ignoreEvent() {
    return false;
  }
}

function drawn(all: readonly Shown[]): DecorationSet {
  return Decoration.set(
    all.flatMap(({ from, to, fix }, i) => {
      const right = fix.insert.trim();
      return [
        ...(from < to ? [Decoration.mark({ class: "cm-fix cm-fix-wrong", attributes: { "data-fix": String(i) } }).range(from, to)] : []),
        ...(right ? [Decoration.widget({ widget: new Right(right, i, /\s$/.test(fix.insert)), side: from < to ? 1 : -1 }).range(to)] : []),
      ];
    }),
    true,
  );
}

const shownField = StateField.define<{ all: readonly Shown[]; marks: DecorationSet }>({
  create: () => ({ all: [], marks: Decoration.none }),
  update(value, tr) {
    let { all, marks } = value;
    if (tr.docChanged && all.length) {
      const left = all.flatMap((s) => (tr.changes.touchesRange(s.from, s.to) ? [] : [{ ...s, from: tr.changes.mapPos(s.from), to: tr.changes.mapPos(s.to) }]));
      // Moved, not drawn again, as the text beside them is typed.
      marks = left.length === all.length ? marks.map(tr.changes) : drawn(left);
      all = left;
    }
    for (const effect of tr.effects) if (effect.is(show)) [all, marks] = [effect.value, drawn(effect.value)];
    return all === value.all ? value : { all, marks };
  },
  provide: (field) => EditorView.decorations.from(field, (value) => value.marks),
});

/** Who's told of each view's clicks and edits. */
const listeners = new WeakMap<EditorView, Listener>();

const extension: Extension = [
  shownField,
  EditorView.baseTheme({
    ".cm-fix": { cursor: "pointer" },
    ".cm-fix-wrong, .cm-fix-wrong *": { color: "var(--danger)", textDecoration: "line-through" },
    ".cm-fix-right": { marginLeft: "0.25em", color: "var(--success)", fontWeight: "600" },
    // Missing before a word: the space is on that side.
    ".cm-fix-before": { margin: "0 0.25em 0 0" },
  }),
  EditorView.updateListener.of((update) => {
    if (update.docChanged) listeners.get(update.view)?.onedit();
  }),
  EditorView.domEventHandlers({
    click(e, view) {
      // Words being selected, to type over say, aren't asked about.
      if (!view.state.selection.main.empty) return;
      const el = e.target instanceof Element ? e.target.closest<HTMLElement>(".cm-fix") : null;
      const shown = el && shownIn(view)[Number(el.dataset.fix)];
      if (shown) listeners.get(view)?.onpick(shown, el.getBoundingClientRect());
    },
  }),
];

export const shownIn = (view: EditorView): readonly Shown[] => view.state.field(shownField, false)?.all ?? [];

export function showFixes(view: EditorView, all: readonly Shown[]) {
  const had = shownIn(view);
  if (had.length === all.length && had.every((s, i) => s.from === all[i]!.from && s.to === all[i]!.to && s.fix === all[i]!.fix)) return;
  view.dispatch({ effects: show.of(all) });
}

/** Show fixes in `view`, until the function returned is called. */
export function fixesIn(view: EditorView, listener: Listener): () => void {
  listeners.set(view, listener);
  if (!view.state.field(shownField, false)) view.dispatch({ effects: StateEffect.appendConfig.of(extension) });
  return () => {
    if (listeners.get(view) !== listener) return;
    listeners.delete(view);
    showFixes(view, []);
  };
}

/** Put `shown` right in the text, as an undo step of its own. */
export function takeFix(view: EditorView, { from, to, fix }: Shown) {
  view.dispatch({ changes: { from, to, insert: fix.insert }, selection: { anchor: from + fix.insert.length }, userEvent: "input", annotations: isolateHistory.of("full") });
  view.focus();
}
