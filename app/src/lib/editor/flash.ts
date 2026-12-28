// A brief highlight over text that changed from outside the editor (the
// copilot's agent, another app), so the user sees what moved. It fades out on
// its own and follows later edits until then.
import { StateEffect, StateField, type Extension, type TransactionSpec } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView } from "@codemirror/view";

/** How long a highlight stays, in ms (the fade is CSS, in the last part). */
export const FLASH_MS = 1800;

const add = StateEffect.define<{ from: number; to: number; id: number }>();
const remove = StateEffect.define<number>();

let nextId = 1;

const field = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(marks, tr) {
    marks = marks.map(tr.changes);
    for (const e of tr.effects) {
      if (e.is(add) && e.value.to > e.value.from) {
        const mark = Decoration.mark({ class: "cm-flash", attributes: { "data-flash": String(e.value.id) } });
        marks = marks.update({ add: [mark.range(e.value.from, e.value.to)] });
      } else if (e.is(remove)) {
        const id = String(e.value);
        marks = marks.update({ filter: (_f, _t, d) => d.spec.attributes?.["data-flash"] !== id });
      }
    }
    return marks;
  },
  provide: (f) => EditorView.decorations.from(f),
});

const theme = EditorView.baseTheme({
  ".cm-flash": {
    backgroundColor: "var(--mark)",
    borderRadius: "3px",
    padding: "0.08em 0",
    boxDecorationBreak: "clone",
    WebkitBoxDecorationBreak: "clone",
    animation: `cm-flash-fade ${FLASH_MS}ms ease-in forwards`,
  },
  "@keyframes cm-flash-fade": {
    "0%, 60%": { backgroundColor: "var(--mark)" },
    "100%": { backgroundColor: "transparent" },
  },
});

export const flashChanges: Extension = [field, theme];

/** Dispatch `spec` with `from`–`to` (in the text it leaves) highlighted for a moment. */
function dispatchFlash(view: EditorView, from: number, to: number, { effects = [], ...spec }: TransactionSpec & { effects?: StateEffect<unknown>[] }) {
  const id = nextId++;
  const flashing = !!view.state.field(field, false);
  view.dispatch({ ...spec, effects: flashing ? [add.of({ from, to, id }), ...effects] : effects });
  if (!flashing) return;
  setTimeout(() => {
    // The view may be gone (tab closed) by now.
    if (view.state.field(field, false)) view.dispatch({ effects: remove.of(id) });
  }, FLASH_MS);
}

/** Highlight `from`–`to` in `view` for a moment, with `effects` (a scroll)
 *  and optional `selection` in the same transaction. */
export function flashRange(
  view: EditorView,
  from: number,
  to: number,
  effects: StateEffect<unknown>[] = [],
  selection?: { anchor: number; head?: number },
) {
  dispatchFlash(view, from, to, { ...(selection ? { selection } : {}), effects });
}

/** Bring `pos` to the middle of the editor and highlight its line for a moment. */
export function flashLine(view: EditorView, pos: number) {
  const line = view.state.doc.lineAt(pos);
  flashRange(view, line.from, line.to, [EditorView.scrollIntoView(pos, { y: "center" })]);
}

/** Apply `change` to `view` with the inserted text highlighted for a moment,
 *  brought into view if `reveal`. Extra transaction fields (annotations) go in `spec`. */
export function dispatchFlashing(view: EditorView, changes: { from: number; to: number; insert: string }, spec: Pick<TransactionSpec, "annotations"> = {}, reveal = false) {
  const { from, insert } = changes;
  const effects = reveal ? [EditorView.scrollIntoView(from, { y: "nearest", yMargin: 80 })] : [];
  dispatchFlash(view, from, from + insert.length, { ...spec, changes, effects });
}
