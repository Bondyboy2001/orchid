import { type EditorState, type Extension, type Facet, StateEffect, StateField, type Text } from "@codemirror/state";
import { type EditorView, getTooltip, type Rect, showTooltip, type Tooltip, ViewPlugin } from "@codemirror/view";
import { renderMath } from "../math/render";
import { previewKey } from "./previewKey";
import { calloutPreview } from "./calloutPreview";
import { parseTable } from "./blocks";
import { citedText } from "./citations";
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

/** How long the card stays once the pointer is off it and its reference: long
 *  enough to cross between them. */
const LEAVE_MS = 200;

const show = StateEffect.define<Tooltip | null>();
const shown = StateField.define<Tooltip | null>({
  create: () => null,
  update(value, tr) {
    if (tr.docChanged) return null;
    for (const e of tr.effects) if (e.is(show)) value = e.value;
    return value;
  },
  provide: (f) => showTooltip.from(f),
});

type Hooks = Facet<PreviewHooks, PreviewHooks | null>;

/** A card at `from` to `to`, which `fill` draws. */
function previewCard(from: number, to: number, fill: (dom: HTMLElement) => void): Tooltip {
  return {
    pos: from, end: to, above: true,
    create(view) {
      const box = document.createElement("div");
      const dom = document.createElement("div");
      dom.className = "cm-reference-preview";
      dom.setAttribute("role", "tooltip");
      box.append(dom);
      fill(dom);
      const hasMedia = () => dom.querySelector(".cm-reference-media") !== null;
      // In the middle of the window, or of what a live website leaves of it.
      const centerMedia = (space: Rect) => {
        if (!hasMedia()) return;
        const whole = space.right - space.left >= view.dom.ownerDocument.documentElement.clientWidth;
        const left = box.style.position === "absolute" ? view.dom.getBoundingClientRect().left : 0;
        box.style.left = whole ? "50%" : `${(space.left + space.right) / 2 - left}px`;
        box.style.top = "50%";
      };
      return { dom: box, resize: !hasMedia(), overlap: hasMedia(), positioned: centerMedia, destroy: () => releaseEmbeds(dom) };
    },
  };
}

/** What previews the reference at `pos`: a figure, table, equation, section or footnote. */
function previewAt(state: EditorState, pos: number, facet: Hooks): Tooltip | null {
  const { doc } = state;
  const hooks = state.facet(facet);
  const hit = referenceAt(doc, pos, 1);
  if (!hit) {
    const note = footnotePreviewAt(doc, pos, 1);
    return note && previewCard(note.from, note.to, (dom) => renderMarkdownBody(note.raw, hooks, dom));
  }
  const { ref, target } = hit;
  return previewCard(ref.from, ref.to, (dom) => {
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
      figure(doc, target.from, target.to, hooks, dom);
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
        body.append(renderInline(excerpt.join(" "), hooks));
        dom.append(body);
      }
    }
  });
}

/** What previews the citation drawn as `el`: its entry in the bibliography. */
function citationCard(view: EditorView, el: HTMLElement): Tooltip | null {
  const pos = view.posAtDOM(el);
  const text = citedText(view.state.doc, el.dataset.citation!, pos);
  return text === null ? null : previewCard(pos, pos + el.textContent!.length, (dom) => {
    const body = document.createElement("div");
    body.className = "cm-reference-caption";
    body.textContent = text;
    dom.append(body);
  });
}

/** Previews a reference, citation or footnote while ⌘ is held over it, as
 *  links (links.ts) and names in code (codeDocs.ts) are. */
export function referencePreview(hooks: Hooks): Extension {
  const pointing = ViewPlugin.fromClass(
    class {
      /** Where the pointer is over the text. */
      point: { x: number; y: number; target: Element | null } | null = null;
      leaving: ReturnType<typeof setTimeout> | undefined;
      readonly win: Window;
      readonly key: ReturnType<typeof previewKey>;

      constructor(readonly view: EditorView) {
        this.win = view.dom.ownerDocument.defaultView!;
        this.win.addEventListener("keydown", this.keydown, true);
        this.key = previewKey(this.win, () => this.onCard() || this.look(), () => this.onCard() || this.hide());
        this.win.addEventListener("mousedown", this.mousedown, true);
        this.win.addEventListener("blur", this.hide);
        view.scrollDOM.addEventListener("scroll", this.scroll, { passive: true });
        // Not `eventHandlers`: CodeMirror keeps those from what happens on a
        // widget, as an `\eqref` or a raised footnote number is drawn.
        view.contentDOM.addEventListener("mousemove", this.move);
        view.contentDOM.addEventListener("mouseleave", this.out);
      }

      destroy() {
        this.stay();
        this.win.removeEventListener("keydown", this.keydown, true);
        this.key.destroy();
        this.win.removeEventListener("mousedown", this.mousedown, true);
        this.win.removeEventListener("blur", this.hide);
        this.view.scrollDOM.removeEventListener("scroll", this.scroll);
        this.view.contentDOM.removeEventListener("mousemove", this.move);
        this.view.contentDOM.removeEventListener("mouseleave", this.out);
      }

      get card() {
        return this.view.state.field(shown);
      }

      get cardDom() {
        const { card } = this;
        return card && getTooltip(this.view, card)?.dom;
      }

      onCard() {
        return !!this.cardDom?.matches(":hover");
      }

      keydown = (e: KeyboardEvent) => {
        if (e.key === "Escape") this.hide();
      };

      mousedown = (e: MouseEvent) => {
        if (!this.cardDom?.contains(e.target as Node)) this.hide();
      };

      scroll = () => {
        if (!this.onCard()) this.hide();
      };

      move = (e: MouseEvent) => {
        this.point = { x: e.clientX, y: e.clientY, target: e.target instanceof Element ? e.target : null };
        if (this.key.moved(e)) this.look();
        else this.leave();
      };

      out = () => {
        this.point = null;
        this.leave();
      };

      find(): Tooltip | null {
        const { view, point } = this;
        if (!point) return null;
        const el = point.target?.isConnected ? point.target.closest<HTMLElement>("[data-citation], [data-cross-reference], [data-footnote]") : null;
        if (el?.dataset.citation) return citationCard(view, el);
        // A footnote on the line being edited is plain text, `[^1]`.
        const pos = el ? view.posAtDOM(el) : view.posAtCoords(point);
        return pos === null ? null : previewAt(view.state, pos, hooks);
      }

      look() {
        const next = this.find();
        if (!next) return this.leave();
        this.stay();
        if (this.card?.pos !== next.pos) this.view.dispatch({ effects: show.of(next) });
        const dom = this.cardDom;
        if (dom) {
          dom.onmouseenter = () => this.stay();
          dom.onmouseleave = () => this.leave();
        }
      }

      /** Off the reference: its card goes, unless the pointer gets to it first. */
      leave() {
        if (this.card) this.leaving ??= setTimeout(this.hide, LEAVE_MS);
      }

      stay() {
        clearTimeout(this.leaving);
        this.leaving = undefined;
      }

      hide = () => {
        this.stay();
        if (this.card) this.view.dispatch({ effects: show.of(null) });
      };
    },
  );
  return [shown, pointing];
}
