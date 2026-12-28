// Plain-text stream output, kept incrementally as chunks arrive. Finished
// lines and the open line are append-only blocks, so a long unbroken line
// doesn't get copied again for every chunk.
import type { AnsiPart } from "../ipc";

export const CSI_RE = /\u001b\[[0-?]*[ -/]*[@-~]/g;

export const collapseOverprinted = (s: string) => {
  const crlf = s.replace(/\r\n/g, "\n");
  if (!crlf.includes("\r")) return crlf;
  return crlf
    .split("\n")
    .map((line) => {
      const trimmed = line.replace(/\r+$/, "");
      const cr = trimmed.lastIndexOf("\r");
      return cr >= 0 ? trimmed.slice(cr + 1) : trimmed;
    })
    .join("\n");
};

/** Small pieces join into blocks of about this many bytes; large incoming
 *  chunks stay whole rather than being copied again. */
const BLOCK_BYTES = 16 * 1024;
/** Even tiny writes join after this many pieces, bounding the DOM parts a
 *  growing tail makes. */
const BLOCK_PARTS = 64;

/** The visible part of one open line after carriage returns are applied as
 *  the old stream view applied them: text after the last effective CR. */
class OpenLine {
  #blocks: string[] = [];
  #pieces: string[] = [];
  #pieceBytes = 0;
  #visible = false;
  #cr = false;

  write(text: string) {
    if (!text) return;
    if (this.#cr) {
      this.#clear();
      this.#cr = false;
    }
    if (!this.#visible && /\S/.test(text)) this.#visible = true;
    if (text.length >= BLOCK_BYTES) {
      this.#flushPieces();
      this.#blocks.push(text);
      return;
    }
    this.#pieces.push(text);
    this.#pieceBytes += text.length;
    if (this.#pieceBytes >= BLOCK_BYTES || this.#pieces.length >= BLOCK_PARTS) this.#flushPieces();
  }

  cr() {
    this.#cr = true;
  }

  get empty() {
    return !this.#blocks.length && !this.#pieces.length && !this.#cr;
  }

  /** Put this line and its newline in `out`, then start the next line. A CR
   *  just before the newline is part of the line ending, not an overwrite. */
  finish(out: string[]) {
    this.#cr = false;
    for (const block of this.#blocks) out.push(block);
    for (const piece of this.#pieces) out.push(piece);
    out.push("\n");
    this.#clear();
  }

  tail(): AnsiPart[] {
    if (!this.#visible) return [];
    return [...this.#blocks, ...this.#pieces].map((text) => ({ text, cls: null }));
  }

  #flushPieces() {
    if (!this.#pieces.length) return;
    this.#blocks.push(this.#pieces.join(""));
    this.#pieces = [];
    this.#pieceBytes = 0;
  }

  #clear() {
    this.#blocks = [];
    this.#pieces = [];
    this.#pieceBytes = 0;
    this.#visible = false;
  }
}

/** Incremental plain-text form of one stream. Its result matches the old
 *  whole-string fallback, but never concatenates the whole open line. */
export class PlainStreamText {
  #line = new OpenLine();

  add(delta: string): { lines: AnsiPart[][]; tail: AnsiPart[] } {
    const text = delta.replace(CSI_RE, "");
    const finished: string[] = [];
    let start = 0;
    const firstEnd = text.indexOf("\n");
    if (firstEnd >= 0) {
      this.#writePiece(text.slice(0, firstEnd));
      this.#line.finish(finished);
      start = firstEnd + 1;
    }
    if (this.#line.empty && text.indexOf("\r", start) < 0) {
      // Complete lines without overprinting pass through as one slice; only
      // a partial last line goes into the incremental open-line blocks.
      const cut = text.lastIndexOf("\n") + 1;
      if (cut > start) {
        finished.push(text.slice(start, cut));
        start = cut;
      }
    } else {
      for (;;) {
        const end = text.indexOf("\n", start);
        if (end < 0) break;
        this.#writePiece(text.slice(start, end));
        this.#line.finish(finished);
        start = end + 1;
      }
    }
    this.#writePiece(text.slice(start));
    const lines: AnsiPart[][] = [];
    if (finished.length) {
      const chunk = finished.join("").replace(/^(?:[^\S\n]*\n)+/, "");
      if (chunk.trim()) lines.push([{ text: chunk, cls: null }]);
    }
    return { lines, tail: this.#line.tail() };
  }

  #writePiece(piece: string) {
    let start = 0;
    for (;;) {
      const cr = piece.indexOf("\r", start);
      if (cr < 0) {
        this.#line.write(piece.slice(start));
        return;
      }
      this.#line.write(piece.slice(start, cr));
      this.#line.cr();
      start = cr + 1;
    }
  }
}
