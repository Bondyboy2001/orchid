// Tags as the core reads them (`#tag`, nested `#a/b`), for the `tag:` search
// filters. No DOM.

/** Case-folded tag, for comparing. */
export const foldTag = (t: string) => t.normalize("NFC").toLowerCase();

/** A tag's characters, as the core's `is_tag_char`: letters, digits, combining
 *  marks, `_`, `-`, `/` (a regex class, for building patterns). */
export const TAG_CHAR = String.raw`[\p{L}\p{N}\p{M}_\-/]`;

const TAG_NAME = new RegExp(`^${TAG_CHAR}+$`, "u");

/** Tag characters only, not only digits (`#2024` is no tag). */
export const isTagName = (n: string) => TAG_NAME.test(n) && !/^\d+$/.test(n);

/** Split a search into tag filters (folded, no `#`) and the other words:
 *  `#tag`, `tag:tag` and `tag:#tag` are filters. */
export function splitTagQuery(query: string): { tags: string[]; words: string } {
  const tags: string[] = [];
  const words: string[] = [];
  for (const piece of query.split(/\s+/).filter(Boolean)) {
    const raw = /^tag:/i.test(piece) ? piece.slice(4) : piece.startsWith("#") ? piece.slice(1) : null;
    const name = raw?.replace(/^#/, "").replace(/^\/+|\/+$/g, "");
    if (name && isTagName(name)) tags.push(foldTag(name));
    else words.push(piece);
  }
  return { tags, words: words.join(" ") };
}
