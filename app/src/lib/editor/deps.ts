import type { LanguageAsk } from "./cellsShown";
import type { Backend } from "../ipc";
import type { CodeAsk, CodeSnippet } from "../state/copilotHelpers";
import type { Notebooks } from "../state/notebooks.svelte";
import type { NoteAction } from "./cellsShown";
import type { LinkHover, LinkTarget } from "./links";
import type { PastedImage } from "./paste";

export interface EditorDeps {
  backend: Backend;
  /** Every note path in the vault (for `[[` with an empty query). */
  notes(): readonly string[];
  /** The files opened last, most recent first (for `[[` with an empty query). */
  recent?(): readonly string[];
  /** Every file path (notes and attachments): TeX and Typst complete paths from it. */
  files?(): readonly string[];
  /** The note being edited (it can change on rename). */
  path(): string;
  onFollow(link: LinkTarget, newTab: boolean): void;
  /** Pointer hovered over (or left) an internal link for floating previews. */
  onHoverLink?(hover: LinkHover | null): void;
  /** Images were pasted: save them and embed them at the cursor. */
  onPasteImages?(images: PastedImage[]): void;
  aster?: { save: import("./asterPaste").SaveFigures; notify(message: string): void };
  /** Whether a link target written in `from` names an existing file
   *  (`markdown` for `[t](path)` links). Unresolved links are styled faded. */
  resolves?(from: string, target: string, markdown: boolean): boolean;
  /** Changes once ready when files come, go or are renamed (links may resolve differently). */
  linksVersion?(): number;
  /** Changes whenever files come, go or are renamed (completions and embed lookups). */
  filesVersion?(): number;
  /** An open note's text, unsaved edits included; null if it isn't loaded
   *  (for `[[Note#` heading completion). */
  openText?(path: string): string | null;
  /** Settings → Code completion: names offered as code is typed (on without it). */
  codeCompletion?(): boolean;
  /** Settings → Hover preview: preview links and embedded images while holding ⌘ (on without it). */
  hoverPreview?(): boolean;
  /** Notebook cells: run buttons and outputs on code blocks (notes only). */
  cells?: Pick<Notebooks, NoteAction | "get" | "runs" | "mediaUrl" | "hide" | "analyze"> & Partial<Pick<Notebooks, "ensureLoaded">>;
  /** A code block's Send to Copilot button (`ask`: its output's Fix with Copilot or Explain error). */
  askCopilot?(snippet: CodeSnippet, ask?: CodeAsk): void;
  /** A code block's language button. */
  chooseLanguage?(ask: LanguageAsk): void;
}

export interface NotebookBundleDeps {
  backend: EditorDeps["backend"];
  path: EditorDeps["path"];
  cells: NonNullable<EditorDeps["cells"]>;
  askCopilot?: EditorDeps["askCopilot"];
  chooseLanguage?: EditorDeps["chooseLanguage"];
  onFollow: EditorDeps["onFollow"];
}
