// Syntax nodes whose text isn't prose, and whether a position is in one.
import type { SyntaxNode, Tree } from "@lezer/common";

/** Shown as written: nothing in one is Markdown. */
export const LITERAL = ["FencedCode", "CodeBlock", "CodeText", "HTMLBlock", "CommentBlock", "Frontmatter"];

/** Everything a tag or a command can't be typed in. */
export const NOT_PROSE = new Set([
  ...LITERAL, "InlineCode", "InlineMath", "BlockMath", "WikiLink", "Embed", "Link", "Image", "URL", "Autolink", "HTMLTag", "Comment",
]);

/** Whether `pos` (towards `side`) is inside a node of `names`. */
export function within(tree: Tree, pos: number, side: -1 | 0 | 1, names: ReadonlySet<string>): boolean {
  for (let node: SyntaxNode | null = tree.resolveInner(pos, side); node; node = node.parent) if (names.has(node.name)) return true;
  return false;
}
