// Contiguous matching for completion lists (TeX and code): what's typed must
// appear as typed, never as scattered letters.
import { closeCompletion, type Completion, selectedCompletion } from "@codemirror/autocomplete";
import { type EditorState, Prec } from "@codemirror/state";
import { type EditorView, keymap } from "@codemirror/view";

/** Whether `name` holds `q` (lowercased) anywhere. */
const holds = (name: string, q: string, lower = name.toLowerCase()) => lower.includes(q);

/** `options` whose label, past its first `skip` characters, starts with
 *  `query` as typed, then those starting with it in another case, then those
 *  `inside` accepts (given the name as written, the lowercased query, and the
 *  lowercased name; by default, holding it anywhere), each in list order. */
export function matching(
  options: readonly Completion[],
  query: string,
  skip = 0,
  inside: (name: string, q: string, lower: string) => boolean = holds,
): Completion[] {
  const q = query.toLowerCase();
  const [exact, folded, within]: Completion[][] = [[], [], []];
  for (const o of options) {
    const name = o.label.slice(skip);
    if (name.startsWith(query)) {
      exact.push(o);
      continue;
    }
    const lower = name.toLowerCase();
    if (lower.startsWith(q)) folded.push(o);
    else if (inside(name, q, lower)) within.push(o);
  }
  return [...exact, ...folded, ...within];
}

/** Whether `typed` is the first option in full with nothing longer starting
 *  so: then the list offers nothing, and Enter is a new line. */
export const typedInFull = (options: readonly Completion[], typed: string) =>
  options[0]?.label === typed && !options[1]?.label.startsWith(typed);

/** Completions with a custom `apply` function that still insert only their
 *  `label` verbatim when their predicate returns true at `(state, pos)`. */
export const plainInsert = new WeakMap<Completion, (state: EditorState, pos: number) => boolean>();

/** Enter with the highlighted name already typed in full before the caret
 *  (`data` beside `data_clean`), when taking it would add nothing: the list
 *  closes and Enter is a new line. Tab still takes it. Goes before
 *  `autocompletion()`, whose Enter it must run ahead of. */
export const enterTypedInFull = Prec.highest(
  keymap.of([
    {
      key: "Enter",
      run: (view: EditorView) => {
        const option = selectedCompletion(view.state);
        if (!option) return false;
        const { head } = view.state.selection.main;
        const plain =
          option.apply === undefined
            ? true
            : typeof option.apply === "string"
              ? option.apply === option.label
              : (plainInsert.get(option)?.(view.state, head) ?? false);
        if (!plain) return false;
        if (head < option.label.length || view.state.sliceDoc(head - option.label.length, head) !== option.label) return false;
        if (
          head > option.label.length
          && /^[\p{L}\p{N}_$]/u.test(option.label)
          && /[\p{L}\p{N}_$]/u.test(view.state.sliceDoc(head - option.label.length - 1, head - option.label.length))
        ) {
          return false;
        }
        closeCompletion(view);
        return false;
      },
    },
  ]),
);

/** Where `q` (lowercased) starts one of `name`'s words after its first
 *  (after `_`, `.` or `::`, or a capital after a small letter); -1 if nowhere. */
export function wordStartAt(name: string, q: string, lower = name.toLowerCase()): number {
  for (let i = lower.indexOf(q, 1); i > 0; i = lower.indexOf(q, i + 1)) {
    const before = name[i - 1]!;
    if (before === "_" || before === "." || before === ":" || (/\p{Ll}/u.test(before) && /\p{Lu}/u.test(name[i]!))) return i;
  }
  return -1;
}

export const WORD_BEFORE = /[\p{L}\p{N}_$]*$/u;
export const ACCEPT_AGAIN_MS = 80;
