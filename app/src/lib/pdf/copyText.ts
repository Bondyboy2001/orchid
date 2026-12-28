// Copying code out of a PDF: its indentation and blank lines are where the
// text sits on the page, not characters, so the text layer copies flat.
// Lines in a monospace font get them back from their positions.

export interface CopiedLine {
  text: string;
  /** Where the line's first text starts, and its top (CSS pixels). */
  left: number;
  top: number;
  /** One character's width and the line's height, for monospace lines. */
  mono: { charWidth: number; height: number } | null;
}

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

/** The lines as text, code lines indented and spaced as on the page; null
 *  when that changes nothing (copy as usual). */
export function linesText(lines: CopiedLine[]): string | null {
  const out: string[] = [];
  let changed = false;
  for (let i = 0; i < lines.length; ) {
    if (!lines[i].mono) out.push(lines[i++].text);
    else {
      let end = i;
      while (end < lines.length && lines[end].mono) end++;
      const run = lines.slice(i, end);
      const base = Math.min(...run.map((l) => l.left));
      const char = median(run.map((l) => l.mono!.charWidth));
      const step = median(run.map((l) => l.mono!.height));
      run.forEach((l, j) => {
        if (j > 0 && l.top - run[j - 1].top > step * 1.6) (out.push(""), (changed = true));
        const indent = Math.max(0, Math.round((l.left - base) / char));
        if (indent) changed = true;
        out.push(" ".repeat(indent) + l.text.trimStart());
      });
      i = end;
    }
  }
  return changed ? out.join("\n") : null;
}

/** The selected text in `root`'s text layers, as lines with where they sit. */
export function selectedLines(selection: Selection, root: Element): CopiedLine[] | null {
  if (selection.isCollapsed || selection.rangeCount !== 1) return null;
  const range = selection.getRangeAt(0);
  const layers = [...root.querySelectorAll(".textLayer")].filter((l) => range.intersectsNode(l));
  if (!layers.length) return null;
  const lines: CopiedLine[] = [];
  let line: CopiedLine | null = null;
  const end = () => {
    if (line?.text.trim()) lines.push(line);
    line = null;
  };
  for (const layer of layers) {
    const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!range.intersectsNode(node)) continue;
      if (node.nodeName === "BR") end();
      if (node.nodeType !== Node.TEXT_NODE) continue;
      const whole = node.nodeValue ?? "";
      const from = node === range.startContainer ? range.startOffset : 0;
      const to = node === range.endContainer ? range.endOffset : whole.length;
      const text = whole.slice(from, to);
      const span = node.parentElement;
      if (!text || !span || (!line && !text.trim())) continue;
      if (!line) {
        const box = span.getBoundingClientRect();
        const mono = /monospace/i.test(getComputedStyle(span).fontFamily) && whole.length > 0;
        line = {
          text: "",
          left: box.left + (box.width / whole.length) * from,
          top: box.top,
          mono: mono ? { charWidth: box.width / whole.length, height: box.height } : null,
        };
      }
      line.text += text;
    }
    end();
  }
  return lines;
}

/** `range` cut into one range for each of `root`'s text layers it has text in. */
export function rangesByLayer(range: Range, root: Element): Range[] {
  const parts: Range[] = [];
  for (const layer of root.querySelectorAll(".textLayer")) {
    if (!range.intersectsNode(layer)) continue;
    const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
    let first: Node | null = null;
    let last: Node | null = null;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!range.intersectsNode(node)) continue;
      first ??= node;
      last = node;
    }
    if (!first || !last) continue;
    const part = document.createRange();
    part.setStart(first, first === range.startContainer ? range.startOffset : 0);
    part.setEnd(last, last === range.endContainer ? range.endOffset : last.nodeValue!.length);
    if (part.toString().trim()) parts.push(part);
  }
  return parts;
}
