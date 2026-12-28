import type { Facet, Text } from "@codemirror/state";
import { hoverTooltip, type Rect } from "@codemirror/view";
import { renderMath } from "../math/render";
import { calloutPreview } from "./calloutPreview";
import { parseTable } from "./blocks";
import { referenceAt } from "./crossReferences";
import { numberedTex } from "./equations";
import { footnotePreviewAt } from "./footnotes";
import { stripQuotePrefix } from "./syntax";
import { type PreviewHooks, releaseEmbeds, renderInline } from "./widgets";

const imageLine = /^!\[(?:\[.+?\]\]|[^\]]*\]\(.+\))$/;
const captionLine = /^(?:\*\*)?Figure\s+(?:F\.?[A-Z\d]+\.\d+[a-z]?|\d+(?:\.\d+)*[a-z]?)(?=\*\*|:|\.\s)/i;

// Captions may precede or follow the image. Only step past prose when the
// label is on a line of its own and that prose continues the caption.
function figure(doc: Text, from: number, to: number, hooks: PreviewHooks | null, dom: HTMLElement) {
  const line = doc.lineAt(from);
  const text = (n: number) => doc.line(n).text.replace(/^[ \t>]+/, "").trim();
  const adjacent = (n: number, step: number) => {
    while (n > 0 && n <= doc.lines && !text(n)) n += step;
    return n > 0 && n <= doc.lines ? n : 0;
  };
  const before = adjacent(line.number - 1, -1);
  let after = adjacent(line.number + 1, 1);
  let caption = doc.sliceString(to, line.to).replace(/^[:.]?(?:\*\*)?[:.]?\s*/, "").trim();
  const callout = calloutPreview(doc, line.number);
  if (callout) {
    caption = [caption, callout.caption].filter(Boolean).join(" ");
    after = callout.media;
  } else if (!caption) {
    const parts = [];
    while (after && after <= line.number + 10) {
      const part = text(after);
      if (/^(?:!\[|\||#|\$\$|`{3}|\*\*Figure\b)/i.test(part)) break;
      parts.push(part);
      after = adjacent(after + 1, 1);
      if (after && !imageLine.test(text(after)) && !text(after).startsWith("*") && !doc.line(after - 1).text.trim()) break;
    }
    caption = parts.join(" ");
  }
  const claimedByPrevious = (imgLine: number) => {
    let n = adjacent(imgLine - 1, -1);
    while (n && imgLine - n <= 10) {
      const t = text(n);
      if (/^(?:!\[|\||#|\$\$|`{3})/.test(t)) return false;
      if (captionLine.test(t)) {
        const prev = adjacent(n - 1, -1);
        return !(prev && imageLine.test(text(prev)));
      }
      const next = adjacent(n - 1, -1);
      if (next && !captionLine.test(text(next)) && !text(next).startsWith("*") && !doc.line(n - 1).text.trim()) break;
      n = next;
    }
    return false;
  };
  const image = !callout && before && imageLine.test(text(before)) && !claimedByPrevious(before)
    ? before
    : after && imageLine.test(text(after))
      ? after
      : 0;
  if (image) {
    const media = document.createElement("div");
    media.className = "cm-reference-media";
    media.append(renderInline(text(image), hooks));
    const img = media.querySelector("img");
    if (img) {
      img.addEventListener("error", () => media.remove());
      dom.append(media);
    } else releaseEmbeds(media);
  } else if (after && text(after).startsWith("|") && after < doc.lines && /^\|\s*:?-+/.test(text(after + 1))) {
    const lines = [];
    for (let n = after; n <= doc.lines && n < after + 12 && text(n).startsWith("|"); n++) lines.push(text(n));
    const table = document.createElement("table");
    const { header, rows } = parseTable(lines.join("\n"));
    for (const row of [header, ...rows]) {
      const tr = table.insertRow();
      for (const cell of row) tr.insertCell().append(renderInline(cell, hooks));
    }
    const grid = document.createElement("div");
    grid.className = "cm-reference-grid";
    grid.append(table);
    dom.append(grid);
  }
  if (caption) {
    const description = document.createElement("div");
    description.className = "cm-reference-caption";
    description.append(renderInline(caption, hooks));
    dom.append(description);
  }
}

function renderMarkdownBody(raw: string, hooks: PreviewHooks | null, dom: HTMLElement) {
  const parts = raw.split(/\$\$([\s\S]+?)\$\$/);
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i].trim();
    if (!part) continue;
    if (i % 2 === 1) {
      const formula = document.createElement("div");
      formula.className = "cm-reference-formula";
      renderMath(part, formula, true);
      dom.append(formula);
    } else {
      const body = document.createElement("div");
      body.className = "cm-reference-caption";
      body.append(renderInline(part, hooks));
      dom.append(body);
    }
  }
}

export function referencePreview(hooks: Facet<PreviewHooks, PreviewHooks | null>) {
  return hoverTooltip((view, pos, side) => {
    const { state } = view;
    const { doc } = state;
    const hit = referenceAt(doc, pos, side);
    if (!hit) {
      const note = footnotePreviewAt(doc, pos, side);
      if (!note) return null;
      return {
        pos: note.from, end: note.to, above: true,
        create() {
          const dom = document.createElement("div");
          dom.className = "cm-reference-preview";
          dom.setAttribute("role", "tooltip");
          renderMarkdownBody(note.raw, state.facet(hooks), dom);
          return { dom, resize: true, destroy: () => releaseEmbeds(dom) };
        },
      };
    }
    const { ref, target } = hit;
    return {
      pos: ref.from, end: ref.to, above: true,
      create() {
        const dom = document.createElement("div");
        dom.className = "cm-reference-preview";
        dom.setAttribute("role", "tooltip");
        const label = document.createElement("div");
        label.className = "cm-reference-label";
        label.textContent = target.title;
        dom.append(label);
        if (target.mathEnd !== undefined) {
          const depth = doc.sliceString(doc.lineAt(target.from).from, target.from).split(">").length - 1;
          const tex = stripQuotePrefix(doc.sliceString(target.from + 2, target.mathEnd), depth).trim();
          const formula = document.createElement("div");
          formula.className = "cm-reference-formula";
          renderMath(numberedTex(state, { from: target.from, tex, display: true }), formula, true);
          dom.append(formula);
        } else if (ref.key.startsWith("F") || ref.key.startsWith("T")) {
          figure(doc, target.from, target.to, state.facet(hooks), dom);
        } else if (ref.key.startsWith("B:") || ref.key.startsWith("S")) {
          const startLine = doc.lineAt(target.from).number;
          const excerpt: string[] = [];
          for (let n = startLine + 1; n <= doc.lines && excerpt.length < 4; n++) {
            const cleaned = doc.line(n).text.replace(/^[ \t>]+/, "").trim();
            if (!cleaned) {
              if (excerpt.length > 0) break;
              continue;
            }
            if (/^#{1,6}\s/.test(cleaned)) break;
            excerpt.push(cleaned);
          }
          if (excerpt.length > 0) {
            const body = document.createElement("div");
            body.className = "cm-reference-caption";
            body.append(renderInline(excerpt.join(" "), state.facet(hooks)));
            dom.append(body);
          }
        }
        const hasMedia = () => dom.querySelector(".cm-reference-media") !== null;
        // In the middle of the window, or of what a live website leaves of it.
        const centerMedia = (space: Rect) => {
          const parent = dom.parentElement;
          if (!parent?.classList.contains("cm-tooltip") || !hasMedia()) return;
          const whole = space.right - space.left >= view.dom.ownerDocument.documentElement.clientWidth;
          const from = parent.style.position === "absolute" ? view.dom.getBoundingClientRect().left : 0;
          parent.style.left = whole ? "50%" : `${(space.left + space.right) / 2 - from}px`;
          parent.style.top = "50%";
        };
        return { dom, resize: !hasMedia(), overlap: hasMedia(), positioned: centerMedia, destroy: () => releaseEmbeds(dom) };
      },
    };
  }, { hoverTime: 240, hideOnChange: true });
}
