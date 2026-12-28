// Answers an agent's calls of the tools that need the window (the shell
// answers the rest itself, `copilot_tools.rs`): each tool, given what of the
// app it works on. Loaded at the first call.
import type { EditorView } from "@codemirror/view";
import type { ORCHID_TOOLS } from "@orchid/shared/gen/orchidTools";
import type { Orchid } from "../app.svelte";
import { BoundedMap } from "../boundedMap";
import { editorFor, whenEditor } from "../editor/active";
import { loadNotebook } from "../editor/loader";
import { isHiddenPdfPath, isText, vaultRelative } from "../paths";
import type { PdfAnnotation } from "../pdf/model";
import { pdfNavFor } from "../state/pdfNav.svelte";
import { pdfFor, pdfGeneration } from "../state/pdfPanes";
import { refused } from "./toolReply";

type Tools = typeof ORCHID_TOOLS;
type WindowTool = { [Name in keyof Tools]: Tools[Name]["window"] extends true ? Name : never }[keyof Tools];

/** How long a tool waits for a file's editor to open. */
const EDITOR_WAIT_MS = 5_000;

export class AgentTools {
  #app: Orchid;
  /** Reads of PDFs' annotations, with the `pdfGeneration` each was read at;
   *  dropped when the file changes. */
  #pdfAnnotations = new BoundedMap<string, { generation: number; read: Promise<PdfAnnotation[] | null> }>(8);

  constructor(app: Orchid) {
    this.#app = app;
  }

  changed(path: string) {
    this.#pdfAnnotations.delete(path);
  }

  async answer(tool: string, args: Record<string, unknown>) {
    const vaultPath = (path: string) => this.#note(path);
    const noteOrPdf = (path: string) => this.#noteOrPdf(path);
    if (typeof args.path === "string") await this.#findHiddenPdf(args.path);
    const editor = (path: string) => this.#editor(path);
    const asked = tool as WindowTool;
    switch (asked) {
      case "typeset_errors": {
        const { typesetTool } = await import("./typesetTool");
        return typesetTool({
          vaultPath,
          shown: async (path) => ((await editor(path)) ? this.#app.docs.get(path).revision : null),
          compiled: (path, revision, ms) => this.#app.typeset.compiled(path, revision, ms),
        }, args);
      }
      case "page_errors": {
        const { pageErrorsTool } = await import("./pageErrorsTool");
        return pageErrorsTool({
          vaultPath,
          shown: async (path) => this.#app.showForAgent(path, true),
          errors: (path) => this.#app.pageErrors.errors(path),
        }, args);
      }
      case "lean_check": {
        const { leanTool } = await import("./leanTool");
        return leanTool({
          vaultPath,
          flush: async (path) => {
            if (this.#app.docs.openText(path) !== null) {
              await this.#app.docs.flush(path);
              await this.#app.docs.catchUp(path).catch(() => {});
            }
          },
          check: (path) => {
            const hash = this.#app.docs.openText(path) !== null ? this.#app.docs.get(path).baseHash : "";
            return this.#app.runs.english.check(path, hash);
          },
        }, args);
      }
      case "pdf_annotations": {
        const { pdfAnnotationsTool } = await import("./pdfTool");
        return pdfAnnotationsTool({
          vaultPath: noteOrPdf,
          // Read from the file (after a tab showing it saves what it has
          // pending), the text under every highlight too: a book's take a few
          // hundred ms, so kept until Orchid writes the file again or it
          // changes from outside (`changed`).
          annotations: async (path) => {
            await pdfFor(path)?.flush();
            const generation = pdfGeneration(path);
            const cached = this.#pdfAnnotations.get(path);
            if (cached?.generation === generation) return cached.read;
            // PDFKit reads them where it can, without starting pdf.js.
            const read = this.#app.backend
              .pdfAnnotations(path)
              .catch(() => null)
              .then((native) =>
                native?.map((a, i): PdfAnnotation => ({ ...a, key: `${a.page}-${i}`, rect: [...a.rect], date: null, deletable: ["Text", "Freehand", "Drawing"].includes(a.kind) })) ??
                import("../pdf/pdfjs").then((m) => m.annotationsAt(this.#app.backend.assetUrl(path))),
              )
              .catch(() => null);
            this.#pdfAnnotations.set(path, { generation, read });
            void read.then((list) => list === null && this.#pdfAnnotations.get(path)?.read === read && this.#pdfAnnotations.delete(path));
            return read;
          },
        }, args);
      }
      case "outline": {
        const { outlineTool } = await import("./viewTools");
        return outlineTool({
          vaultPath: noteOrPdf,
          textOf: (path) => this.#app.textOf(path),
          // Open, the viewer has it; closed, PDFKit reads it without starting pdf.js.
          pdfOutline: async (path) =>
            pdfNavFor(path)?.outline ??
            (await this.#app.backend.pdfOutline(path).catch(() => null))?.map((o) => ({ ...o, dest: null, url: null })) ??
            (isHiddenPdfPath(path) ? [] : (await import("../pdf/pdfjs")).outlineAt(this.#app.backend.assetUrl(path))),
        }, args);
      }
      case "open_in_orchid": {
        const { openTool } = await import("./viewTools");
        return openTool({
          vaultPath: noteOrPdf,
          textOf: (path) => this.#app.textOf(path),
          open: (path, place) => this.#app.open(path, { newTab: !this.#app.workspace.openPaths.includes(path), ...place }),
        }, args);
      }
      case "orchid_help": {
        const { helpTool } = await import("./helpTool");
        return helpTool({ commands: () => this.#app.commands() }, args);
      }
      case "run_block":
      case "block_output":
      case "run_all_blocks":
      case "restart_kernel": {
        const { blockTool } = await import("./blockTools");
        return blockTool({ vaultPath, editor, restartKernel: (path) => this.#app.notebooks.restart(path) }, asked, args);
      }
      default:
        asked satisfies never;
        return refused(`Orchid has no tool ${tool}`);
    }
  }

  /** The vault path of a note the agent named; throws if there's no such note. */
  #note(path: string): string {
    // An absolute path works before Copilot has loaded too (an agent
    // outside Orchid, or a tool call ahead of the panel).
    const rel = vaultRelative(this.#app.vault.info?.root, path);
    if (!this.#app.vault.has(rel)) throw new Error(`${rel} isn't in the vault`);
    return rel;
  }

  /** Have the vault know the PDF at `path` if it is in a hidden `.pdf/`
   *  folder, for `#noteOrPdf` to accept and its tab to show. */
  async #findHiddenPdf(path: string) {
    try {
      await this.#app.vault.canOpen(vaultRelative(this.#app.vault.info?.root, path));
    } catch {
      // Outside the vault: the tool says so.
    }
  }

  /** Like `#note`, also accepting PDFs in hidden `.pdf/` folders
   *  (`#findHiddenPdf` first). */
  #noteOrPdf(path: string): string {
    const rel = vaultRelative(this.#app.vault.info?.root, path);
    if (!this.#app.vault.has(rel) && !(isHiddenPdfPath(rel) && this.#app.vault.kind(rel))) throw new Error(`${rel} isn't in the vault`);
    return rel;
  }

  /** The editor showing `path`, its tab opened if it has none showing, with
   *  the file as it is on disk (the agent may have just written it). */
  async #editor(path: string): Promise<EditorView | null> {
    if (!isText(path)) return null;
    // Code runs from the notebook bundle, which an editor opened without it
    // gets only a moment later: too late for a tool asking as it opens.
    await Promise.all([loadNotebook(), this.#app.notebooks.ensureLoaded()]);
    if (!editorFor(path)) this.#app.showForAgent(path, true);
    const view = await whenEditor(path, EDITOR_WAIT_MS);
    // Unreadable on disk just now: the editor's text stands.
    if (view) await this.#app.docs.catchUp(path).catch(() => {});
    return view;
  }
}
