// The vault's path rules, as both UIs need them; the core's `paths.rs` has the
// same. Paths use `/` and have no leading slash; "" is the vault root.
import { IMAGE_EXTENSIONS, MARKDOWN_EXTENSIONS, NOTEBOOK_EXTENSIONS, SOURCE_EXTENSIONS, SOURCE_NAMES } from "./gen/fileKinds";

/** Last path component. */
export const fileName = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** Containing folder ("" at the root). */
export const parentOf = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");

/** `.ext` of the file name, or "" (dot files have none). */
export function extensionOf(path: string): string {
  const name = fileName(path);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot) : "";
}

/** `path` without its extension (`a/Sums.jl` → `a/Sums`). */
export const withoutExtension = (path: string) => path.slice(0, path.length - extensionOf(path).length);

/** File name without any extension. */
export const stem = (path: string) => withoutExtension(fileName(path));

/** The `n`th alternative for a taken path, numbered like Obsidian (and the
 *  core's `paths::numbered`): `img/pic.png` -> `img/pic 1.png`, `data` -> `data 1`. */
export function numbered(path: string, n: number): string {
  if (n === 0) return path;
  return `${withoutExtension(path)} ${n}${extensionOf(path)}`;
}

/** `path` is `root` or inside it. */
export const under = (path: string, root: string) => path === root || path.startsWith(`${root}/`);

/** `name` inside `folder` ("" = the vault root). */
export const inFolder = (folder: string, name: string) => (folder ? `${folder}/${name}` : name);

/** `dir` + relative `rel`, resolving `.` and `..`; null if it leaves the vault. */
export function joinPath(dir: string, rel: string): string | null {
  const parts = dir ? dir.split("/") : [];
  for (const seg of rel.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else parts.push(seg);
  }
  return parts.join("/");
}

const NON_ASCII = /[^\x00-\x7f]/;

/** Case-folded form for comparing paths (the core's `fold`). */
export const fold = (path: string) => (NON_ASCII.test(path) ? path.normalize("NFC") : path).toLowerCase();

/** Key for finding a link target's candidates (the core's `link_key`): the
 *  folded last path segment without `.md`. `Folder/My Note` → `my note`. */
export function linkKey(target: string): string {
  const last = fold(fileName(target));
  return last.endsWith(".md") ? last.slice(0, -3) : last;
}

/** The hidden folder pasted images go in (the core's `ATTACHMENTS`): part of
 *  the vault, so embeds resolve, but left out of the file tree. */
export const ATTACHMENTS = ".attachments";

/** Hidden paths the vault leaves out, as the core's `is_ignored`: any part
 *  starting with "." except `ATTACHMENTS` at the root. */
export const isIgnored = (path: string) =>
  path.split("/").some((c, i) => c.startsWith(".") && !(i === 0 && c === ATTACHMENTS));

/** Any path with a dot-prefixed component (including `.attachments`). */
export const isHiddenPath = (path: string) => path.split("/").some((c) => c.startsWith("."));

/** Whether `path` is, or is in, a folder Orchid or version control keeps its
 *  own data in: never deleted here (`is_reserved` in orchid-core). */
export const isReservedPath = (path: string) => /(^|\/)\.(orchid|git|svn|hg|trash)(\/|$)/i.test(path);

/** A PDF stored in a hidden `.pdf` folder (e.g. `Books/.pdf/Book.pdf`),
 *  kept out of the file tree and index but readable by copilot PDF tools. */
export const isHiddenPdfPath = (path: string): boolean => {
  if (!isPdf(path)) return false;
  const parts = path.split("/");
  let hasHiddenPdfDir = false;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part || part === "." || part === "..") return false;
    if (part.startsWith(".")) {
      if (i < parts.length - 1 && part === ".pdf") hasHiddenPdfDir = true;
      else return false;
    }
  }
  return hasHiddenPdfDir;
};

/** Whether a path's extension, in any case, is one of `extensions` (without their dots). */
function kind(extensions: readonly string[]): (path: string) => boolean {
  const known = new Set(extensions.map((e) => `.${e}`));
  return (path) => known.has(extensionOf(path).toLowerCase());
}

/** A Markdown note file: `.md`, or Quarto's `.qmd` and R Markdown's `.Rmd`,
 *  whose `{r}` and `{python}` chunks run as a note's code blocks do. */
export const isMarkdown = kind(MARKDOWN_EXTENSIONS);
/** A notebook: Markdown whose code blocks are cells in one language. */
export const isNotebook = kind(NOTEBOOK_EXTENSIONS);
/** A note: Markdown or a notebook (the core's kind_of_file). */
export const isNote = (path: string) => isMarkdown(path) || isNotebook(path);

const hasSourceExtension = kind(SOURCE_EXTENSIONS);
const sourceNames = new Set(SOURCE_NAMES);
/** A text file that isn't a note: source code, data, plain text. */
export const isSource = (path: string) => hasSourceExtension(path) || sourceNames.has(fileName(path).toLowerCase());
/** Files with an editor: notes and source files. */
export const isText = (path: string) => isNote(path) || isSource(path);

export const isImage = kind(IMAGE_EXTENSIONS);
export const isPdf = kind(["pdf"]);
export const isHtml = kind(["html", "htm"]);
export const isLatex = kind(["tex", "ltx"]);
export const isTypst = kind(["typ"]);
/** Typst or LaTeX: compiled as it's typed, its pages always beside the editor. */
export const isTypeset = (path: string) => isLatex(path) || isTypst(path);
/** A Parquet file: a columnar table, shown as one (read only). */
export const isParquet = kind(["parquet"]);
/** A Jupyter notebook: shown as one, and opened as an Orchid notebook. */
export const isJupyter = kind(["ipynb"]);
export const isLean = kind(["lean"]);
/** A CSV or TSV file: shown as an editable table. */
export const isTabular = kind(["csv", "tsv"]);
/** A drawing: Excalidraw's JSON, as excalidraw.com saves it. */
export const isDrawing = kind(["excalidraw"]);
/** A language being learned: its words, and when each is next asked. */
export const isLanguage = kind(["language"]);
/** The note a language being learned is written in, beside its words. */
export const writingNote = (language: string) => `${language} writing.md`;
export const isWriting = (path: string) => / writing\.md$/i.test(path);

/** File name as shown to people: notes drop `.md` (notebooks `.notebook`). */
export const displayName = (path: string) => (isNote(path) ? stem(path) : fileName(path));

/** `name` with `.md` added unless it's already a note's. */
export const withMd = (name: string) => (isNote(name) ? name : `${name}.md`);
