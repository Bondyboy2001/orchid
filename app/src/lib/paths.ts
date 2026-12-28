// Path helpers: the vault's own rules (shared with the phone app), and what
// the desktop app adds: paths for tabs that aren't files, and how it shows
// and names files.
import type { VaultEvent } from "@orchid/shared/gen/VaultEvent";
import { displayName, extensionOf, fileName, isDrawing, isHtml, isMarkdown, isSource, isText, stem, under } from "@orchid/shared/paths";

export * from "@orchid/shared/paths";

export const TERMINAL_PATH = "\0terminal";
export const isTerminal = (path: string | null | undefined): boolean => path === TERMINAL_PATH;
export const COPILOT_PATH = "\0copilot";
const COPILOT_TAB_PREFIX = "\0copilot/";
export const copilotTabPath = (id: string): string => `${COPILOT_TAB_PREFIX}${id}`;
export const copilotTabId = (path: string | null | undefined): string | null =>
  path && path.startsWith(COPILOT_TAB_PREFIX) ? path.slice(COPILOT_TAB_PREFIX.length) : null;
export const isCopilotTab = (path: string | null | undefined): boolean =>
  path === COPILOT_PATH || (!!path && path.startsWith(COPILOT_TAB_PREFIX));
const WEB_TAB_PREFIX = "\0web/";
export const webTabPath = (id: string): string => `${WEB_TAB_PREFIX}${id}`;
export const isWebTab = (path: string | null | undefined): boolean =>
  !!path && path.startsWith(WEB_TAB_PREFIX);
/** The number in a web tab's path. */
export const webTabNumber = (path: string): number => Number(path.slice(WEB_TAB_PREFIX.length));
/** This computer, or one on the local network by number or `.local` name: they rarely have https. */
const LOCAL = /^(localhost|\d+(\.\d+){3}|\[[\da-f:]+\]|[^/?#:]+\.local)(:\d+)?([/?#]|$)/i;
/** `address` with https:// (http:// for a local one) in front, unless it says http(s) itself. */
export const withScheme = (address: string): string =>
  /^https?:\/\//i.test(address) ? address : `${LOCAL.test(address) ? "http" : "https"}://${address}`;
/** The site `url` is on, as shown (no `www.`); null if it isn't a URL. */
export function siteName(url: string): string | null {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return null;
  }
}
/** A website link: a `.url` file (an internet shortcut) holding a page's address. */
export const isWebLink = (path: string) => extensionOf(path).toLowerCase() === ".url";
/** Shown in the Web Viewer: its own tabs, and website link files. */
export const showsWebsite = (path: string | null | undefined): boolean => isWebTab(path) || (!!path && isWebLink(path));
/** A built-in non-file tab (Terminal, Copilot, Web Viewer). */
export const isVirtualTab = (path: string | null | undefined): boolean =>
  isTerminal(path) || isCopilotTab(path) || isWebTab(path);

/** `path`, as a vault path if it's an absolute one inside the vault at `root`. */
export const inVault = (root: string | null | undefined, path: string): string =>
  root && path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;

/** The vault path of `path` (absolute inside `root`, or relative to the
 *  vault), with `.` and `..` resolved. Throws if there's no vault, the path
 *  is outside it, or it is the vault folder itself. */
export function vaultRelative(root: string | null | undefined, path: string): string {
  if (!root) throw new Error("No vault is open");
  let rel: string;
  if (path.startsWith("/")) {
    const base = root.endsWith("/") ? root : `${root}/`;
    if (!path.startsWith(base)) throw new Error(`Orchid only lets the agent use files in the vault (${root})`);
    rel = path.slice(base.length);
  } else rel = path;
  const parts: string[] = [];
  for (const part of rel.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (!parts.length) throw new Error("That path is outside the vault");
      parts.pop();
    } else parts.push(part);
  }
  if (!parts.length) throw new Error("That path is the vault folder, not a file");
  return parts.join("/");
}

/** A note as New note (`Orchid.newNote`) names it, before it has a name of
 *  its own: "Untitled.md", "Untitled 1.md", … */
export const isUntitled = (path: string) => /^Untitled( \d+)?\.md$/.test(fileName(path));

export const hasNotebookPath = (text: string) => /\.(?:notebook|ipynb)/i.test(text);

export function isMarkdownBook(path: string): boolean {
  if (!/\.md$/i.test(path) || path.toLowerCase().endsWith("/.md") || hasNotebookPath(path) || /\\|\0/.test(path)) return false;
  const parts = path.toLowerCase().split("/");
  if (parts.some(part => !part || part === "." || part === "..")) return false;
  return parts.includes("books") || parts.includes("textbooks") || /\.(?:text)?book\.md$/i.test(path);
}

/** The name renaming a file or folder at `path` to `name` gives it: the
 *  extension stays, unless a source file is named as another kind of source
 *  file (`untitled.txt` → `main.py`). */
export function renamedName(path: string, folder: boolean, name: string): string {
  if (folder) return name;
  if (isSource(path) && isSource(name)) return name;
  const ext = extensionOf(path);
  return name.endsWith(ext) ? name : name + ext;
}

/** A page's text this long (an embedded model, a base64 font) opens as its preview alone: an editor would choke on it. */
export const HUGE_PAGE = 2_000_000;

/** HTML or SVG: its page always beside the editor. */
export const isPage = (path: string) => isHtml(path) || extensionOf(path).toLowerCase() === ".svg";

/** A file that can have earlier versions (the shell's `history.rs`): not an
 *  installed package's. */
export const isVersioned = (path: string) =>
  (isText(path) || isDrawing(path)) && !path.split("/").includes("node_modules");

/** The name shown beside a file's icon, which already shows its kind: no
 *  extension, but a folder keeps its whole name ("v1.2"). */
export const iconName = (path: string, folder = false) => (folder ? fileName(path) : stem(path));

/** The title shown above a note, which a heading at its top would repeat;
 *  a notebook shows none, so its headings are its own. */
export const titleAbove = (path: string): string | undefined => (isMarkdown(path) ? displayName(path) : undefined);

/** A URL (`https:`, `mailto:`, …) rather than a path in the vault. */
export const isUrl = (target: string) => /^[a-z][a-z0-9+.-]*:/i.test(target);

/** A link's `href` (in rendered HTML, a diagram, cell output) as a link to follow: a URL, else a path. */
export const hrefLink = (href: string) => ({ kind: isUrl(href) ? ("url" as const) : ("markdown" as const), target: href });

/** Where `path` is once `from` is renamed to `to`; null if it isn't `from` or inside it. */
export const movedPath = (path: string, from: string, to: string) => (under(path, from) ? to + path.slice(from.length) : null);

/** Whether `path` or any ancestor folder of `path` is in `roots`. */
function touchesAny(path: string, roots: ReadonlySet<string>): boolean {
  if (roots.has(path)) return true;
  for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) {
    if (roots.has(path.slice(0, i))) return true;
  }
  return false;
}

/** Entries keyed by path, after the renames, moves and deletions among
 *  `events` (a folder's contents too); null when none touches any of them. */
export function movedEntries<T>(entries: Iterable<[string, T]>, events: readonly VaultEvent[]): [string, T][] | null {
  let changes: { from: string; to: string | null }[] | null = null;
  let roots: Set<string> | null = null;
  for (const event of events) {
    if (event.type !== "renamed" && event.type !== "removed") continue;
    const from = event.type === "renamed" ? event.from : event.path;
    const to = event.type === "renamed" ? event.to : null;
    (changes ??= []).push({ from, to });
    (roots ??= new Set()).add(from);
  }
  if (!changes || !roots) return null;
  const out: [string, T][] = [];
  let changed = false;
  for (const [path, value] of entries) {
    if (!touchesAny(path, roots)) {
      out.push([path, value]);
      continue;
    }
    changed = true;
    let cur: string | null = path;
    for (const c of changes) {
      if (cur === null) break;
      if (under(cur, c.from)) cur = c.to === null ? null : c.to + cur.slice(c.from.length);
    }
    if (cur !== null) out.push([cur, value]);
  }
  return changed ? out : null;
}

/** `paths` without any that sit inside another of them. */
export function outermost(paths: string[]): string[] {
  const selected = new Set(paths);
  return paths.filter((path) => {
    for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) {
      if (selected.has(path.slice(0, i))) return false;
    }
    return true;
  });
}

/** Sorts names the way Finder does: ignoring case, numbers by value. */
export const byName = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });

const ASCII_RANK: Uint8Array | null = (() => {
  const opts = byName.resolvedOptions();
  if (!/^en(-|$)/.test(opts.locale) || opts.collation !== "default" || opts.ignorePunctuation || !opts.numeric || opts.sensitivity !== "base") {
    return null;
  }
  const chars: string[] = [];
  for (let i = 32; i < 127; i++) {
    if (i >= 65 && i <= 90) continue; // A-Z share base rank with a-z
    chars.push(String.fromCharCode(i));
  }
  chars.sort(byName.compare);
  const rank = new Uint8Array(128);
  for (let i = 0; i < chars.length; i++) rank[chars[i].charCodeAt(0)] = i + 1;
  for (let i = 65; i <= 90; i++) rank[i] = rank[i + 32];
  return rank;
})();

/** Fast ASCII natural-order comparator matching `byName` (English base-sensitivity
 *  numeric collation, including all printable ASCII punctuation), falling back to
 *  `byName.compare` whenever non-ASCII or control characters appear. */
export function compareNames(a: string, b: string): number {
  if (!ASCII_RANK) return byName.compare(a, b);
  const al = a.length;
  const bl = b.length;
  let i = 0;
  let j = 0;
  while (i < al && j < bl) {
    const ca = a.charCodeAt(i);
    const cb = b.charCodeAt(j);
    if (ca >= 128 || cb >= 128) return byName.compare(a, b);
    const da = ca >= 48 && ca <= 57;
    const db = cb >= 48 && cb <= 57;
    if (da && db) {
      let ia = i;
      let ib = j;
      while (ia < al && a.charCodeAt(ia) === 48) ia++;
      while (ib < bl && b.charCodeAt(ib) === 48) ib++;
      let ea = ia;
      let eb = ib;
      while (ea < al && a.charCodeAt(ea) >= 48 && a.charCodeAt(ea) <= 57) ea++;
      while (eb < bl && b.charCodeAt(eb) >= 48 && b.charCodeAt(eb) <= 57) eb++;
      const la = ea - ia;
      const lb = eb - ib;
      if (la !== lb) return la - lb;
      while (ia < ea) {
        const d = a.charCodeAt(ia) - b.charCodeAt(ib);
        if (d !== 0) return d;
        ia++;
        ib++;
      }
      i = ea;
      j = eb;
      continue;
    }
    const ra = ASCII_RANK[ca];
    const rb = ASCII_RANK[cb];
    if (ra === 0 || rb === 0) return byName.compare(a, b);
    if (ra !== rb) return ra - rb;
    i++;
    j++;
  }
  if (i < al && a.charCodeAt(i) >= 128) return byName.compare(a, b);
  if (j < bl && b.charCodeAt(j) >= 128) return byName.compare(a, b);
  return (i < al ? 1 : 0) - (j < bl ? 1 : 0);
}

/** A link in a copilot reply to a file: the path, and the page (`#page=12`)
 *  or 0-based line (`:12`, `#L12`) it points at. */
export function fileLink(href: string): { file: string; page?: number; line?: number } {
  const hash = href.indexOf("#");
  const fragment = hash < 0 ? "" : href.slice(hash + 1);
  let file = (hash < 0 ? href : href.slice(0, hash)).replace(/^file:\/\//, "");
  try {
    file = decodeURI(file);
  } catch {
    // A stray "%": the path as written.
  }
  const place: { page?: number; line?: number } = {};
  const page = /^page=(\d+)$/i.exec(fragment)?.[1];
  const anchor = /^L(\d+)/i.exec(fragment)?.[1];
  const trailing = /:(\d+)(?::\d+)?$/.exec(file);
  if (page) place.page = Number(page);
  if (anchor) place.line = Number(anchor) - 1;
  if (trailing) {
    file = file.slice(0, trailing.index);
    place.line = Number(trailing[1]) - 1;
  }
  return { file, ...place };
}

const CODE_OUTLINE_EXTS = new Set([
  "py", "pyi", "js", "mjs", "cjs", "jsx", "ts", "mts", "cts", "tsx", "svelte", "vue",
  "rs", "jl", "r", "go", "c", "h", "cc", "cpp", "cxx", "hpp", "hh", "java", "cs",
  "kt", "kts", "scala", "swift", "rb", "php", "lua", "sh", "bash", "zsh", "fish",
  "m", "sql", "lean", "zig",
]);

/** Whether the file at `path` is code whose parts an outline can list. */
export const hasCodeOutline = (path: string) => CODE_OUTLINE_EXTS.has(extensionOf(path).slice(1).toLowerCase());
