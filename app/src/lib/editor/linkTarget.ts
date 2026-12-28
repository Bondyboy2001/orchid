import type { SyntaxNode } from "@lezer/common";

export interface LinkTarget {
  /** `markdown` is `[text](path)`, resolved relative to the note; `tag` is
   *  a `#tag` (its target without the `#`). */
  kind: "wiki" | "embed" | "markdown" | "url" | "tag";
  /** Target as written (may include `#subpath`; a Markdown link's still
   *  percent-encoded, see `splitLink`), or the URL. */
  target: string;
}

/** The address of a `Link`, `Autolink` or bare `URL` node, without the `<…>`
 *  it may sit in; null for a link without one (`[text]`, `[text][ref]`), and
 *  for a URL that is only part of another node. */
export function hrefOf(node: SyntaxNode, slice: (from: number, to: number) => string): string | null {
  let url: SyntaxNode | null = node;
  if (node.name === "Link") url = node.getChild("URL");
  else if (node.name === "Autolink") url = node.getChild("URL") ?? node;
  else if (/^(?:Link|Image|Autolink|LinkReference)$/.test(node.parent?.name ?? "")) return null;
  return url && slice(url.from, url.to).replace(/^<(.*)>$/, "$1");
}
