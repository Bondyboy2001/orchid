// The languages a code block can be changed to ("Change block language…").
import { LANGUAGES } from "@orchid/shared/gen/languages";
import { canonicalLanguage } from "./notebook";

export interface BlockLanguage {
  /** Its name on a fence. */
  id: string;
  name: string;
  /** The extension of its files, for its icon. */
  ext: string;
}

const TEXT: BlockLanguage = { id: "text", name: "Text", ext: "txt" };

/** Those coloured or drawn, but not run. */
const SHOWN: readonly BlockLanguage[] = [
  { id: "html", name: "HTML", ext: "html" },
  { id: "css", name: "CSS", ext: "css" },
  { id: "json", name: "JSON", ext: "json" },
  { id: "yaml", name: "YAML", ext: "yaml" },
  { id: "toml", name: "TOML", ext: "toml" },
  { id: "sql", name: "SQL", ext: "sql" },
  { id: "markdown", name: "Markdown", ext: "md" },
  { id: "latex", name: "LaTeX", ext: "tex" },
  { id: "typst", name: "Typst", ext: "typ" },
  { id: "mermaid", name: "Mermaid", ext: "mmd" },
  { id: "svelte", name: "Svelte", ext: "svelte" },
  { id: "matlab", name: "MATLAB", ext: "m" },
  { id: "stan", name: "Stan", ext: "stan" },
];

/** Whether a fence names no language, or plain text. */
export const isPlainText = (fence: string) => /^(text|txt|plain|plaintext)?$/i.test(fence.trim());

/** What a block can become, in a note or a notebook (where those that don't
 *  run are cells without a run button). */
export const BLOCK_LANGUAGES: BlockLanguage[] = [TEXT, ...LANGUAGES, ...SHOWN];

const EXTENSIONS = new Map(BLOCK_LANGUAGES.map((l) => [l.id, l.ext]));

/** The extension of a fence's language's files (the fence itself when unknown:
 *  many are written as one). */
export function extensionFor(fence: string): string {
  if (isPlainText(fence)) return TEXT.ext;
  const id = canonicalLanguage(fence);
  return EXTENSIONS.get(id) ?? id;
}
