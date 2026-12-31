// The one rule that keeps formatting safe: changing spaces or bullets must leave
// a note's Markdown reading as it did. Rather than guess which characters could
// become a link, bold, a list or a rule, the note is read again with the changes.
import { TreeFragment, type Tree } from "@lezer/common";
import { applyChanges, type TextChange } from "../textChange";
import { orchidMarkdownParser as parser } from "./syntax";

/** What `tree` makes of `text`: each node, and the characters it holds, not counting
 *  spaces, hyphens after a letter (one that broke a word at a line's end goes) or the `>`s of quotes (a blank line in one has them too), nor the nodes named `skip`. */
function reading(tree: Tree, text: string, skip?: string): (string | number)[] {
  // How many of them come before each place in the text.
  const ink = new Uint32Array(text.length + 1).fill(1, 1);
  for (const { index } of text.matchAll(/\s|(?<=\p{L})-/gu)) ink[index + 1] = 0;
  tree.iterate({ enter: ({ name, from }) => void (name === "QuoteMark" && (ink[from + 1] = 0)) });
  for (let i = 1; i < ink.length; i++) ink[i] += ink[i - 1];
  const nodes: (string | number)[] = [];
  tree.iterate({ enter: ({ name, from, to }) => void (name !== "QuoteMark" && name !== skip && nodes.push(name, ink[from], ink[to])) });
  return nodes;
}

/** Where `changes` are, before and after them: the rest needs no new parse. */
function ranges(changes: TextChange[]) {
  let moved = 0;
  return changes.map(({ from, to, insert }) => {
    const fromB = from + moved;
    moved += insert.length - (to - from);
    return { fromA: from, toA: to, fromB, toB: fromB + insert.length };
  });
}

/** The changes in `groups` (each made whole or not at all) that leave `text`,
 *  parsed as `tree`, reading as it does, in document order; and the parse after them.
 *  Nodes named `skip` may change (paragraphs, when they are joined). */
export function sameReading(text: string, tree: Tree, groups: TextChange[][], skip?: string): { changes: TextChange[]; tree: Tree } {
  let kept: { changes: TextChange[]; tree: Tree } = { changes: [], tree };
  if (!groups.length) return kept;
  const before = reading(tree, text, skip);
  const fragments = TreeFragment.addTree(tree);
  const add = (from: number, to: number) => {
    const changes = [...kept.changes, ...groups.slice(from, to).flat()].sort((a, b) => a.from - b.from);
    const changed = applyChanges(text, changes);
    const after = parser.parse(changed, TreeFragment.applyChanges(fragments, ranges(changes)));
    const now = reading(after, changed, skip);
    if (now.length === before.length && now.every((part, i) => part === before[i])) kept = { changes, tree: after };
    else if (to - from > 1) {
      const middle = (from + to) >> 1;
      add(from, middle);
      add(middle, to);
    }
  };
  add(0, groups.length);
  return kept;
}
