// Pasted and dropped files: where a note's
// images go and what they're called, and the link to insert for a file.
// No DOM, no I/O.
import { ATTACHMENTS, displayName, extensionOf, fileName, fold, isImage, isMarkdown, isPdf, parentOf, stem, under } from "./paths";

/** Trim spaces and trailing slashes from a folder (`a/b/` -> `a/b`). */
export const trimFolder = (folder: string) => folder.trim().replace(/\/+$/, "");

/** A path the vault can hold: relative, no empty parts, none starting with
 *  `.` (hidden, which the core refuses), no backslashes or NULs. */
export const isRelativePath = (path: string) =>
  !path.startsWith("/") && !/[\\\0]/.test(path) && path.split("/").every((p) => p !== "" && !p.startsWith("."));

const IMAGE_TYPES: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/svg+xml": "svg",
  "image/avif": "avif",
  "image/bmp": "bmp",
  "image/tiff": "tiff",
  "image/heic": "heic",
};

/** The hidden folder for `note`'s images, mirroring the note's folder. */
const imagesFolderOf = (note: string) => (parentOf(note) ? `${ATTACHMENTS}/${parentOf(note)}` : ATTACHMENTS);

/** Where an image pasted into `note` goes: named after the note in the
 *  hidden folder (`Maths/Lecture.md` → `.attachments/Maths/Lecture.png`);
 *  the vault numbers it (`Lecture 1.png`, …) if that's taken. */
export const noteImagePath = (note: string, ext: string) => `${imagesFolderOf(note)}/${displayName(note)}.${ext}`;

/** Where `image`, one of a note's images named after it, goes when the note
 *  is renamed or moved from `from` to `to`; null for anything else (not in
 *  the hidden folder, not an image, or named otherwise). */
export function followedImagePath(image: string, from: string, to: string): string | null {
  if (!under(image, ATTACHMENTS) || !isImage(image)) return null;
  const ext = extensionOf(image);
  const stem = fileName(image).slice(0, fileName(image).length - ext.length);
  const old = displayName(from);
  // `Plan` or `Plan 2`: keep the number.
  const suffix = stem === old ? "" : /^ \d+$/.test(stem.slice(old.length)) && stem.startsWith(old) ? stem.slice(old.length) : null;
  return suffix === null ? null : `${imagesFolderOf(to)}/${displayName(to)}${suffix}${ext}`;
}

/** File extension for an image's MIME type (PNG when unknown). */
export const imageExtension = (type: string) => IMAGE_TYPES[type.toLowerCase()] ?? "png";

/** Files Obsidian shows inline when embedded: images, audio, video, PDFs. */
const embeddable = (path: string) =>
  isImage(path) || isPdf(path) || /^\.(mp3|wav|m4a|ogg|flac|webm|mp4|mov|ogv)$/.test(extensionOf(path).toLowerCase());

/** Which of same-named `candidates` a bare `[[name]]` written in `from`
 *  resolves to: same folder first, then the shortest path. */
function preferredTarget(candidates: readonly string[], from: string): string {
  const dir = fold(parentOf(from));
  const here = (p: string) => Number(fold(parentOf(p)) === dir);
  return [...candidates].sort((a, b) => here(b) - here(a) || a.length - b.length || (a < b ? -1 : 1))[0];
}

/** What to write in a link to `path` from note `from`: the bare name when it
 *  resolves to `path` (Obsidian's "shortest path when possible"), otherwise
 *  the vault path; notes without `.md`. `sameName` are the vault's files with
 *  that file name (any case), `path` included. */
export function linkTarget(path: string, from: string, sameName: readonly string[]): string {
  const others = sameName.filter((p) => fold(p) !== fold(path));
  const bare = others.length === 0 || fold(preferredTarget([path, ...others], from)) === fold(path);
  const target = bare ? fileName(path) : path;
  if (!isMarkdown(path)) return target;
  // A note named like `a.md.md` keeps its .md: `[[a.md]]` would mean `a.md`.
  const stem = target.slice(0, -3);
  return isMarkdown(stem) ? target : stem;
}

/** A link to page `page` of PDF `path`, labelled with its name and page:
 *  `[[book.pdf#page=97|book, p. 97]]`, by its path when another file shares
 *  its name. It may be pasted into any note, so it's written as from the
 *  vault's top. */
export const pdfPageLink = (path: string, page: number, sameName: readonly string[]) =>
  `[[${linkTarget(path, "", sameName)}#page=${page}|${stem(path)}, p. ${page}]]`;

/** Text selected in a PDF as a Markdown quote, its page link under it. The
 *  PDF's line breaks go (a hyphen that split a word with them too), so it
 *  reads as one paragraph; a blank line between paragraphs stays. */
export function pdfQuote(text: string, link: string): string {
  const paragraphs = text
    .replace(/\r\n?/g, "\n")
    .split(/\n\s*\n/)
    .map((p) => p.replace(/([a-z])-\n([a-z])/g, "$1$2").replace(/\s+/g, " ").trim())
    .filter(Boolean);
  return `${paragraphs.map((p) => `> ${p}`).join("\n>\n")}\n>\n> ${link}\n`;
}

/** The link to insert for a pasted or dropped file: an embed for media
 *  (`![[pic.png]]`), a plain link for notes and other files. */
export const linkFor = (path: string, from: string, sameName: readonly string[]) =>
  `${embeddable(path) ? "!" : ""}[[${linkTarget(path, from, sameName)}]]`;
