// Pasting images into a note: the editor hands the image bytes to the app,
// which saves them as attachments and inserts the embeds (`Orchid.pasteImages`).
// (A web address pasted over selected words makes them a link: `markdown()`'s
// own `pasteURLAsLink`.)
//
// Copying and pasting code keeps its indentation: a fenced block inside a
// quote or list carries its container's prefix on every following line in the
// source, which copied raw would land elsewhere as `>`s or a stray indent,
// and pasted without would fall out of the block altogether. Dragging from the
// first non-whitespace character of an indented line keeps line 1's leading
// spaces on multi-line copies, and pasting multi-line code onto an indented
// code line re-indents the block to match that line's indentation.
import type { EditorState, Extension, Line } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { codeLinePrefix, codeSlice, fenceAt, fencePrefix, isFenceClosed } from "./codeBlocks";

/** Copied text as code: a selection in a fenced block (or the caret's line,
 *  copied whole as CodeMirror does with no selection) copies with each code
 *  line's container prefix taken off, so it pastes anywhere with its
 *  indentation as written. Anything touching no code block is unchanged. */
export function copiedCode(text: string, state: EditorState): string {
  const ranges = state.selection.ranges.filter((r) => !r.empty);
  if (!ranges.length) {
    const byLine = new Map<number, Line>();
    for (const r of state.selection.ranges) {
      const line = state.doc.lineAt(r.head);
      if (!byLine.has(line.number)) byLine.set(line.number, line);
    }
    const lines = [...byLine.values()];
    const parts = lines.map((l) => codeSlice(state, l.from, l.to));
    if (!parts.some((p) => p !== null)) return text;
    return parts.map((p, i) => p ?? lines[i].text).join(state.lineBreak);
  }
  const parts = ranges.map((r) => codeSlice(state, r.from, r.to));
  if (!parts.some((p) => p !== null)) return text;
  const joined: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const r = ranges[i];
    joined.push(parts[i] ?? state.sliceDoc(r.from, r.to));
  }
  return joined.join(state.lineBreak);
}

/** Longest leading whitespace prefix shared by all non-blank lines. */
function commonIndent(lines: string[]): string {
  let shared: string | null = null;
  for (const line of lines) {
    if (line.trim() === "") continue;
    const indent = /^[ \t]*/.exec(line)![0];
    if (shared === null) {
      shared = indent;
    } else {
      let i = 0;
      const limit = Math.min(shared.length, indent.length);
      while (i < limit && shared.charCodeAt(i) === indent.charCodeAt(i)) i++;
      shared = shared.slice(0, i);
    }
    if (!shared) return "";
  }
  return shared ?? "";
}

/** Pasted text as code: into a fenced block, each following line takes the
 *  block's container prefix (if any) and the target line's code indentation
 *  (re-indenting relative to the pasted block's common indent). One already
 *  carrying the container prefix keeps its own. Anything else is unchanged. */
export function pastedCode(text: string, state: EditorState): string {
  if (state.selection.ranges.length !== 1 || !/[\r\n]/.test(text)) return text;
  const { from, to } = state.selection.main;
  const fence = fenceAt(state, from);
  if (!fence) return text;
  const end = fenceAt(state, to);
  if (!end || end.from !== fence.from || end.to !== fence.to) return text;
  const openLine = state.doc.lineAt(fence.from).number;
  const closeLine = isFenceClosed(fence) ? state.doc.lineAt(fence.to).number : Infinity;
  const fromLine = state.doc.lineAt(from);
  if (fromLine.number <= openLine || fromLine.number >= closeLine) return text;
  const prefix = codeLinePrefix(state.doc, fence, fromLine.number) ?? fencePrefix(state.doc, fence);
  const codeStart = fromLine.from + (fromLine.text.startsWith(prefix) ? prefix.length : 0);
  const before = from > codeStart ? state.doc.sliceString(codeStart, from) : "";
  const targetIndent = /^[ \t]*/.exec(before)![0];
  if (!prefix && !targetIndent) return text;
  const parts = text.split(/(\r\n|\r|\n)/);
  // A prefix of spaces alone can't tell an already-prefixed line from an indented one.
  const already = prefix.trim() !== "" ? (part: string) => part.startsWith(prefix) : () => false;
  if (!targetIndent) {
    return parts
      .map((part, i) => (i > 0 && i % 2 === 0 && !already(part) ? prefix + part : part))
      .join("");
  }
  const dedent = commonIndent(parts.filter((p, i) => i % 2 === 0 && !already(p)));
  return parts
    .map((part, i) => {
      if (i % 2 !== 0) return part;
      if (i === 0) {
        if (part.trim() === "") return "";
        return dedent && part.startsWith(dedent) ? part.slice(dedent.length) : part;
      }
      if (already(part)) return part;
      if (part.trim() === "") return i === parts.length - 1 ? prefix + targetIndent : prefix;
      const stripped = dedent && part.startsWith(dedent) ? part.slice(dedent.length) : part;
      return prefix + targetIndent + stripped;
    })
    .join("");
}

/** Copying and pasting code keeps its indentation (above). */
export const codeClipboard: Extension = [
  EditorView.clipboardOutputFilter.of(copiedCode),
  EditorView.clipboardInputFilter.of(pastedCode),
];

export interface PastedImage {
  bytes: Uint8Array;
  type: string;
}

/** Image files on the clipboard, unless it also has text (office apps put a
 *  picture of copied cells next to their text: the text is what's wanted). */
function imageFiles(data: DataTransfer | null): File[] {
  if (!data || data.getData("text/plain")) return [];
  const files = [...(data.files ?? [])].filter((f) => f.type.startsWith("image/"));
  if (files.length) return files;
  return [...(data.items ?? [])]
    .filter((i) => i.kind === "file" && i.type.startsWith("image/"))
    .flatMap((i) => i.getAsFile() ?? []);
}

/** The images a paste brings, read (null if none: let it paste as usual). */
export function readPastedImages(e: ClipboardEvent): Promise<PastedImage[]> | null {
  const files = imageFiles(e.clipboardData);
  if (files.length === 0) return null;
  e.preventDefault();
  return Promise.all(files.map(async (f) => ({ bytes: new Uint8Array(await f.arrayBuffer()), type: f.type })));
}

export function pastedImages(onImages: (images: PastedImage[]) => void) {
  return EditorView.domEventHandlers({
    paste(e, view) {
      if (view.state.readOnly) return false; // reading view
      const images = readPastedImages(e);
      void images?.then(onImages);
      return !!images;
    },
  });
}
