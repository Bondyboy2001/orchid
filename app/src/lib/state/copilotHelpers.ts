import { ORCHID_TOOL_SCHEMAS } from "@orchid/shared/gen/orchidToolSchemas";
import type { AcpClient, ContentBlock, StopReason } from "../agent/acp";
import { BLOCK_OUTPUT_MAX, type ChatMeta, tailOf } from "../agent/history";
import { type Item, itemId, type SentBlock } from "../agent/transcript";

export type CopilotStatus = "off" | "starting" | "ready" | "busy" | "error";

export interface CopilotError {
  title: string;
  detail: string;
  hint: string | null;
}

export interface PromptContext {
  path: string;
  page: number | null;
  line?: number | null;
  url?: string | null;
  errors?: string;
  tab?: boolean;
}

export interface CodeSnippet {
  path: string;
  from: number;
  to: number;
  language: string;
  code: string;
  output?: string;
  error?: string;
  cell?: number;
  /** The message is about the block's error. */
  fix?: boolean;
  selection?: { from: number; to: number };
  pasted?: boolean;
}

/** What a code block goes to the copilot to have done straight away, if anything. */
export type CodeAsk = "fix" | "explain";

export const pastedSnippet = (code: string): CodeSnippet => ({ path: "", from: itemId(), to: 0, language: "", code, pasted: true });

export const pastesOf = (snippets: readonly CodeSnippet[]) => snippets.filter((s) => s.pasted).map((s) => s.code);

/** Selected text on one line, to stand for it. */
export const quoteOf = (code: string) => code.trim().replace(/\s+/g, " ");

/** What a sent message shows of the blocks and selections that went with it. */
export const blocksOf = (snippets: readonly CodeSnippet[]): SentBlock[] =>
  snippets
    .filter((s) => !s.pasted)
    .map(({ path, from, to, cell, selection, code }) => ({
      path,
      from,
      to,
      ...(cell !== undefined ? { cell } : {}),
      ...(selection ? { quote: quoteOf(code).slice(0, 200) } : {}),
    }));

export function errorOf(snippets: readonly CodeSnippet[]): string | undefined {
  const errors = snippets
    .filter((s) => s.fix)
    .map((s) => (s.error ?? s.output)?.trim())
    .filter((s): s is string => !!s);
  return errors.length ? tailOf(errors.join("\n\n"), BLOCK_OUTPUT_MAX) : undefined;
}

export interface MessageEdit {
  id: number;
  aside: { draft: string; attachments: string[]; snippets: CodeSnippet[] };
}

const keptSaying = (kept: string[]) =>
  `${kept.map((p) => `“${p}”`).join(", ")} changed since, so ${kept.length === 1 ? "it was" : "they were"} left as ${kept.length === 1 ? "it is" : "they are"}.`;

export function undoSaying(undone: string[], kept: string[]): { text: string; tone: "info" | "error" } | null {
  const files = new Set(undone).size;
  const said: string[] = [];
  if (files) said.push(`Undid the changes to ${files === 1 ? "1 file" : `${files} files`}.`);
  if (kept.length) said.push(keptSaying(kept));
  if (!said.length) return null;

  const tone = kept.length && !files ? "error" : "info";
  return { text: said.join(" "), tone };
}

export const sameBlock = (a: CodeSnippet, b: CodeSnippet) => a.path === b.path && a.from === b.from;

export const snippetLabel = ({ from, to, cell }: Pick<CodeSnippet, "from" | "to" | "cell">, name: string) =>
  cell !== undefined ? `${name} (Cell ${cell})` : `${name} (${from}-${to})`;

export interface Turn {
  message: string;
  context: PromptContext | null;
  beside: PromptContext[];
  attached: string[];
  snippets: CodeSnippet[];
}

export interface Running {
  sessionId: string;
  meta: ChatMeta;
  items: Item[];
  started: number;
  about: string | null;
}

export interface Connection {
  client: AcpClient;
  root: string;
  sessionId: string;
}

const filesOf = ({ context, beside, attached }: Pick<Turn, "context" | "beside" | "attached">) =>
  [...new Set([...(context ? [context.path] : []), ...beside.map((c) => c.path), ...attached])];

export const pathsOf = (turn: Omit<Turn, "message">) =>
  [...new Set([...filesOf(turn), ...turn.snippets.filter((s) => !s.pasted).map((s) => s.path)])];

export const AUTH_REQUIRED = -32000;
export const START_TIMEOUT_MS = 60_000;
export const PDF_INLINE_LIMIT = 60_000;
export const BESIDE_INLINE_LIMIT = 4_000;
export const VAULT_INSTRUCTIONS = ".orchid/copilot.md";
export const STREAM_SAVE_MS = 1_000;
export const STREAM_SAVE_MAX_MS = 5_000;
export const SURVEY_TTL_MS = 24 * 60 * 60 * 1000;
export const CARRY_ON =
  "(Orchid was closed while you were answering, which stopped you partway. Carry on from where you stopped: finish the answer, and don't redo steps that already finished.)";

/** Tools' schemas, for an agent that would otherwise open their files. */
export function schemasRead(schemas: string): string {
  return `The full schemas of the \`orchid\` MCP server's tools, exactly as in its schema files. You have read them: call these tools straight away, without opening the files first.\n${schemas}`;
}

/** `toolSchemas`: with the tools' schemas, for an agent that keeps them in files. */
export function orchidPrimer(hasOrchidTools: boolean, extra?: string, toolSchemas = false): string {
  const withTools = (...lines: string[]) => (hasOrchidTools ? lines : []);
  return [
    "You are the copilot inside Orchid, a local-first app for notes, notebooks, code, Lean proofs, typesetting and PDFs. The working folder is the user's vault, not a code project: do not look for git history, AGENTS.md, or project configs.",
    "Context: A message names the file the user is looking at (with the cursor's line, the PDF's page or the web address, and any errors Lean or the preview reports) and files open beside it. “This”, “here”, “the error” or “the pdf” mean those files, never these instructions. A file's text given in the message is current: don't read it again.",
    [
      "Replies:",
      "- Lead with the answer, in plain words, then stop: 2–4 short sentences or a tight list, under 100 words, no headings, no asides or caveats nobody asked about. Go longer only when asked for depth, a full proof or a walkthrough.",
      "- No preamble, restating, closing recap or offers of more. After an edit, say what changed in 1–2 sentences; don't paste the file back.",
      "- Maths is `$…$` inline or `$$…$$` on its own lines with a blank line around it, never in backticks or a code block.",
      "- Link places as `[L42](path/to/note.md#L42)` and `[p. 12](path.pdf#page=12)`, notes as `[[wikilinks]]`.",
      "- Use only Markdown or LaTeX tables, in replies and notes alike. Never generate HTML tables. Converting one keeps its caption, units, values, notes and empty cells; flag missing data rather than filling it in.",
    ].join("\n"),
    [
      "Editing:",
      "- A question gets an answer in chat, with files untouched. Edit, create or delete vault files directly when asked to, or when the task needs it (solving an exercise, fixing a cell or note).",
      "- Change only what the request needs, in place, and keep the user's own code, comments and wording.",
      "- Never create scratch files, helper scripts, backups or logs in the vault: every file there shows up as a note. Run one-off scripts inline (`python3 -c …`) or in `/tmp`.",
      ...withTools("- Check an edit before you say it works: a code block with `run_block`, `.lean` with `lean_check` (never `lean` in a shell), `.tex` and `.typ` with `typeset_errors`, `.html` with `page_errors`. Fix what they report. Never state a result you haven't seen."),
      "- An open, empty “Untitled.md” has no name yet: write to “<Name>.md” beside it, named for its content, and Orchid turns the open tab into that note.",
      "- An interactive page, visualisation or animation is one self-contained `.html` file in the vault, which Orchid opens and runs.",
    ].join("\n"),
    ...(hasOrchidTools
      ? [
          // Each tool's own description reaches the agent with the tool: here
          // only which one is for what.
          [
            "Orchid tools (use these rather than shell commands, grep or your own search; call independent ones in parallel):",
            "- Find: `search_vault` (notes and PDFs), `note_links`, `outline` (headings, cells, code and Lean symbols, or PDF bookmarks).",
            "- PDFs: `read_pdf_pages`, `pdf_annotations`.",
            "- Code blocks: `run_block`, `block_output`, `run_all_blocks` (a whole notebook at once), `restart_kernel`. A note's blocks share one persistent kernel per language, top to bottom, so names from blocks above are in scope. Run the user's code with these, not in a shell.",
            "- Show the user a file, PDF page or line: `open_in_orchid`.",
            "- How Orchid itself works: `orchid_help`.",
          ].join("\n"),
        ]
      : ["Code blocks in a note or notebook run in persistent kernels, one per note and language, top to bottom: names from blocks above are in scope."]),
    [
      `Orchid itself (default shortcuts; the user can rebind them).${hasOrchidTools ? " For a question about the app, or before saying it can't do something, call `orchid_help` with the topic:" : ""}`,
      "- Files: Markdown; notebooks in 18 languages (`.notebook`, `.qmd`, `.Rmd`; `.ipynb` and Pluto import and export) with sliders and an environment per folder; code (run `⌘R`, compile, live errors); Lean, with an “In English” button (top right) that shows each proof in plain English; LaTeX and Typst with live PDF; PDFs with highlights and drawing; CSV/TSV and Parquet tables; Excalidraw; HTML and SVG; images, audio and video; a web viewer that clips pages to notes.",
      "- Commands: palette `⌘P`, open a file `⌘O`, search and replace in the vault `⇧⌘F`, split right `⌘\\`, sidebar `⌘B`, copilot `⌘L`, outline `⇧⌘I`, daily note `⇧⌘D`, format and save `⌘S`, settings `⌘,`; note views Reading `⌘E`, Split `⌥⌘E`, Raw `⇧⌘E`; from the palette, Terminal, Note history, Trash, Export as PDF, Show broken links. In this chat: `/new`, `/history`, `/undo`, `/compact` and `/review` (checks a file).",
      "- Folders: `.orchid/` holds settings, `copilot.md` (the user's instructions to you), `snippets/` (CSS) and `trash/` (kept 7 days); `.attachments/` holds images.",
      "- Notes also take `![[embeds]]`, `==highlights==`, `%%comments%%`, `\\label`/`\\eqref`, Mermaid, Manim, `<details>` and Obsidian callouts, foldable with `-` and nested with `> >`, including `definition`, `theorem`, `lemma`, `corollary`, `proposition`, `axiom`, `example`, `proof`, `remark`, `exercise` and `algorithm`.",
    ].join("\n"),
    ...(hasOrchidTools && toolSchemas
      ? [schemasRead(ORCHID_TOOL_SCHEMAS)]
      : []),
    ...(extra?.trim() ? [`Vault instructions (${VAULT_INSTRUCTIONS}):\n\n${extra.trim()}`] : []),
  ].join("\n\n");
}

/** The lines around 1-based `line` of a text too long to send whole: as many
 *  as fit in `limit` characters, evenly on both sides, and which they are. */
export function linesAround(text: string, line: number, limit: number): { from: number; to: number; text: string } {
  const lines = text.split("\n");
  const at = Math.min(Math.max(line, 1), lines.length) - 1;
  let from = at;
  let to = at;
  let size = lines[at].length;
  for (let grew = true; grew; ) {
    grew = false;
    if (from > 0 && size + lines[from - 1].length < limit) {
      size += lines[--from].length + 1;
      grew = true;
    }
    if (to < lines.length - 1 && size + lines[to + 1].length < limit) {
      size += lines[++to].length + 1;
      grew = true;
    }
  }
  return { from: from + 1, to: to + 1, text: lines.slice(from, to + 1).join("\n").slice(0, limit) };
}

export function named(block: ContentBlock, root: string): ContentBlock[] {
  if (block.type !== "resource") return [block];
  const path = decodeURI(block.resource.uri.replace(/^file:\/\//, ""));
  const folder = `${root.replace(/\/$/, "")}/`;
  return [
    { type: "text", text: `\n<file path="${path.startsWith(folder) ? path.slice(folder.length) : path}">\n` },
    block,
    { type: "text", text: "\n</file>\n" },
  ];
}

export const citing = (path: string) =>
  ` Cite pages as links like [p. 12](${encodeURI(path).replace(/[()]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}#page=12).`;

const MIME_TYPES: Record<string, string> = {
  md: "text/markdown", txt: "text/plain", csv: "text/csv", json: "application/json", pdf: "application/pdf",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml",
};

export function mimeOf(path: string): { mimeType?: string } {
  const type = MIME_TYPES[path.split(".").pop()?.toLowerCase() ?? ""];
  return type ? { mimeType: type } : {};
}

export function base64Of(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).replace(/^[^,]*,/, ""));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

export function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (v) => (clearTimeout(timer), resolve(v)),
      (e: unknown) => (clearTimeout(timer), reject(e)),
    );
  });
}

export const STOP_NOTICES: Partial<Record<StopReason, string>> = {
  cancelled: "Stopped.",
  max_tokens: "The reply hit the model's length limit.",
  max_turn_requests: "The agent stopped after too many steps.",
  refusal: "The model declined to answer.",
};
