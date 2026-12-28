// Positions read from a document once, then carried across edits: the sum of
// the changes since is kept beside them and applied as each is looked at.
import { type ChangeDesc, StateField, type Text, type Transaction } from "@codemirror/state";

/** `pos` after the `pending` changes, if any. */
export const mapped = (pending: ChangeDesc | null, pos: number, side: 1 | -1): number => (pending ? pending.mapPos(pos, side) : pos);

/** The first of `n` sorted items that `reached` holds for (`n` if none). */
export function firstIndex(n: number, reached: (i: number) => boolean): number {
  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (reached(mid)) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/** An index as it was read, and the changes its positions haven't had yet. */
interface Carried<T> {
  index: T;
  pending: ChangeDesc | null;
}

/** One changed range (`A` before the edit, `B` after), with the index as it was before. */
interface IndexEdit<T> extends Carried<T> {
  tr: Transaction;
  fromA: number;
  toA: number;
  fromB: number;
  toB: number;
}

const carriers: ((tr: Transaction) => void)[] = [];

/** Keeps every `carriedIndex` across edits that don't touch it. */
export const carryIndexes = StateField.define<null>({
  create: () => null,
  update: (_, tr) => {
    if (tr.docChanged) for (const carry of carriers) carry(tr);
    return null;
  },
});

/** What a whole document holds of some kind, read once and then carried across
 *  the edits that leave it as it is, so typing doesn't read the document again. */
export function carriedIndex<T>(rules: {
  scan(doc: Text): T;
  /** Whether a changed range could add, remove or change an entry. */
  touches(edit: IndexEdit<T>): boolean;
  /** `index` with its positions moved by `changes`. */
  move(index: T, changes: ChangeDesc): T;
  /** Whether it holds no positions. */
  empty(index: T): boolean;
}) {
  const cache = new WeakMap<Text, Carried<T>>();
  /** The index with its positions still to be moved (`mapped`): for a few of many. */
  const raw = (doc: Text): Carried<T> => {
    let entry = cache.get(doc);
    if (!entry) cache.set(doc, (entry = { index: rules.scan(doc), pending: null }));
    return entry;
  };
  carriers.push((tr) => {
    const entry = cache.get(tr.startState.doc);
    if (!entry) return;
    let touched = false;
    tr.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
      touched ||= rules.touches({ ...entry, tr, fromA, toA, fromB, toB });
    });
    if (touched) return;
    const { index, pending } = entry;
    cache.set(tr.state.doc, rules.empty(index) ? entry : { index, pending: pending ? pending.composeDesc(tr.changes) : tr.changes.desc });
  });
  return {
    raw,
    /** The index with its positions moved to where they are in `doc`. */
    of(doc: Text): T {
      const entry = raw(doc);
      if (entry.pending) {
        entry.index = rules.move(entry.index, entry.pending);
        entry.pending = null;
      }
      return entry.index;
    },
  };
}

/** The whole lines a changed range is on, before and after the edit. */
export function changedLines({ tr, fromA, toA, fromB, toB }: IndexEdit<unknown>) {
  const lines = (doc: Text, from: number, to: number) => {
    const start = doc.lineAt(from).from;
    return { from: start, text: doc.sliceString(start, doc.lineAt(to).to) };
  };
  return { before: lines(tr.startState.doc, fromA, toA), after: lines(tr.state.doc, fromB, toB) };
}
