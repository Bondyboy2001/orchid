// What a copilot message says to the agent: the user's words, the open and
// attached files, code and PDF pages. It remembers what each chat's session
// has had, so nothing goes twice. No UI state.
import { fileName, isHtml, isLean, isNote, isPdf, isText, showsWebsite } from "../paths";
import type { ContentBlock } from "../agent/acp";
import { MODEL_IMAGES } from "../agent/toolReply";
import { movedLines, unifiedDiff } from "../agent/diff";
import type { AgentFiles } from "../agent/files";
import { BLOCK_OUTPUT_MAX, digest, type SentState, tailOf } from "../agent/history";
import { PDF_WINDOW_LIMIT, pdfPageWindow } from "../agent/pdfPages";
import { builtinSkillBody, type Skill } from "../agent/skills";
import type { Backend } from "../ipc";
import type { CopilotHub } from "./copilotHub";
import { base64Of, BESIDE_INLINE_LIMIT, citing, linesAround, mimeOf, named, PDF_INLINE_LIMIT, type PromptContext, type Turn } from "./copilotHelpers";

interface MessageDeps {
  backend: Backend;
  files: AgentFiles;
  pageMarks: CopilotHub["pdfPageMarks"];
  sessionId(): string;
  /** Orchid's instructions for the agent. */
  primer(): string;
}

export class CopilotMessage {
  /** The agent takes text as a `resource` block (ACP embedded context). */
  embeds = false;
  /** The agent takes images in a message. */
  images = false;
  readonly #deps: MessageDeps;
  /** PDFs and web pages whose text this chat has had (it stays in the
   *  agent's history): the file it was saved to, or null if it went in a message. */
  #pdfsSent = new Map<string, string | null>();
  /** The address each web page among them was read at. */
  #sitesSent = new Map<string, string>();
  /** The text of each note this chat has had (null once the chat is reopened,
   *  when only its `digest` is kept), and whether the agent has it
   *  `whole` (it went in a message, not as a link: a change then goes as a
   *  diff). opencode puts a linked note's whole text in the message, so a
   *  note goes again only once changed. `edited`: the agent has changed it
   *  since, and the user may have taken that back (`noteEdited`). */
  #notesSent = new Map<string, { text: string | null; hash: string; whole: boolean; edited?: boolean }>();
  /** The lines last sent of each note too long to send whole (`#openFile`). */
  #linesSent = new Map<string, { hash: string; from: number; to: number }>();
  #skillsSent = new Map<string, string>();
  #primerSent = false;
  #primerDigest: { text: string; hash: string } | null = null;
  /** The pages of each long PDF this chat has had, each as the `digest` of
   *  its text as it went (one cut short isn't the whole page). */
  #pagesSent = new Map<string, Set<string>>();

  constructor(deps: MessageDeps) {
    this.#deps = deps;
  }

  #primerHash(): string {
    const text = this.#deps.primer();
    if (this.#primerDigest?.text === text) return this.#primerDigest.hash;
    const hash = digest(text);
    this.#primerDigest = { text, hash };
    return hash;
  }

  /** What session `session` has been sent so far, to keep with its chat. */
  sentState(session: string): SentState {
    return {
      session,
      primer: this.#primerSent ? this.#primerHash() : null,
      notes: Object.fromEntries([...this.#notesSent].map(([path, { hash, whole }]) => [path, { hash, whole }])),
      // (A long one went as a file, which is named again each time.)
      inline: [...this.#pdfsSent].flatMap(([path, file]) => (file === null ? [path] : [])),
      ...(this.#skillsSent.size ? { skills: Object.fromEntries(this.#skillsSent) } : {}),
      ...(this.#linesSent.size ? { lines: Object.fromEntries(this.#linesSent) } : {}),
      ...(this.#pagesSent.size ? { pages: Object.fromEntries([...this.#pagesSent].map(([path, keys]) => [path, [...keys]])) } : {}),
    };
  }

  /** A reopened session still has what it was sent (`sentState`). */
  recall(sent: SentState) {
    this.#primerSent = sent.primer === this.#primerHash();
    for (const [path, note] of Object.entries(sent.notes)) this.#notesSent.set(path, { ...note, text: null });
    for (const path of sent.inline) this.#pdfsSent.set(path, null);
    if (sent.skills) {
      for (const [name, hash] of Object.entries(sent.skills)) this.#skillsSent.set(name, hash);
    }
    for (const [path, lines] of Object.entries(sent.lines ?? {})) this.#linesSent.set(path, lines);
    for (const [path, keys] of Object.entries(sent.pages ?? {})) this.#pagesSent.set(path, new Set(keys));
  }

  /** Orchid's instructions, once per session, unless the agent took them as
   *  its system prompt. Last in the message: between the message and the file,
   *  “make a table of this” was at times answered with a table of these
   *  instructions; first, agents name the chat after them. */
  instructions(inSystemPrompt: boolean): ContentBlock[] {
    const due = !this.#primerSent && !inSystemPrompt;
    this.#primerSent = true;
    return due ? [{ type: "text", text: `(About Orchid, for this whole chat:\n\n${this.#deps.primer()})` }] : [];
  }

  /** Whether this chat has had the text of the PDF at `path`. */
  hasPdf(path: string): boolean {
    return this.#pdfsSent.has(path);
  }

  /** The agent has changed `path`, or its change was undone: say how it is
   *  now next time, against the text it was sent; with none kept, send it again. */
  noteEdited(path: string) {
    const note = this.#notesSent.get(path);
    if (note && note.text !== null && (note.whole || this.#linesSent.get(path)?.hash === note.hash)) note.edited = true;
    else {
      this.#notesSent.delete(path);
      this.#linesSent.delete(path);
    }
  }

  /** A message about `paths` failed: the agent may not have got them, nor
   *  the instructions and skills. */
  forgetTurn(paths: Iterable<string>) {
    for (const path of paths) {
      for (const sent of [this.#pdfsSent, this.#sitesSent, this.#notesSent, this.#linesSent, this.#pagesSent]) sent.delete(path);
    }
    this.#primerSent = false;
    this.#skillsSent.clear();
  }

  /** A fresh session has had nothing. */
  forget() {
    this.#primerSent = false;
    this.#notesSent.clear();
    this.#linesSent.clear();
    this.#skillsSent.clear();
    this.#pagesSent.clear();
    this.#pdfsSent.clear();
    this.#sitesSent.clear();
    this.#deps.files.forgetPdfs();
  }

  async build({ message, context, beside, attached, snippets }: Turn, root: string, skill: Skill | undefined, bareEmbeds = false): Promise<ContentBlock[]> {
    const blocks: ContentBlock[] = [{ type: "text", text: message || "(See the text I pasted.)" }];
    const isTextbook = skill?.name === "textbook";
    if (skill) {
      const body = skill.path ? await this.#deps.backend.skillRead(skill.path) : builtinSkillBody(skill.name, message);
      const hash = body ? digest(body) : "";
      if (body && this.#skillsSent.get(skill.name) === hash) {
        blocks.push({ type: "text", text: `(Continue applying Orchid skill /${skill.name} already provided earlier in this chat.)` });
      } else {
        if (body) this.#skillsSent.set(skill.name, hash);
        blocks.push({ type: "text", text: `Apply Orchid skill /${skill.name} (${skill.path ?? "built in"}) to this request:\n${body}` });
      }
    }
    for (const { path, from, to, language, code, output, cell, selection, pasted } of snippets) {
      if (pasted) {
        blocks.push({ type: "text", text: `(Text I pasted:\n\n\`\`\`\`\n${code}\n\`\`\`\`)` });
        continue;
      }
      if (selection) {
        blocks.push({ type: "text", text: `(This is about the text I selected at lines ${from}–${to} of “${path}” in the vault. If I ask for it to be rewritten, answer with only the new text and don't edit the file: Orchid offers to put your answer in its place.\n\n\`\`\`\`\n${code}\n\`\`\`\`)` });
        continue;
      }
      const printed = output?.trim() ? `\n\nIts latest output:\n\n\`\`\`\`text\n${tailOf(output.trim(), BLOCK_OUTPUT_MAX)}\n\`\`\`\`` : "";
      const where = cell !== undefined ? `cell ${cell} (lines ${from}–${to})` : `the code block at lines ${from}–${to}`;
      blocks.push({ type: "text", text: `(This is about ${where} of “${path}” in the vault; any edit I ask for goes there:\n\n\`\`\`\`${language}\n${code}\n\`\`\`\`${printed})` });
    }
    const fileUri = (path: string) => `file://${encodeURI(path.startsWith("/") ? path : `${root.replace(/\/$/, "")}/${path}`)}`;
    const attachedWork = attached.length
      ? Promise.all(
          attached.map(async (path) => {
            const uri = fileUri(path);
            const itemBlocks: ContentBlock[] = [];
            let line = `\n- “${path}”`;
            // A vault PDF goes as its text alone (see `#pdfContext`), except for `/textbook` where it's a reference PDF.
            if (isPdf(path) && !path.startsWith("/")) {
              line += isTextbook
                ? " (reference PDF — use `outline` and `read_pdf_pages` to verify specific pages)"
                : `:${await this.#pdfContext(path, uri, itemBlocks)}`;
            }
            else if (this.images && MODEL_IMAGES.has(mimeOf(path).mimeType ?? "")) itemBlocks.push(await this.#image(path, uri));
            else itemBlocks.push({ type: "resource_link", uri, name: fileName(path), ...mimeOf(path) });
            return { line, itemBlocks };
          }),
        )
      : null;
    const openFiles = context ? [context, ...beside] : beside;
    const openWork = Promise.all(
      openFiles.map(async (open) => {
        const fileBlocks: ContentBlock[] = [];
        await this.#openFile(open, open === context, fileUri, fileBlocks, isTextbook);
        return fileBlocks;
      }),
    );
    const [attachedResults, openResults] = await Promise.all([attachedWork, openWork]);
    if (attachedResults) {
      let said = "";
      for (const { line, itemBlocks } of attachedResults) {
        said += line;
        blocks.push(...itemBlocks);
      }
      blocks.push({ type: "text", text: `(Files I've attached${attached.some((p) => !p.startsWith("/")) ? ", vault paths relative to the vault folder" : ""}:${said})` });
    }
    for (const fileBlocks of openResults) blocks.push(...fileBlocks);
    return bareEmbeds ? blocks.flatMap((block) => named(block, root)) : blocks;
  }

  /** Add file `open` to a message's `blocks`: the one the user is looking at
   *  (`active`), or one showing beside it. */
  async #openFile(open: PromptContext, active: boolean, fileUri: (path: string) => string, blocks: ContentBlock[], skipPdfEmbed = false) {
    const uri = fileUri(open.path);
    const lead = active ? "I'm looking at" : open.tab ? "Also open in another tab:" : "Also open beside it:";
    const pdf = isPdf(open.path);
    const website = showsWebsite(open.path);
    const text = isText(open.path);
    const now = text ? await this.#noteText(open.path) : null;
    const before = now === null ? undefined : this.#notesSent.get(open.path);
    const hash = now === null ? "" : digest(now);
    const inlineLimit = active ? PDF_INLINE_LIMIT : BESIDE_INLINE_LIMIT;
    // One that went as a link when it was beside goes whole once it's looked at, if it fits.
    const unchanged = now !== null && before?.hash === hash && (before.whole || !this.embeds || now.length > inlineLimit);
    // A note too long to send whole, whose lines around the cursor the agent has: where they are now.
    const lines = this.#linesSent.get(open.path);
    const known = active && now !== null && now.length > inlineLimit && before && !before.whole && lines?.hash === before.hash ? lines : null;
    const moved = known && !unchanged && before!.text !== null ? movedLines(before!.text, now!, known) : null;
    const follows = !!moved && !!open.line && open.line >= moved.from && open.line <= moved.to;
    if (text && !unchanged) {
      const mimeType = isNote(open.path) ? "text/markdown" : (mimeOf(open.path).mimeType ?? "text/plain");
      // Its text too, where the agent takes it: a link alone costs the model a
      // step to read the file before it can answer.
      const body = this.embeds ? now : null;
      const change = body !== null && (before?.whole || follows) && before!.text !== null ? unifiedDiff(before!.text, body) : "";
      let whole = true;
      if (body !== null && change && change.length < (follows ? PDF_WINDOW_LIMIT : body.length) / 2) {
        whole = !follows;
        if (moved) this.#linesSent.set(open.path, { hash, ...moved });
        blocks.push({ type: "text", text: `(“${open.path}” has changed since I last sent it${follows ? " (in part)" : ""}. The change${before!.edited ? ", with any edits of yours still in it" : ""}, as a unified diff:\n\n\`\`\`\`diff\n${change}\n\`\`\`\`\nIf you no longer have its earlier text, read the file.)` });
      } else if (body !== null && body.length <= inlineLimit) {
        blocks.push({ type: "resource", resource: { uri, mimeType, text: body } });
      } else {
        blocks.push({ type: "resource_link", uri, name: fileName(open.path), mimeType });
        whole = false;
      }
      if (now !== null) this.#notesSent.set(open.path, { text: now, hash, whole });
    } else if (unchanged && before!.edited) {
      before!.edited = false;
      blocks.push({ type: "text", text: `(“${open.path}” is exactly as I last gave it to you: any change you've made to it since isn't in it.)` });
    } else if (!text && !pdf && !website) {
      // A drawing, an image or another file: the image itself where the model takes one.
      const image = this.images && MODEL_IMAGES.has(mimeOf(open.path).mimeType ?? "");
      blocks.push(image ? await this.#image(open.path, uri) : { type: "resource_link", uri, name: fileName(open.path), ...mimeOf(open.path) });
    }
    // A long note's lines around the cursor go too, so asking about them takes
    // no reading first: again only once it has changed or the cursor has left them.
    let part = "";
    if (now !== null && now.length > inlineLimit && !this.#notesSent.get(open.path)?.whole) {
      part = ` It's too long to send whole (${countLines(now)} lines): read the parts you need.`;
      const sent = this.#linesSent.get(open.path);
      const { line } = open;
      if (active && line && !(sent?.hash === hash && line >= sent.from && line <= sent.to)) {
        const near = linesAround(now, line, PDF_WINDOW_LIMIT);
        this.#linesSent.set(open.path, { hash, from: near.from, to: near.to });
        blocks.push({ type: "text", text: `(Lines ${near.from}–${near.to} of “${open.path}”, around my cursor:\n\n\`\`\`\`\`\n${near.text}\n\`\`\`\`\`)` });
      }
    }
    let where = pdf
      ? `(${lead} the PDF “${open.path}” in the vault${open.page ? `, page ${open.page}` : ""}.`
      : website
        ? `(${lead}`
        : `(${lead} “${open.path}” in the vault${unchanged && !part ? ", unchanged since I sent it" : ""}${open.line ? `, cursor on line ${open.line}` : ""}.${part}`;
    if (open.errors) {
      where += isHtml(open.path)
        ? ` Its page has errors:\n${open.errors}\n`
        : isLean(open.path)
          ? ` Lean reports:\n${open.errors}\n`
          : ` Its preview doesn't compile:\n${open.errors}\n`;
    }
    if (pdf) {
      where += skipPdfEmbed
        ? " Use `outline` and `read_pdf_pages` to verify specific pages."
        : await this.#pdfContext(open.path, uri, blocks, active, open.page);
    }
    if (website) where += await this.#websiteContext(open.path, uri, blocks, active, open.url);
    where += ")";
    blocks.push({ type: "text", text: where });
  }

  /** An image attachment as the image itself, read now; a link to it if it
   *  can't be read (a file outside the vault, dropped from Finder). */
  async #image(path: string, uri: string): Promise<ContentBlock> {
    const { backend } = this.#deps;
    try {
      const blob = await (await fetch(path.startsWith("/") ? backend.mediaUrl(path) : backend.assetUrl(path))).blob();
      return { type: "image", data: await base64Of(blob), mimeType: mimeOf(path).mimeType! };
    } catch {
      return { type: "resource_link", uri, name: fileName(path), ...mimeOf(path) };
    }
  }

  /** Give the agent the whole text of the PDF at `path`, once per chat:
   *  in the message if it's short, else saved to a file it can search and
   *  read (named every time, so it's never lost from view). Adds to `blocks`;
   *  returns what to say about it.
   *
   *  Neither the PDF nor the saved file goes as a `resource_link`: opencode
   *  reads every linked file whole into the message, so a book's PDF and its
   *  text (hundreds of thousands of tokens) overflow a model's context, and
   *  past about 5 MB the PDF fails opencode's own checks ("Internal service
   *  failure"). */
  async #pdfContext(path: string, uri: string, blocks: ContentBlock[], inline = true, page: number | null = null): Promise<string> {
    const pages = "each page under a [Page N] line";
    const sent = this.#pdfsSent.get(path);
    if (sent) {
      // A long PDF's current page (±1) goes too, so asking about it takes no
      // search: only the pages this chat hasn't had.
      const had = page ? await this.#pushExcerpt(path, page, blocks) : "";
      return `${had} Its whole text is in “${sent}”, ${pages}: search it and read the parts you need.`;
    }
    if (sent === null) return " Its text was sent earlier in this chat.";
    let text = "";
    try {
      const context = await this.#deps.files.preparePdf(path, inline, PDF_INLINE_LIMIT);
      if ("file" in context) {
        return this.#savedPdf(path, context.file, context.long, context.pages, page, blocks);
      }
      text = context.text;
    } catch {
      // Unreadable: the agent still has the file's path.
    }
    if (!text) return " It has no text layer (it may be scanned), so its text can't be sent.";
    const long = text.length > PDF_INLINE_LIMIT;
    if (long || !inline) {
      try {
        const file = await this.#deps.backend.pdfTextSave(path, text);
        this.#deps.files.pdfTextFile(file, path, text);
        const count = text.match(/^\[Page \d+\]$/gm)?.length ?? 0;
        return this.#savedPdf(path, file, long, count, page, blocks);
      } catch {
        // Not saved: send it all in the message instead.
      }
    }
    this.#pdfsSent.set(path, null);
    blocks.push(this.embeds
      ? { type: "resource", resource: { uri, mimeType: "text/plain", text } }
      : { type: "text", text: `Text of “${path}”:\n\n${text}` });
    return ` Its whole text is attached, ${pages}.${citing(path)}`;
  }

  async #pdfExcerpt(path: string, page: number) {
    const cached = await this.#deps.files.cachedPdfRange(path, { page, limit: PDF_WINDOW_LIMIT });
    if (cached !== null) return cached;
    try {
      const res = await this.#deps.backend.pdfReadPages(path, Math.max(1, page - 1), page + 1);
      if (res.text) {
        return res.text.length <= PDF_WINDOW_LIMIT ? res.text : `${res.text.slice(0, PDF_WINDOW_LIMIT - 1).trimEnd()}…`;
      }
    } catch {
      // Fall back to full extracted PDF text below.
    }
    const text = await this.#deps.files.pdfText(path).catch(() => "");
    return text ? pdfPageWindow(text, page, this.#deps.pageMarks, path) : "";
  }

  async #savedPdf(path: string, file: string, long: boolean, count: number, page: number | null, blocks: ContentBlock[]) {
    this.#pdfsSent.set(path, file);
    const had = page ? await this.#pushExcerpt(path, page, blocks) : "";
    return `${had} ${long ? `It's long (${count} pages with text), so its` : "Its"} whole text is in “${file}”, each page under a [Page N] line: search it and read the parts you need.${citing(path)}`;
  }

  /** Add the pages around `page` this chat hasn't had to `blocks`; returns
   *  what to say of those it has. */
  async #pushExcerpt(path: string, page: number, blocks: ContentBlock[]): Promise<string> {
    const excerpt = await this.#pdfExcerpt(path, page);
    if (!excerpt) return "";
    const sent = this.#pagesSent.get(path) ?? new Set();
    this.#pagesSent.set(path, sent);
    const had: string[] = [];
    const fresh: string[] = [];
    for (const text of excerpt.split(/\n\n(?=\[Page \d+\]\n)/)) {
      const key = digest(text);
      if (sent.has(key)) had.push((/^\[Page (\d+)\]/.exec(text)?.[1] ?? page) + (text.endsWith("…") ? " (cut short)" : ""));
      else fresh.push(text);
      sent.add(key);
    }
    if (fresh.length) blocks.push({ type: "text", text: `(Excerpt around page ${page} of “${path}”:\n\n${fresh.join("\n\n")})` });
    return had.length ? ` I sent the text of page${had.length > 1 ? "s" : ""} ${had.join(", ")} earlier in this chat.` : "";
  }

  /** Give the agent the address and whole text of the page in a Web Viewer
   *  tab, once per chat: as `#pdfContext` does, in the message if short,
   *  else saved to a file it can search. Adds to `blocks`; returns what to
   *  say about it, starting with which site it is. */
  async #websiteContext(path: string, uri: string, blocks: ContentBlock[], inline = true, showing?: string | null): Promise<string> {
    const sent = this.#pdfsSent.get(path);
    const known = this.#sitesSent.get(path);
    // Read once per chat: its text stays with the agent.
    let site = { url: known ?? "", text: "" };
    if (known === undefined) {
      try {
        site = await this.#deps.backend.websiteText(path);
      } catch {
        // Unreadable: the agent still has its address, if the tab knows it.
      }
    }
    const said = ` the web page ${site.url || showing || "in a tab"}${showing && site.url && showing !== site.url ? `, now at ${showing}` : ""}.`;
    if (sent) return `${said} Its whole text is in “${sent}”: search it and read the parts you need.`;
    if (sent === null) return `${said} Its text was sent earlier in this chat.`;
    if (!site.text) return `${said} It has no text.`;
    const long = site.text.length > PDF_INLINE_LIMIT;
    if (long || !inline) {
      try {
        const file = await this.#deps.backend.pdfTextSave(path, site.text);
        this.#deps.files.pdfTextFile(file, path, site.text);
        this.#pdfsSent.set(path, file);
        this.#sitesSent.set(path, site.url);
        return `${said} ${long ? "It's long, so its" : "Its"} whole text is in “${file}”: search it and read the parts you need.`;
      } catch {
        // Not saved: send it all in the message instead.
      }
    }
    this.#pdfsSent.set(path, null);
    this.#sitesSent.set(path, site.url);
    blocks.push(this.embeds
      ? { type: "resource", resource: { uri, mimeType: "text/plain", text: site.text } }
      : { type: "text", text: `Text of ${site.url || "the web page"}:\n\n${site.text}` });
    return `${said} Its whole text is attached.`;
  }

  async #noteText(path: string): Promise<string | null> {
    try {
      return (await this.#deps.files.read({ sessionId: this.#deps.sessionId(), path })).content;
    } catch {
      this.#notesSent.delete(path);
      return null;
    }
  }
}

function countLines(text: string): number {
  let count = 1;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) count++;
  return count;
}
