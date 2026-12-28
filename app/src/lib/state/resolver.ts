// Whether a link resolves to a file, answered synchronously in the UI (to
// style links to missing notes). Mirrors the core's resolver (links.rs):
// exact vault path with or without `.md`, else by name anywhere (a partial
// path must match a path's end), relative links (`relativeFirst`) beside
// their note first; case-folded throughout. Notes and attachments count, folders don't.
import {
  extensionOf, fold, isDrawing, isImage, isMarkdown, isPage, isPdf, isSource, isTypeset, joinPath, linkKey, parentOf, withoutExtension,
} from "../paths";

/** A link's target as written, split as the core's `split_target` splits
 *  it (live preview needs the answer at once, without asking the core): the
 *  part that names a file, and the `#subpath` (`#heading`, `#^block`) after
 *  the first `#`. A Markdown href is split before it is percent-decoded, so
 *  `C%23%20notes.md` names `C# notes.md`. Both are tested against
 *  `crates/orchid-core/tests/fixtures/link-targets.json`. */
export function splitLink(raw: string, markdown: boolean): { file: string; subpath: string } {
  const target = markdown
    ? raw.trim().replace(/^<(.*)>$/, "$1")
    : raw.replace(/\\$/, ""); // `[[a\|b]]`, the table-safe alias
  const hash = target.indexOf("#");
  let file = hash < 0 ? target : target.slice(0, hash);
  let subpath = hash < 0 ? "" : target.slice(hash + 1);
  if (markdown) [file, subpath] = [decode(file), decode(subpath)];
  return { file: file.trim(), subpath: subpath.trim() };
}

const HEX = /^[0-9a-f]{2}$/i;
const utf8Enc = new TextEncoder();
const utf8Dec = new TextDecoder();

/** Percent-decode as the core does: each `%xx` becomes its byte and a bad
 *  escape stays as written; bytes that aren't UTF-8 become U+FFFD. */
function decode(s: string): string {
  if (!s.includes("%")) return s;
  try {
    return decodeURIComponent(s);
  } catch {
    // Malformed `%` escape or invalid UTF-8: fall back to lossy byte decoding.
  }
  const bytes = utf8Enc.encode(s);
  const out: number[] = [];
  for (let i = 0; i < bytes.length; i++) {
    const hex = bytes[i] === 0x25 ? String.fromCharCode(bytes[i + 1] ?? 0, bytes[i + 2] ?? 0) : "";
    if (HEX.test(hex)) {
      out.push(parseInt(hex, 16));
      i += 2;
    } else out.push(bytes[i]);
  }
  return utf8Dec.decode(new Uint8Array(out));
}

/** Whether a link is looked up beside its note first: a Markdown link always,
 *  a wikilink when written as `./x` or `../x` (the core's `is_relative`). */
export const relativeFirst = (markdown: boolean, target: string) =>
  markdown || target.startsWith("./") || target.startsWith("../");

/** The vault path, without `.md`, of the note a link written in `from`
 *  names but that doesn't exist: from `from`'s folder when the link is
 *  relative (`relativeFirst`), else from the vault's top, where ⌘O creates.
 *  Null when it names another kind of file (`diagram.png`), or a folder
 *  above the vault. */
export function missingNotePath(raw: string, markdown: boolean, from: string): string | null {
  const { file } = splitLink(raw, markdown);
  if (isOtherFile(file)) return null;
  const path = relativeFirst(markdown, file) && !file.startsWith("/") ? joinPath(parentOf(from), file) : file.replace(/^\/+/, "");
  return path ? (isMarkdown(path) ? withoutExtension(path) : path) : null;
}

/** Whether `file` names a kind of file that isn't a note, by an extension
 *  Orchid opens or one of the usual attachments' (`diagram.png`,
 *  `talk.mp4`). Any other "extension" is part of a note's name:
 *  `Python 3.12`, `Meeting 2026.10.29`, `v1.0 notes`. */
function isOtherFile(file: string): boolean {
  if (isSource(file) && extensionOf(file)) return true;
  return [isImage, isPdf, isTypeset, isPage, isDrawing].some((is) => is(file)) || ATTACHMENT.test(extensionOf(file));
}

/** Attachments Orchid has no view for: sound, video, office files, archives. */
const ATTACHMENT = /^\.(mp3|m4a|wav|aiff?|flac|ogg|mp4|m4v|mov|webm|mkv|avi|docx?|xlsx?|pptx?|key|numbers|pages|odt|ods|odp|zip|gz|tgz|rar|7z|dmg|epub)$/i;

export class LinkIndex {
  /** Folded path -> path. */
  #byPath = new Map<string, string>();
  /** `linkKey` -> single folded path, or Set when multiple files share that key. */
  #byKey = new Map<string, string | Set<string>>();

  insert(path: string) {
    const folded = fold(path);
    if (this.#byPath.has(folded)) return;
    this.#byPath.set(folded, path);
    const last = folded.slice(folded.lastIndexOf("/") + 1);
    const key = last.endsWith(".md") ? last.slice(0, -3) : last;
    const existing = this.#byKey.get(key);
    if (existing === undefined) {
      this.#byKey.set(key, folded);
    } else if (typeof existing === "string") {
      if (existing !== folded) this.#byKey.set(key, new Set([existing, folded]));
    } else {
      existing.add(folded);
    }
  }

  remove(path: string) {
    const folded = fold(path);
    if (!this.#byPath.delete(folded)) return;
    const last = folded.slice(folded.lastIndexOf("/") + 1);
    const key = last.endsWith(".md") ? last.slice(0, -3) : last;
    const existing = this.#byKey.get(key);
    if (existing === undefined) return;
    if (typeof existing === "string") {
      if (existing === folded) this.#byKey.delete(key);
    } else {
      existing.delete(folded);
      if (existing.size === 0) this.#byKey.delete(key);
      else if (existing.size === 1) this.#byKey.set(key, existing.values().next().value!);
    }
  }

  clear() {
    this.#byPath.clear();
    this.#byKey.clear();
  }

  /** Whether another file has `path`'s name (any case, any folder). */
  sharesName(path: string): boolean {
    const existing = this.#byKey.get(linkKey(path));
    return existing instanceof Set && existing.size > 1;
  }

  #exact(target: string): boolean {
    const folded = fold(target);
    return this.#byPath.has(folded) || this.#byPath.has(`${folded}.md`);
  }

  /** Whether `target` (as written in note `from`, any `#subpath` included;
   *  a Markdown href still percent-encoded) names an existing file.
   *  `markdown` for `[t](path)` links. */
  resolves(from: string, target: string, markdown: boolean): boolean {
    const { file } = splitLink(target, markdown);
    if (!file) return true; // this note
    if (relativeFirst(markdown, file)) {
      const joined = joinPath(parentOf(from), file);
      if (joined !== null && this.#exact(joined)) return true;
    }
    const t = file.replace(/^\/+/, "");
    if (this.#exact(t)) return true;
    const candidates = this.#byKey.get(linkKey(t));
    if (!candidates) return false;
    if (!t.includes("/")) return true;
    const folded = fold(t);
    const suffix = folded.endsWith(".md") ? folded.slice(0, -3) : folded;
    if (typeof candidates === "string") {
      const stem = candidates.endsWith(".md") ? candidates.slice(0, -3) : candidates;
      return stem === suffix || stem.endsWith(`/${suffix}`);
    }
    for (const p of candidates) {
      const stem = p.endsWith(".md") ? p.slice(0, -3) : p;
      if (stem === suffix || stem.endsWith(`/${suffix}`)) return true;
    }
    return false;
  }
}
