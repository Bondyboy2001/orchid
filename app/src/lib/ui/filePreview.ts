// What a file's preview shows, for a hovered link's card and Go to file.
import type { Orchid } from "../app.svelte";
import { extensionOf, isImage, isNote, isPdf, isText, isWebLink } from "../paths";
import { slicePreview } from "./linkPreview";

export type FilePreview = { path: string; subpath: string } & (
  | { kind: "note"; content: string }
  | { kind: "code"; content: string; lang: string }
  | { kind: "image"; url: string }
  | { kind: "pdf"; page: number; url: string }
  | { kind: "empty" }
);

/** The preview of `path`, at `subpath` or `line` of it if given and with at
 *  most about `maxChars` of its text; null if it can't be read. */
export async function loadFilePreview(
  app: Orchid,
  path: string,
  { subpath = "", line, maxChars }: { subpath?: string; line?: number; maxChars?: number } = {},
): Promise<FilePreview | null> {
  const at = { path, subpath };
  if (isImage(path)) return { ...at, kind: "image", url: app.fileUrl(path) };
  if (isPdf(path)) {
    const page = /^page=(\d+)$/i.exec(subpath);
    return { ...at, kind: "pdf", page: page ? Math.max(1, Number(page[1])) : 1, url: app.fileUrl(path) };
  }
  if (isWebLink(path)) {
    const url = await app.webLinkUrl(path).catch(() => null);
    return url ? { ...at, kind: "note", content: `<${url}>` } : { ...at, kind: "empty" };
  }
  if (!isNote(path) && !isText(path)) return { ...at, kind: "empty" };
  const text = await app.textOf(path).catch(() => null);
  if (text === null) return null;
  const { content } = isNote(path) ? slicePreview(text, subpath, maxChars, line) : slicePreview(text, "", Math.min(maxChars ?? 6000, 6000));
  if (!content) return { ...at, kind: "empty" };
  return isNote(path) ? { ...at, kind: "note", content } : { ...at, kind: "code", content, lang: extensionOf(path) };
}
