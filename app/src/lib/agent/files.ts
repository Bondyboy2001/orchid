// The agent's file reads and writes (ACP `fs/read_text_file` and
// `fs/write_text_file`), answered through Orchid: an open note is read from
// its editor (unsaved text included) and written into it, as if typed, so the
// user sees the change land and ⌘Z takes it back. A PDF reads as its text,
// as does the file a long PDF's text was saved to (see `pdfTextFile`). Other
// files go through the vault. Nothing else outside the vault is touched.
import { type Backend, type PdfContext, isBackendError } from "../ipc";
import { isMarkdown, isPdf, isUntitled, parentOf, vaultRelative } from "../paths";
import { errorMessage } from "../primitives/errorMessage";
import type { Documents } from "../state/documents.svelte";
import { INVALID_PARAMS, RpcFailure } from "./rpc";
import type { ReadTextFile, WriteTextFile } from "./acp";
import type { FileChange } from "./transcript";

interface FileDeps {
  backend: Backend;
  /** The open vault's folder (absolute), or null. */
  root(): string | null;
  /** The open notes (replaced on a vault switch, hence a function). */
  docs(): Documents;
  /** The agent's session `sessionId` changed `path` (vault-relative). */
  edited(path: string, sessionId: string): void;
  /** The text of the PDF at `path` (vault-relative). */
  pdfText(path: string): Promise<string>;
  nativePdf?(path: string): boolean;
  /** Move `path` (vault-relative) to the Trash. */
  trash(path: string): Promise<void>;
  /** Rename `from` to `to` (vault-relative, the same folder); its tab follows. */
  rename(from: string, to: string): Promise<void>;
  /** The note the message session `sessionId` is answering went with (the
   *  one the user is looking at), or null. */
  about(sessionId: string): string | null;
  /** Every file in the vault (vault paths). */
  files(): readonly string[];
  /** Changes whenever `files()` may have. */
  filesVersion(): number;
}

const utf8 = new TextEncoder();

/** The shell's `fnv1a_64_hex` (crates/orchid-api/src/hash.rs). */
function key(text: string): string {
  let hash = 0xcbf29ce484222325n;
  for (const byte of utf8.encode(text)) hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  return hash.toString(16).padStart(16, "0");
}

/** The PDF among `files()` (vault paths) of the vault at `root` whose long
 *  text `file` holds, as the shell names it (`PdfTexts::file` in pdf_text.rs:
 *  `pdf-text/<vault key>/<path key>-<name>.txt`), or null. The vault is listed only for such a file. */
function pdfOfTextFile(file: string, root: string | null, files: () => readonly string[]): string | null {
  const [, vault, prefix] = /\/pdf-text\/([0-9a-f]{16})\/([0-9a-f]{8})-[^/]*\.txt$/.exec(file) ?? [];
  if (!prefix || root === null || vault !== key(root)) return null;
  return files().find((pdf) => isPdf(pdf) && key(pdf).startsWith(prefix)) ?? null;
}

/** A file of a skill the agent loads (the shell checks it again). */
const SKILL_FILE = /^\/.*\/(?:\.config\/devin|\.agents)\/skills\//;

/** ACP's "resource not found" error code. */
const NOT_FOUND = -32002;

export class AgentFiles {
  #deps: FileDeps;
  /** PDFs' text by vault path, extracted once (or being): a long one is
   *  read a few lines at a time, and extracting it is slow. */
  #pdfTexts = new Map<string, Promise<string>>();
  #prepared = new Map<string, Promise<PdfContext>>();
  /** Saved text files (absolute) → the PDF whose text each holds. */
  #textFiles = new Map<string, string>();
  /** `pdfOf`'s answers for earlier chats' text files, as of `#foundAt`. */
  #found = new Map<string, string | null>();
  #foundAt = -1;
  /** Untitled notes being renamed for a write: a write beside it at the
   *  same time doesn't take it too. */
  #filling = new Set<string>();
  /** Notes the agent made by filling the user's Untitled note → its name,
   *  so undoing it gives the Untitled note back. */
  #filled = new Map<string, string>();

  constructor(deps: FileDeps) {
    this.#deps = deps;
  }

  /** `path` as a vault path where it is one, else as it is. */
  relative(path: string): string {
    try {
      return this.vaultPath(path);
    } catch {
      return path;
    }
  }

  /** The vault path of `path` (absolute, or relative to the vault). */
  vaultPath(path: string): string {
    try {
      return vaultRelative(this.#deps.root(), path);
    } catch (e) {
      throw new RpcFailure(INVALID_PARAMS, errorMessage(e));
    }
  }

  /** `file` (absolute, outside the vault) holds `text`, the text of the PDF
   *  at `pdf`: reads of either are answered with it. */
  pdfTextFile(file: string, pdf: string, text: string) {
    this.#textFiles.set(file, pdf);
    this.#pdfTexts.set(pdf, Promise.resolve(text));
  }

  /** Drop the PDF text kept so far (a new chat extracts it afresh). */
  forgetPdfs() {
    this.#pdfTexts.clear();
    this.#prepared.clear();
    this.#textFiles.clear();
  }

  /** The PDF (vault path) whose long text `file` holds, saved in this chat
   *  or an earlier one (a chat reopened), or null. */
  pdfOf(file: string): string | null {
    const saved = this.#textFiles.get(file);
    if (saved) return saved;
    const version = this.#deps.filesVersion();
    if (version !== this.#foundAt) {
      this.#found.clear();
      this.#foundAt = version;
    }
    let pdf = this.#found.get(file);
    if (pdf === undefined) this.#found.set(file, (pdf = pdfOfTextFile(file, this.#deps.root(), this.#deps.files)));
    return pdf;
  }

  /** The viewer owns live PDFs. For closed books keep the extracted text
   * native and share the preparation between typing and sending. */
  async preparePdf(path: string, inline: boolean, limit: number): Promise<PdfContext> {
    if (!this.#deps.nativePdf?.(path) || this.#pdfTexts.has(path)) return { text: await this.pdfText(path) };
    let job = this.#prepared.get(path);
    if (!job) {
      job = this.#deps.backend.pdfContext(path, inline, limit);
      this.#prepared.set(path, job);
    }
    try {
      const context = await job;
      if (this.#prepared.get(path) === job && !this.#pdfTexts.has(path)) {
        if ("file" in context) this.#textFiles.set(context.file, path);
        else {
          this.#prepared.delete(path);
          this.#pdfTexts.set(path, Promise.resolve(context.text));
        }
      }
      return context;
    } catch {
      if (this.#prepared.get(path) === job) this.#prepared.delete(path);
      return { text: await this.pdfText(path) };
    }
  }

  async cachedPdfRange(path: string, range: { page?: number; line?: number; limit?: number }): Promise<string | null> {
    const job = this.#prepared.get(path);
    if (!job || this.#pdfTexts.has(path)) return null;
    try {
      if ("file" in await job) return await this.#deps.backend.pdfContextRead(path, range);
    } catch {
      // A pruned cache can be recovered from the vault through pdfText.
    }
    return null;
  }

  /** The text of the PDF at `rel`, extracted once (not kept if it fails,
   *  so the next ask tries again). */
  pdfText(rel: string): Promise<string> {
    let text = this.#pdfTexts.get(rel);
    if (text === undefined) {
      const job = this.#deps.pdfText(rel);
      this.#pdfTexts.set(rel, (text = job));
      job.catch(() => {
        if (this.#pdfTexts.get(rel) === job) this.#pdfTexts.delete(rel);
      });
    }
    return text;
  }

  /** The text of a vault file (an open note's from its editor). */
  async #vaultText(rel: string): Promise<string> {
    const open = this.#deps.docs().openText(rel);
    if (open !== null) return open;
    try {
      return isPdf(rel) ? await this.pdfText(rel) : (await this.#deps.backend.readNote(rel)).text;
    } catch (e) {
      throw failure(e, rel);
    }
  }

  /** A file of the agent's own skills, which are outside the vault. */
  async #skillText(path: string): Promise<string> {
    try {
      return await this.#deps.backend.skillRead(path);
    } catch (e) {
      throw failure(e, path);
    }
  }

  async read({ path, line, limit }: ReadTextFile): Promise<{ content: string }> {
    const root = this.#deps.root()?.replace(/\/$/, "");
    const skill = SKILL_FILE.test(path) && !(root && path.startsWith(`${root}/`));
    const rel = skill ? path : this.pdfOf(path) ?? this.vaultPath(path);
    if (!skill && this.#prepared.has(rel)) {
      const content = await this.cachedPdfRange(rel, {
        line: Math.max(1, line ?? 1), limit: limit == null ? undefined : Math.max(0, limit),
      });
      if (content !== null) return { content };
    }
    const { backend } = this.#deps;
    if (!skill && !isPdf(rel) && (line != null || limit != null) && backend.readNoteLines && this.#deps.docs().openText(rel) === null) {
      try {
        return { content: await backend.readNoteLines(rel, Math.max(1, Math.trunc(line ?? 1)), limit == null ? undefined : Math.max(0, Math.trunc(limit))) };
      } catch (e) {
        throw failure(e, rel);
      }
    }
    const text = await (skill ? this.#skillText(path) : this.#vaultText(rel));
    if (line == null && limit == null) return { content: text };
    const lines = text.split("\n");
    const from = Math.max(0, (line ?? 1) - 1);
    const to = limit == null ? lines.length : from + Math.max(0, limit);
    return { content: lines.slice(from, to).join("\n") };
  }

  async write({ sessionId, path, content }: WriteTextFile): Promise<null> {
    const rel = this.vaultPath(path);
    const docs = this.#deps.docs();
    try {
      await this.#fillUntitled(rel, sessionId);
      if (docs.edit(rel, () => content, { flash: true, reveal: true, user: false })) {
        // On disk too, for what the agent does next (a shell command, say).
        await docs.flush();
      } else {
        await this.#writeFile(rel, content);
      }
    } catch (e) {
      throw failure(e, rel);
    }
    this.#deps.edited(rel, sessionId);
    return null;
  }

  /** Put a file back as it was before `change`, if it is still as `change`
   *  left it (an open note in its editor, so ⌘Z redoes it); false if it has
   *  changed since. A file the change created goes to the Trash. */
  async undo({ path, before, after }: FileChange): Promise<boolean> {
    const rel = this.vaultPath(path);
    const docs = this.#deps.docs();
    let now = docs.openText(rel);
    if (now === null) {
      try {
        now = (await this.#deps.backend.readNote(rel)).text;
      } catch (e) {
        if (!isBackendError(e, "notFound")) throw e;
      }
    }
    // A deleted file's text after is "".
    if (now === null ? after !== "" : now !== after) return false;
    if (before === null) {
      if (!(await this.#unfill(rel))) await this.#deps.trash(rel);
    } else await this.#put(rel, before);
    return true;
  }

  /** A new note beside the empty "Untitled" one the message went with
   *  fills that one, named as the agent named it: it lands where the user
   *  is looking. If the rename can't be done, it's written on its own. */
  async #fillUntitled(rel: string, sessionId: string) {
    const untitled = this.#untitledFor(rel, sessionId);
    if (!untitled) return;
    this.#filling.add(untitled);
    try {
      await this.#deps.rename(untitled, rel);
      this.#filled.set(rel, untitled);
    } catch {
      // Written as a note of its own.
    } finally {
      this.#filling.delete(untitled);
    }
  }

  /** Empty `rel` and give it back its Untitled name, if the agent filled
   *  the user's Untitled note to make it; false otherwise. */
  async #unfill(rel: string): Promise<boolean> {
    const untitled = this.#filled.get(rel);
    if (!untitled) return false;
    try {
      await this.#put(rel, "");
      await this.#deps.rename(rel, untitled);
    } catch {
      return false;
    }
    this.#filled.delete(rel);
    return true;
  }

  /** The note the message went with, if it's an "Untitled" one (as New
   *  note names them) with nothing in it, in the folder of `rel`, a note of
   *  its kind that doesn't exist yet. */
  #untitledFor(rel: string, sessionId: string): string | null {
    const docs = this.#deps.docs();
    const note = this.#deps.about(sessionId);
    if (!note || !isUntitled(note) || parentOf(note) !== parentOf(rel) || this.#filling.has(note)) return null;
    if (!isMarkdown(rel) || docs.openText(rel) !== null || this.#deps.files().includes(rel)) return null;
    return docs.openText(note)?.trim() === "" ? note : null;
  }

  /** Put `text` in `rel`: through its editor if it's open (so ⌘Z takes it
   *  back), otherwise on disk. */
  async #put(rel: string, text: string) {
    if (!this.#deps.docs().edit(rel, () => text, { flash: true, reveal: true })) await this.#writeFile(rel, text);
  }

  async #writeFile(rel: string, content: string) {
    const { backend } = this.#deps;
    let hash: string | null = null;
    try {
      hash = (await backend.readNote(rel)).hash;
    } catch (e) {
      if (!isBackendError(e, "notFound")) throw e;
    }
    if (hash === null) {
      await backend.createNote(rel, content);
      return;
    }
    const outcome = await backend.writeNote(rel, content, hash);
    if (outcome.status === "conflict") {
      // Changed between our read and write: try once more on the new text.
      const again = await backend.writeNote(rel, content, outcome.disk_hash);
      if (again.status === "conflict") throw new Error(`${rel} keeps changing on disk; not written`);
    }
  }
}

function failure(e: unknown, path: string): RpcFailure {
  if (e instanceof RpcFailure) return e;
  if (isBackendError(e, "notFound")) return new RpcFailure(NOT_FOUND, `${path} doesn't exist`);
  return new RpcFailure(INVALID_PARAMS, errorMessage(e));
}
