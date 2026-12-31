// Widgets live preview puts in place of syntax.
import { StateEffect } from "@codemirror/state";
import { type EditorView, WidgetType } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { highlightTree } from "@lezer/highlight";
import { hrefLink, isPdf, isUrl } from "../paths";
import { watchInk } from "../imageInk";
import { splitLink } from "../state/resolver";
import { equationReturn, followsReference } from "./crossReferences";
import { embedAt } from "./embeds";
import { formulaOf } from "./equations";
import { lineIcon } from "../icons/lineIcon";
import { hrefOf, type LinkTarget } from "./linkTarget";
import { orchidMarkdownParser as inlineParser } from "./syntax";
import { orchidHighlight } from "./theme";
import { ariaChecked, TASK_DASH, TASK_TICK, type TaskState } from "../taskBox";
import { renderMath } from "../math/render";
import { errorLabel } from "../renderError";
import { diagramLink, diagramSize, renderDiagram } from "../diagram/render";
import { fontPx, heightOf, measure, metrics, unmeasure } from "./heights";
import type { Shown } from "../manim/types";
import { isFollowClick } from "../platform";

export interface PreviewHooks {
  /** URL to show for an embedded attachment, or null if it doesn't resolve. */
  embedUrl(target: string, kind: "wiki" | "markdown"): Promise<string | null>;
  /** The URL `embedUrl` gave for this embed before, if still current, so a
   *  redrawn image shows at once instead of empty until resolved again. */
  knownEmbedUrl?(target: string, kind: "wiki" | "markdown"): string | undefined;
  /** Whether a link's target (as written, subpath included) names an
   *  existing file; links that don't are styled as unresolved. */
  resolves?(target: string, kind: "wiki" | "markdown"): boolean;
  /** Open a link clicked inside a rendered table, or a note embed. */
  follow?(link: LinkTarget, newTab: boolean): void;
  /** The note's path, which a ```manim block's render is cached by. */
  notePath?(): string;
  /** The videos a ```manim block renders; rejects if it fails. */
  renderScene?(code: string): Promise<Shown[]>;
}

const IMAGE = /\.(png|jpe?g|gif|svg|webp|avif|bmp)$/i;
/** A picture on the web: a Markdown image's URL to load as it is. */
const WEB = /^https?:\/\//i;

/** What lets an embedded PDF's document go, by its box. */
const pdfStops = new WeakMap<HTMLElement, () => void>();

/** Let go of the documents of the PDFs embedded in `dom` (it's leaving the page). */
export function releaseEmbeds(dom: HTMLElement) {
  for (const box of dom.querySelectorAll<HTMLElement>(".cm-embed-pdf")) pdfStops.get(box)?.();
}

/** Whether a link to `target` (as written, subpath included) names a file
 *  that doesn't exist, so it shows faded. A URL or an `#anchor` never does. */
export function linkMissing(hooks: PreviewHooks | null, target: string, kind: "wiki" | "markdown"): boolean {
  if (kind === "markdown" && (target === "" || target.startsWith("#") || isUrl(target))) return false;
  return hooks?.resolves?.(target, kind) === false;
}

/** An app icon button for the corner of an embed or diagram (`.cm-embed-actions`):
 *  pressing it leaves the editor its focus. */
function embedButton(label: string, onClick: () => void, ...icon: string[]): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "icon-button";
  button.setAttribute("aria-label", label);
  button.addEventListener("mousedown", (e) => e.preventDefault());
  button.addEventListener("click", onClick);
  button.append(lineIcon(...icon));
  return button;
}

export const actions = (...buttons: HTMLButtonElement[]) => {
  const group = document.createElement("span");
  group.className = "cm-embed-actions";
  group.append(...buttons);
  return group;
};

const CODE_ICON = ["m16 18 6-6-6-6", "m8 6-6 6 6 6"];

/** Sent with the selection a block's <> button puts in its source: the block
 *  (a diagram, maths, HTML) shows its source until the selection leaves it.
 *  Nothing else opens one (livePreview.ts). */
export const openSource = StateEffect.define<null>();

/** Show the source of the block drawn as `dom`, the cursor at its start, or in
 *  a fenced block on its first line of code. */
export function openBlockSource(view: EditorView, dom: HTMLElement, fenced = false) {
  const from = view.posAtDOM(dom);
  const anchor = fenced ? Math.min(view.state.doc.lineAt(from).to + 1, view.state.doc.length) : from;
  view.dispatch({ selection: { anchor }, effects: openSource.of(null) });
  view.focus();
}

/** Send `effect` for the widget drawn as `el`, but not inside the update drawing it. */
export const tellLater = (view: EditorView, el: HTMLElement, effect: StateEffect<null>) =>
  queueMicrotask(() => el.isConnected && view.dispatch({ effects: effect }));

const embedActionBoxes = new WeakMap<Element, { box: HTMLElement; img: HTMLImageElement }>();
let embedActionObserver: ResizeObserver | null = null;

function readEmbedActionInsets(box: HTMLElement, img: HTMLImageElement): [number, number] | null {
  if (!img.naturalWidth || !img.naturalHeight) return null;
  const boxRect = box.getBoundingClientRect();
  const imgRect = img.getBoundingClientRect();
  if (!boxRect.width || !imgRect.width || !imgRect.height) return null;
  let drawW = imgRect.width;
  let drawH = imgRect.height;
  if (getComputedStyle(img).objectFit === "contain") {
    const frameRatio = imgRect.width / imgRect.height;
    const imageRatio = img.naturalWidth / img.naturalHeight;
    if (imageRatio < frameRatio) drawW = imgRect.height * imageRatio;
    else if (imageRatio > frameRatio) drawH = imgRect.width / imageRatio;
  }
  const padX = (imgRect.width - drawW) / 2;
  const padY = (imgRect.height - drawH) / 2;
  const insetRight = Math.round(Math.max(0, boxRect.right - (imgRect.right - padX)));
  const insetTop = Math.round(Math.max(0, imgRect.top + padY - boxRect.top));
  return [insetRight, insetTop];
}

function writeEmbedActionInsets(box: HTMLElement, insetRight: number, insetTop: number) {
  const x = `${insetRight}px`;
  const y = `${insetTop}px`;
  if (box.style.getPropertyValue("--embed-inset-x") !== x) box.style.setProperty("--embed-inset-x", x);
  if (box.style.getPropertyValue("--embed-inset-y") !== y) box.style.setProperty("--embed-inset-y", y);
}

/** Keep an image block's buttons beside the painted picture's top right corner
 *  rather than at the edge of its `object-fit: contain` frame (or a wider wrapper). */
function placeEmbedActions(box: HTMLElement, img: HTMLImageElement) {
  const insets = readEmbedActionInsets(box, img);
  if (insets) writeEmbedActionInsets(box, insets[0], insets[1]);
}

/** Track `img` inside `box` so `box`'s `.cm-embed-actions` stay beside the painted
 *  image's corner as it loads or resizes. */
export function watchEmbedActions(box: HTMLElement, img: HTMLImageElement) {
  const update = () => {
    if (box.isConnected && img.isConnected) placeEmbedActions(box, img);
  };
  img.addEventListener("load", update);
  if (img.complete) update();
  if (typeof ResizeObserver === "undefined") return;
  const entry = { box, img };
  embedActionBoxes.set(img, entry);
  embedActionObserver ??= new ResizeObserver((entries) => {
    const seen = new Set<{ box: HTMLElement; img: HTMLImageElement }>();
    for (const e of entries) {
      const target = embedActionBoxes.get(e.target);
      if (target && target.box.isConnected && target.img.isConnected) seen.add(target);
    }
    if (!seen.size) return;
    const writes: [HTMLElement, number, number][] = [];
    for (const target of seen) {
      const insets = readEmbedActionInsets(target.box, target.img);
      if (insets) writes.push([target.box, insets[0], insets[1]]);
    }
    for (const [el, x, y] of writes) writeEmbedActionInsets(el, x, y);
  });
  embedActionObserver.observe(img);
  if (box !== img.parentElement) {
    embedActionBoxes.set(box, entry);
    embedActionObserver.observe(box);
  }
}

export function unwatchEmbedActions(box: HTMLElement) {
  if (embedActionBoxes.has(box)) {
    embedActionBoxes.delete(box);
    embedActionObserver?.unobserve(box);
  }
  for (const img of box.querySelectorAll("img")) {
    if (embedActionBoxes.has(img)) {
      embedActionBoxes.delete(img);
      embedActionObserver?.unobserve(img);
    }
  }
}

/** The `<>` button at a rendered block's top right (on hover, in `actions`):
 *  the only way into its Markdown with the mouse, so a click on what it draws
 *  (a diagram, an SVG, maths) never turns it back into text. */
export function editSourceButton(label: string, onClick: () => void): HTMLButtonElement {
  const edit = embedButton(label, onClick, ...CODE_ICON);
  edit.classList.add("cm-embed-source");
  return edit;
}

/** An image embed's size in px, from Obsidian's `|300` or `|300x200`. */
export type EmbedSize = { width: number; height?: number };

/** The size an embed's alias asks for, or null if it isn't a size. */
function embedSize(alias: string): EmbedSize | null {
  const m = /^\s*(\d+)(?:\s*x\s*(\d+))?\s*$/.exec(alias);
  if (!m) return null;
  return m[2] ? { width: Number(m[1]), height: Number(m[2]) } : { width: Number(m[1]) };
}

/** An Embed node's file (as written) and the size its alias asks for. */
export function embedOf(node: SyntaxNode, slice: (from: number, to: number) => string): { target: string; size: EmbedSize | null } | null {
  const target = node.getChild("WikiLinkTarget");
  if (!target) return null;
  const alias = node.getChild("WikiLinkAlias");
  return { target: slice(target.from, target.to), size: alias ? embedSize(slice(alias.from, alias.to)) : null };
}

/** A Markdown Image node's (`![alt](target)`) alt text and target, when it
 *  should render as a picture: a web URL, or a vault path with an image
 *  extension. Null for one that stays as written (a reference-style image
 *  `![alt][ref]`, or a target that isn't a picture). */
export function imageOf(node: SyntaxNode, slice: (from: number, to: number) => string): { alt: string; target: string; size: EmbedSize | null } | null {
  const url = node.getChild("URL");
  const marks = node.getChildren("LinkMark");
  if (!url || marks.length < 2) return null;
  // `![](<a b.png>)`: the brackets only allow spaces; they aren't part of it.
  const target = slice(url.from, url.to).replace(/^<(.*)>$/, "$1");
  const rawAlt = slice(marks[0].to, marks[1].from);
  const pipe = rawAlt.lastIndexOf("|");
  const parsed = pipe >= 0 ? embedSize(rawAlt.slice(pipe + 1)) : embedSize(rawAlt);
  const alt = parsed ? (pipe >= 0 ? rawAlt.slice(0, pipe).trimEnd() : "") : rawAlt;
  const { file } = splitLink(target, true);
  // A web URL is its own picture; a vault path has to end in an image type.
  // Other schemes (`file:`, `data:`) aren't pictures the vault can find.
  return WEB.test(target) || (!isUrl(target) && IMAGE.test(file)) ? { alt, target, size: parsed } : null;
}

/** `300` or `300x200`; "" for no size. */
const sizeText = (size: EmbedSize | null) => (size ? `${size.width}${size.height ? `x${size.height}` : ""}` : "");

const missingLabel = (target: string) =>
  Object.assign(document.createElement("span"), { className: "cm-embed-missing", textContent: `Missing: ${target}` });

/** Put the cursor at the end of the embed shown by `dom`, so its line shows
 *  the Markdown (signalling `openSource` so image/PDF embeds open). */
function showSource(view: EditorView, dom: HTMLElement) {
  const from = view.posAtDOM(dom);
  const line = view.state.doc.lineAt(from);
  const embed = embedAt(line.text, from - line.from);
  view.dispatch({ selection: { anchor: embed ? line.from + embed.to : from }, effects: openSource.of(null) });
  view.focus();
}

export class EmbedWidget extends WidgetType {
  readonly kind: "pdf" | "image" | "note";
  /** A note embed whose note doesn't exist. */
  readonly missing: boolean;
  /** A Markdown image's target is on the web: load it as it is. */
  readonly web: boolean;
  readonly size: EmbedSize | null;
  readonly markdown: boolean;
  readonly alt: string;
  readonly solo: boolean;
  constructor(
    readonly target: string,
    readonly hooks: PreviewHooks | null,
    { size = null, markdown = false, alt = "", solo = false }: {
      size?: EmbedSize | null;
      /** A Markdown `![alt](target)` rather than an Obsidian `![[target]]`. */
      markdown?: boolean;
      /** A Markdown image's alt text: kept on the `<img>`, shown if it can't load. */
      alt?: string;
      /** The only content on its line (so images centre). */
      solo?: boolean;
    } = {},
  ) {
    super();
    this.size = size;
    this.markdown = markdown;
    this.alt = alt;
    this.solo = solo;
    const { file } = splitLink(target, markdown);
    this.web = markdown && WEB.test(target);
    this.kind = this.web || IMAGE.test(file) ? "image" : isPdf(file) ? "pdf" : "note";
    this.missing = this.kind === "note" && linkMissing(hooks, target, markdown ? "markdown" : "wiki");
  }
  eq(other: EmbedWidget) {
    return other.target === this.target && sizeText(other.size) === sizeText(this.size) && other.missing === this.missing
      && other.markdown === this.markdown && other.alt === this.alt && other.solo === this.solo;
  }
  describe() {
    if (this.markdown) return `image ${this.target} ${sizeText(this.size)}`.trimEnd();
    return `embed ${this.target} ${sizeText(this.size)}`.trimEnd();
  }
  get #key() {
    return `embed\n${this.target}\n${sizeText(this.size)}`;
  }
  /** An image's or PDF's height before it's drawn (heights.ts). */
  get estimatedHeight() {
    return this.kind === "note" ? -1 : heightOf(this.#key, () => this.size?.height ?? -1);
  }
  /** In a note, an image or PDF carries a button at its top right that shows
   *  its Markdown for editing; a PDF also one that opens it in a tab. */
  toDOM(view: EditorView) {
    const shown = this.render();
    if (this.kind === "note") {
      shown.addEventListener("mousedown", (e) => {
        if (!isFollowClick(e) || !this.hooks?.follow) return;
        e.preventDefault();
        this.hooks.follow({ kind: "embed", target: this.target }, true);
      });
      return shown;
    }
    const wrap = document.createElement("span");
    wrap.className = this.solo ? "cm-embed cm-embed-solo" : "cm-embed";
    const edit = editSourceButton(`Edit the Markdown of ${this.target}`, () => showSource(view, wrap));
    const open =
      this.kind === "pdf"
        ? [embedButton(`Open ${this.target}`, () => this.hooks?.follow?.({ kind: "embed", target: this.target }, true), "M15 3h6v6", "M10 14 21 3", "M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6")]
        : [];
    wrap.append(shown, actions(...open, edit));
    if (this.kind === "image" && shown instanceof HTMLImageElement) watchEmbedActions(wrap, shown);
    measure(wrap, this.#key);
    return wrap;
  }
  /** The pointer moving over a picture reaches the editor, for its preview. */
  ignoreEvent(e: Event) {
    return this.kind !== "image" || e.type !== "mousemove";
  }
  destroy(dom: HTMLElement) {
    releaseEmbeds(dom);
    unwatchEmbedActions(dom);
    unmeasure(dom);
  }
  /** The embed itself: an image, a PDF or a link to a note (as tables show it). */
  render(): HTMLElement {
    const { file, subpath } = splitLink(this.target, this.markdown);
    if (this.kind === "note") {
      const note = document.createElement("span");
      note.className = this.missing ? "cm-embed-note cm-unresolved" : "cm-embed-note";
      note.dataset.embed = this.target;
      note.textContent = `↪ ${this.target}`;
      return note;
    }
    if (this.kind === "pdf") {
      // Its pages, drawn by pdf.js (WebKit's own viewer has a toolbar).
      const box = document.createElement("div");
      box.className = "cm-embed-pdf";
      box.setAttribute("role", "document");
      box.setAttribute("aria-label", this.target);
      const page = Number(/^page=(\d+)$/i.exec(subpath)?.[1]) || undefined;
      this.#withUrl(file, box, (url) => {
        let stopped = false;
        let stop: (() => void) | null = null;
        pdfStops.set(box, () => {
          stopped = true;
          stop?.();
        });
        void import("../pdf/embed").then(({ embedPdf }) => {
          if (!stopped) stop = embedPdf(box, url, page);
        });
      });
      return box;
    }
    const img = document.createElement("img");
    img.className = "cm-embed-img";
    // What an Option-hover previews (links.ts).
    img.dataset.target = this.target;
    if (this.markdown) img.dataset.markdown = "";
    img.alt = this.markdown && this.alt ? this.alt : this.target;
    // On the web: the note shows the picture, not where the reader was.
    if (this.web) img.setAttribute("referrerpolicy", "no-referrer");
    if (this.size && !this.solo) {
      // The size asked for, not the default height cap; with a height too, the
      // picture fits inside without stretching.
      const { width, height } = this.size;
      Object.assign(img.style, { width: `${width}px`, maxHeight: "none" });
      if (height) Object.assign(img.style, { height: `${height}px`, objectFit: "contain" });
    }
    watchInk(img);
    this.#withUrl(file, img, (url) => (img.src = url));
    return img;
  }
  /** Show `file` in `el` by its URL: at once if known, else once resolved
   *  (or a missing label in its place if it doesn't resolve). A web image is
   *  its own URL. */
  #withUrl(file: string, el: HTMLElement, show: (url: string) => void) {
    if (this.web) {
      show(this.target);
      return;
    }
    const kind = this.markdown ? "markdown" : "wiki";
    const known = this.hooks?.knownEmbedUrl?.(file, kind);
    if (known) {
      show(known);
      return;
    }
    void this.hooks?.embedUrl(file, kind).then((url) => {
      if (url) show(url);
      else el.replaceWith(missingLabel(this.target));
    });
  }
}

export class MathWidget extends WidgetType {
  constructor(
    readonly tex: string,
    readonly display: boolean,
    /** A `$$` block of its own, rather than maths in a line of text. */
    readonly block = false,
    /** Callout classes when this block sits inside a callout (e.g. `cm-callout cm-callout-teal`). */
    readonly callout: string | null = null,
  ) {
    super();
  }
  eq(other: MathWidget) {
    return (
      other.tex === this.tex &&
      other.display === this.display &&
      other.block === this.block &&
      other.callout === this.callout
    );
  }
  describe() {
    return `${this.display ? "math-block" : "math"} ${this.tex}`;
  }
  get #key() {
    return `math\n${this.tex}`;
  }
  /** A `$$` block's height before it's drawn (heights.ts): about 2.2em a
   *  row of maths, and its padding. Maths in a line is the line's. */
  get estimatedHeight() {
    if (!this.block) return -1;
    return heightOf(this.#key, () => ((this.tex.match(/\\\\/g)?.length ?? 0) + 1) * 2.2 * fontPx() + fontPx());
  }
  /** In an editor's editing view, the cursor goes to the start of its TeX,
   *  past the opening `$` or `$$` (and its line), which shows its source to
   *  edit: on a click for maths in a line, from its <> button for a block.
   *  Drawn without one (in rendered HTML), it's just drawn. */
  toDOM(view?: EditorView) {
    const el: HTMLElement = document.createElement(this.display ? "div" : "span");
    el.className = "cm-math";
    renderMath(this.tex, el, this.display);
    if (!view) {
      if (this.display) el.classList.add("cm-math-block");
      return el;
    }
    const showTex = (dom: HTMLElement) => {
      const from = view.posAtDOM(dom);
      const opening = view.state.sliceDoc(from, Math.min(view.state.doc.length, view.state.doc.lineAt(from).to + 1));
      // In a callout the block starts at its line's `>`.
      const open = /^(?:[ \t]*>)*[ \t]*(?:\$\$?|\\[[(])[ \t]*\n?/.exec(opening)?.[0].length ?? 0;
      const effects = this.block ? openSource.of(null) : [];
      view.dispatch({ selection: { anchor: from + open }, effects, userEvent: "select", scrollIntoView: true });
      view.focus();
    };
    if (this.block) {
      // Rendering replaces what's in `el`, so the button sits beside it.
      const box = document.createElement("div");
      box.className = this.callout ? `cm-math-block ${this.callout}` : "cm-math-block";
      equationReturn(view, box, el, this.tex);
      box.append(el, actions(editSourceButton("Edit the TeX", () => showTex(box))));
      measure(box, this.#key);
      return box;
    }
    if (this.display) el.classList.add("cm-math-block");
    el.addEventListener("mousedown", (e: MouseEvent) => {
      if (e.button !== 0 || view.state.readOnly || followsReference(e)) return;
      e.preventDefault();
      showTex(el);
    });
    return el;
  }
  /** A click that follows an `\eqref` reaches the editor. */
  ignoreEvent(e: Event) {
    return !followsReference(e);
  }
  destroy(dom: HTMLElement) {
    unmeasure(dom);
  }
}

/** The formula an `InlineMath` node shows: `$x$` inline, `$$x$$` (inside a
 *  line of text) as display math. */
function inlineMath(node: SyntaxNode, src: (from: number, to: number) => string): MathWidget {
  const formula = formulaOf(node, src);
  return new MathWidget(formula.tex, formula.display);
}

/** The red label, saying why, on the first line of a block that can't render (a
 *  Mermaid diagram, an SVG), which shows as its source. */
export class RenderErrorWidget extends WidgetType {
  constructor(readonly reason: string) {
    super();
  }
  eq(other: RenderErrorWidget) {
    return other.reason === this.reason;
  }
  describe() {
    return `error ${this.reason}`;
  }
  toDOM() {
    return errorLabel(this.reason);
  }
}

/** A diagram Pele couldn't draw once it had loaded: the preview is rebuilt,
 *  showing its block as code, marked Error (see `diagramFails`). */
export const diagramFailed = StateEffect.define<null>();

/** Pele loaded the code for a diagram's type: the note's diagrams of it can
 *  now be sized before they're drawn (their estimatedHeight), so the blocks
 *  are made again. */
export const diagramSized = StateEffect.define<null>();

/** A Mermaid diagram, drawn with Pele. Its links open as a note's do, and
 *  it carries an embed's Edit Markdown button, which puts the cursor in its
 *  code. */
export class DiagramWidget extends WidgetType {
  /** Whether Pele can size it yet (else its height is a guess). */
  readonly sized: boolean;
  constructor(
    readonly source: string,
    readonly hooks: PreviewHooks | null,
  ) {
    super();
    this.sized = diagramSize(source) !== null;
  }
  eq(other: DiagramWidget) {
    return other.source === this.source && other.sized === this.sized;
  }
  describe() {
    return `diagram ${this.source}`;
  }
  get #key() {
    return `diagram\n${this.source}`;
  }
  /** Its height before it's drawn (heights.ts): Pele's size, scaled down to
   *  the text's width if wider, and its padding; before Pele has loaded, a
   *  middling diagram's. */
  get estimatedHeight() {
    return heightOf(this.#key, () => {
      const size = diagramSize(this.source);
      if (!size) return 240;
      const width = Math.min(size.width * fontPx(), metrics.text);
      return (width * size.height) / size.width + fontPx();
    });
  }
  toDOM(view: EditorView) {
    const el = document.createElement("div");
    el.className = "cm-diagram";
    const drawn = document.createElement("div");
    renderDiagram(this.source, drawn, () => tellLater(view, el, diagramFailed.of(null)), () => tellLater(view, el, diagramSized.of(null)));
    drawn.addEventListener("click", (e) =>
      diagramLink(e, (href) => isFollowClick(e) && this.hooks?.follow?.(hrefLink(href), true)),
    );
    const follow = (href: string, newTab: boolean) => this.hooks?.follow?.(hrefLink(href), newTab);
    const expand = embedButton("Show the diagram over the window", () => void showDiagram(this.source, follow, () => view.focus()), ...EXPAND_ICON);
    expand.classList.add("cm-embed-bare");
    el.append(
      drawn,
      actions(
        expand,
        editSourceButton("Edit the diagram's Markdown", () => openBlockSource(view, el, true)),
      ),
    );
    measure(el, this.#key);
    return el;
  }
  destroy(dom: HTMLElement) {
    unmeasure(dom);
  }
}

/** Lucide's maximize-2. */
const EXPAND_ICON = ["M15 3h6v6", "m21 3-7 7", "m3 21 7-7", "M9 21H3v-6"];

/** The window-sized view of a diagram, loaded with the first one opened. */
const showDiagram = async (...args: Parameters<typeof import("../diagram/viewer").openDiagram>) =>
  (await import("../diagram/viewer")).openDiagram(...args);

function editPrefix(el: HTMLElement, view: EditorView, offset: number) {
  el.addEventListener("mousedown", (event) => {
    if (event.button !== 0 || event.shiftKey || view.state.readOnly) return;
    event.preventDefault();
    const start = view.posAtDOM(el);
    view.dispatch({ selection: { anchor: start + offset }, userEvent: "select" });
    view.focus();
    // Dragged on, it selects from the marker, as a drag from any text does.
    const { clientX, clientY } = event;
    let dragging = false;
    const move = (e: MouseEvent) => {
      if (!(e.buttons & 1)) return stop();
      dragging ||= Math.hypot(e.clientX - clientX, e.clientY - clientY) > 3;
      if (!dragging) return;
      const head = view.posAtCoords({ x: e.clientX, y: e.clientY }, false);
      view.dispatch({ selection: { anchor: head < start ? start + offset : start, head }, userEvent: "select.pointer" });
    };
    const stop = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", stop);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", stop);
  });
}

const BULLETS = ["•", "◦", "▪"];

/** A list marker with its indentation: a bullet that changes with depth, the
 *  number of an ordered item, or nothing before a task's checkbox. */
export class ListMarkWidget extends WidgetType {
  constructor(
    readonly kind: "bullet" | "ordered" | "task",
    readonly depth: number,
    readonly text: string,
    /** Width in em, indentation included. */
    readonly width: number,
  ) {
    super();
  }
  eq(other: ListMarkWidget) {
    return other.kind === this.kind && other.depth === this.depth && other.text === this.text && other.width === this.width;
  }
  describe() {
    return this.kind === "bullet" ? `list bullet ${this.depth}` : this.kind === "ordered" ? `list ordered ${this.text}` : "list task";
  }
  toDOM() {
    const el = document.createElement("span");
    el.className = `cm-list-mark cm-list-${this.kind}`;
    el.style.width = `${this.width}em`;
    el.textContent = this.kind === "bullet" ? BULLETS[this.depth % BULLETS.length] : this.kind === "ordered" ? this.text : "";
    return el;
  }
}

/** A callout's `[!type]`, drawn as its type's icon, with the type's name
 *  after it where the callout has no title of its own. */
export class CalloutTitleWidget extends WidgetType {
  constructor(readonly icon: string[], readonly title: string | null) {
    super();
  }
  eq(other: CalloutTitleWidget) {
    return other.icon === this.icon && other.title === this.title;
  }
  describe() {
    return this.title === null ? "callout icon" : `callout ${this.title}`;
  }
  toDOM(view: EditorView) {
    const el = document.createElement("span");
    el.className = "cm-callout-mark";
    if (!view.state.readOnly) {
      editPrefix(el, view, 2);
    }
    const icon = lineIcon(...this.icon);
    icon.classList.add("cm-callout-icon");
    el.append(icon);
    if (this.title !== null) el.append(this.title);
    return el;
  }
}

export class CheckboxWidget extends WidgetType {
  // Where it is isn't part of it, so typing above a list doesn't redraw
  // every box below: a click finds its `[ ]` from the DOM.
  constructor(readonly state: TaskState) {
    super();
  }
  eq(other: CheckboxWidget) {
    return other.state === this.state;
  }
  describe() {
    return `checkbox ${this.state === "done" ? "on" : this.state === "open" ? "off" : this.state}`;
  }
  toDOM(view: EditorView) {
    const box = document.createElement("span");
    box.className = "task-box cm-task";
    box.setAttribute("role", "checkbox");
    box.dataset.state = this.state;
    box.setAttribute("aria-checked", ariaChecked(this.state));
    box.append(lineIcon(TASK_TICK, TASK_DASH));
    box.addEventListener("mousedown", (e) => {
      e.preventDefault();
      const pos = view.posAtDOM(box); // the `[`
      // Ticked unticks; anything else (in progress, cancelled) ticks.
      view.dispatch({ changes: { from: pos + 1, to: pos + 2, insert: box.dataset.state === "done" ? " " : "x" } });
    });
    return box;
  }
  // The gap after the box is its margin (app.css `.task-box`), which
  // CodeMirror's own measure leaves out: past the box is past the gap too,
  // so the caret on an empty task sits where its first letter will.
  coordsAt(dom: HTMLElement, pos: number) {
    if (pos === 0) return null;
    const box = dom.getBoundingClientRect();
    const x = box.right + parseFloat(getComputedStyle(dom).marginRight);
    return { left: x, right: x, top: box.top, bottom: box.bottom };
  }
  // The same box takes the new state, so a tick draws itself in only when
  // ticked (app.css `.ticked`), not whenever a ticked box is shown.
  updateDOM(dom: HTMLElement) {
    dom.classList.toggle("ticked", this.state === "done" && dom.dataset.state !== "done");
    dom.dataset.state = this.state;
    dom.setAttribute("aria-checked", ariaChecked(this.state));
    return true;
  }
  ignoreEvent() {
    return false;
  }
}

/** Parsed in front of cell text so it reads as a paragraph, never a list or heading. */
const LEAD = "x ";

/** Inline HTML formatting tags rendered in live preview when paired on a line. */
const INLINE_HTML_CLASS: Record<string, string> = {
  sub: "cm-sub",
  sup: "cm-sup",
  u: "cm-underline",
  mark: "cm-highlight",
  kbd: "cm-kbd",
  s: "cm-strike",
  del: "cm-strike",
  b: "cm-strong",
  strong: "cm-strong",
  i: "cm-em",
  em: "cm-em",
};

const INLINE_HTML_TAG_RE = /^<(\/?)([a-zA-Z]+)(?:\s[^>]*)?>$/;

/** Parse a supported inline HTML tag (`<sup>`, `</sub>`, ...), or null. */
export function parseInlineHtmlTag(raw: string): { close: boolean; tag: string; cls: string } | null {
  const match = INLINE_HTML_TAG_RE.exec(raw);
  if (!match) return null;
  const tag = match[2].toLowerCase();
  const cls = INLINE_HTML_CLASS[tag];
  return cls ? { close: match[1] === "/", tag, cls } : null;
}

const SOURCE_SYNTAX = /[*_`[\]~=$\\<&#!]|https?:/i;

/** Keep the complete Markdown in textContent for input and caret offsets. */
export function revealCellSource(cell: HTMLElement, from: number, to: number) {
  for (const el of cell.querySelectorAll<HTMLElement>("[data-source-from]")) {
    const start = Number(el.dataset.sourceFrom);
    const end = Number(el.dataset.sourceTo);
    // WebKit moves a caret out of a hidden delimiter before beforeinput fires.
    const active = from === to ? start <= from && from <= end : from < end && to > start;
    if (el.shadowRoot) {
      el.shadowRoot.firstElementChild!.toggleAttribute("hidden", active);
      el.shadowRoot.lastElementChild!.toggleAttribute("hidden", !active);
    } else el.hidden = !active;
  }
}

export function highlightSource(text: string): DocumentFragment {
  const out = document.createDocumentFragment();
  if (!text) return out;
  if (!SOURCE_SYNTAX.test(text)) {
    out.appendChild(document.createTextNode(text));
    return out;
  }
  const src = LEAD + text;
  const tree = inlineParser.parse(src);
  type Span = { from: number; to: number };
  const wraps: (Span & { cls: string; source?: Span; math?: MathWidget })[] = [];
  const hide = (span: Span, source: Span) => {
    if (span.to > span.from) wraps.push({ from: span.from, to: span.to, cls: "cm-cell-marker", source });
  };
  const tags: { tag: string; node: SyntaxNode }[] = [];
  tree.iterate({
    enter: (ref) => {
      const node = ref.node;
      const marks = (name: string) => node.getChildren(name);
      switch (ref.name) {
        case "InlineCode":
          if (marks("CodeMark").length >= 2) {
            wraps.push({ from: node.from, to: node.to, cls: "cm-inline-code" });
            for (const mark of marks("CodeMark")) hide(mark, node);
          }
          return false;
        case "InlineMath":
          wraps.push({ from: node.from, to: node.to, cls: "cm-cell-formula", source: node, math: inlineMath(node, (a, b) => src.slice(a, b)) });
          return false;
        case "HTMLTag": {
          const info = parseInlineHtmlTag(src.slice(node.from, node.to));
          if (!info) return;
          if (!info.close) tags.push({ tag: info.tag, node });
          else {
            let index = tags.length - 1;
            while (index >= 0 && tags[index].tag !== info.tag) index--;
            if (index < 0) return;
            const open = tags.splice(index, 1)[0].node;
            const source = { from: open.from, to: node.to };
            hide(open, source);
            wraps.push({ from: open.to, to: node.from, cls: info.cls });
            hide(node, source);
          }
          return;
        }
        case "StrongEmphasis":
        case "Emphasis":
        case "Strikethrough":
          for (const mark of marks(ref.name === "Strikethrough" ? "StrikethroughMark" : "EmphasisMark")) hide(mark, node);
          return;
        case "Highlight": {
          for (const mark of marks("HighlightMark")) hide(mark, node);
          const [open, close] = marks("HighlightMark");
          if (open && close) wraps.push({ from: open.to, to: close.from, cls: "cm-highlight" });
          return;
        }
        case "Link": {
          const [open, close] = marks("LinkMark");
          if (open && close && close.from > open.to && node.getChild("URL")) {
            hide(open, node);
            hide({ from: close.from, to: node.to }, node);
            wraps.push({ from: open.to, to: close.from, cls: "cm-link" });
          }
          return;
        }
        case "WikiLink": {
          const shown = node.getChild("WikiLinkAlias") ?? node.getChild("WikiLinkTarget");
          if (shown && shown.to > shown.from) {
            hide({ from: node.from, to: shown.from }, node);
            hide({ from: shown.to, to: node.to }, node);
            wraps.push({ from: shown.from, to: shown.to, cls: "cm-wikilink" });
          }
          return;
        }
      }
    },
  });
  const tokens: { from: number; to: number; cls: string }[] = [];
  highlightTree(tree, { style: (tags) => orchidHighlight.style(tags) }, (from, to, cls) => tokens.push({ from, to, cls }));
  // Cut the text where any of them starts or ends; each piece goes in the
  // wraps it's inside (which nest, as the tree does) as a span of its token.
  const cuts = new Set([LEAD.length, src.length]);
  for (const r of wraps) cuts.add(Math.max(r.from, LEAD.length)).add(Math.max(r.to, LEAD.length));
  for (const r of tokens) cuts.add(Math.max(r.from, LEAD.length)).add(Math.max(r.to, LEAD.length));
  const points = [...cuts].sort((a, b) => a - b);
  wraps.sort((a, b) => a.from - b.from || b.to - a.to);
  const open: { el: HTMLElement; to: number }[] = [];
  let tokIdx = 0;
  for (let i = 0; i < points.length - 1; i++) {
    const [from, to] = [points[i], points[i + 1]];
    while (open.length && open[open.length - 1].to <= from) open.pop();
    for (const w of wraps) {
      if (w.from === from && w.to > from) {
        const el = document.createElement("span");
        el.className = w.cls;
        if (w.source) {
          el.dataset.sourceFrom = String(w.source.from - LEAD.length);
          el.dataset.sourceTo = String(w.source.to - LEAD.length);
        }
        if (w.math) {
          // The rendered formula must never enter the Markdown saved from cell.textContent.
          const source = document.createElement("span");
          source.append(document.createElement("slot"));
          el.attachShadow({ mode: "open" }).append(w.math.toDOM(), source);
        }
        (open.length ? open[open.length - 1].el : out).appendChild(el);
        open.push({ el, to: w.to });
      }
    }
    const piece = src.slice(from, to);
    while (tokIdx < tokens.length && tokens[tokIdx].to <= from) tokIdx++;
    let token = "";
    for (let j = tokIdx; j < tokens.length && tokens[j].from <= from; j++) {
      if (tokens[j].to >= to) token = token ? `${token} ${tokens[j].cls}` : tokens[j].cls;
    }
    const parent = open.length ? open[open.length - 1].el : out;
    if (token) {
      const span = document.createElement("span");
      span.className = token;
      span.textContent = piece;
      parent.appendChild(span);
    } else parent.appendChild(document.createTextNode(piece));
  }
  return out;
}

/** Where in the text `renderInline` was given each node it drew comes from:
 *  text nodes are copied out of it, and math or an embed stands in for
 *  `from`–`to` of it. */
const drawnFrom = new WeakMap<Node, { from: number; to: number }>();

/** The first (or, with `end`, last) place in `node` that comes from the text. */
function edgeOf(node: Node, end: boolean): number | null {
  const own = drawnFrom.get(node);
  if (own) return end ? own.to : own.from;
  const children = [...node.childNodes];
  for (const child of end ? children.reverse() : children) {
    const at = edgeOf(child, end);
    if (at !== null) return at;
  }
  return null;
}

/** The place in the text `renderInline` was given that the DOM position
 *  `offset` into `node` (as from `caretRangeFromPoint`) shows, if it's in
 *  something it drew. Inside math or an embed, its start or end, whichever
 *  is nearer. */
export function inlineSourceAt(node: Node, offset: number): number | null {
  const own = drawnFrom.get(node);
  if (own && node.nodeType === Node.TEXT_NODE) return own.from + Math.min(offset, own.to - own.from);
  for (let n: Node | null = node; n; n = n.parentNode) {
    const drawn = drawnFrom.get(n);
    if (!drawn || n.nodeType !== Node.ELEMENT_NODE) continue;
    const before = document.createRange();
    before.setStart(n, 0);
    before.setEnd(node, offset);
    return before.toString().length * 2 < (n.textContent?.length ?? 0) ? drawn.from : drawn.to;
  }
  if (node.nodeType === Node.TEXT_NODE) return null;
  const next = node.childNodes[offset];
  if (next) return edgeOf(next, false);
  const last = node.childNodes[offset - 1];
  return last ? edgeOf(last, true) : null;
}

export const INLINE_SYNTAX = /[*_~`[\]$\\<&=%!@]|https?:\/\/|www\./i;

const COMMON_ENTITIES: Record<string, string> = {
  "&lt;": "<",
  "&gt;": ">",
  "&amp;": "&",
  "&quot;": "\"",
  "&apos;": "'",
  "&nbsp;": "\u00a0",
  "&ndash;": "–",
  "&mdash;": "—",
  "&times;": "×",
  "&minus;": "−",
  "&plusmn;": "±",
  "&le;": "≤",
  "&ge;": "≥",
  "&ne;": "≠",
  "&hellip;": "…",
};

let entityDecoder: HTMLTextAreaElement | null = null;

function decodeEntity(raw: string): string {
  const fast = COMMON_ENTITIES[raw];
  if (fast !== undefined) return fast;
  if (raw.startsWith("&#") && raw.endsWith(";")) {
    const body = raw.slice(2, -1);
    const cp = body.startsWith("x") || body.startsWith("X") ? parseInt(body.slice(1), 16) : parseInt(body, 10);
    if (Number.isInteger(cp) && cp > 0 && cp <= 0x10ffff) return String.fromCodePoint(cp);
    return raw;
  }
  if (!raw.startsWith("&") || !raw.endsWith(";")) return raw;
  entityDecoder ??= document.createElement("textarea");
  entityDecoder.innerHTML = raw;
  return entityDecoder.value;
}

/** Inline Markdown (a table cell) as DOM: emphasis, code,
 *  links, wikilinks, math, paired inline HTML tags, entities.
 *  Links carry `data-target` / `data-href`.
 *  `inlineSourceAt` finds where in `text` a place in it comes from. */
export function renderInline(text: string, hooks: PreviewHooks | null): DocumentFragment {
  const out = document.createDocumentFragment();
  if (!INLINE_SYNTAX.test(text)) {
    const node = document.createTextNode(text);
    drawnFrom.set(node, { from: 0, to: text.length });
    out.append(node);
    return out;
  }
  const src = LEAD + text;
  const tree = inlineParser.parse(src);
  const para = tree.topNode.firstChild;
  /** A text node of `src` from `from` to `to`. */
  const copy = (from: number, to: number) => {
    const node = document.createTextNode(src.slice(from, to));
    drawnFrom.set(node, { from: from - LEAD.length, to: to - LEAD.length });
    return node;
  };
  /** `el` stands for `node`'s text. */
  const standsFor = <T extends Node>(el: T, node: SyntaxNode) => {
    drawnFrom.set(el, { from: node.from - LEAD.length, to: node.to - LEAD.length });
    return el;
  };
  if (!para) {
    out.append(copy(LEAD.length, src.length));
    return out;
  }
  const el = (tag: string, cls?: string) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    return e;
  };
  const SKIP = new Set(["EmphasisMark", "CodeMark", "LinkMark", "HighlightMark", "StrikethroughMark", "WikiLinkMark", "MathMark", "LinkTitle", "LinkLabel"]);

  /** Children of `node` between `from` and `to` into `into`, with the gaps as text. */
  const fill = (node: SyntaxNode, into: Node, from: number, to: number) => {
    const lt = src.indexOf("<", from);
    if (lt < 0 || lt >= to) {
      let pos = from;
      for (let c = node.firstChild; c; c = c.nextSibling) {
        if (c.to <= from || c.from >= to) continue;
        if (c.from > pos) into.appendChild(copy(pos, c.from));
        render(c, into);
        pos = c.to;
      }
      if (pos < to) into.appendChild(copy(pos, to));
      return;
    }

    const kids: SyntaxNode[] = [];
    for (let c = node.firstChild; c; c = c.nextSibling) {
      if (c.to > from && c.from < to) kids.push(c);
    }

    const pairs = new Map<number, { close: number; cls: string }>();
    const stack: { tag: string; cls: string; index: number }[] = [];
    for (let i = 0; i < kids.length; i++) {
      const c = kids[i];
      if (c.name !== "HTMLTag") continue;
      const info = parseInlineHtmlTag(src.slice(c.from, c.to));
      if (!info) continue;
      if (!info.close) {
        stack.push({ tag: info.tag, cls: info.cls, index: i });
        continue;
      }
      for (let s = stack.length - 1; s >= 0; s--) {
        if (stack[s].tag === info.tag) {
          const open = stack.splice(s, 1)[0];
          pairs.set(open.index, { close: i, cls: open.cls });
          break;
        }
      }
    }

    let pos = from;
    for (let i = 0; i < kids.length; i++) {
      const c = kids[i];
      if (c.from > pos) into.appendChild(copy(pos, c.from));
      const paired = pairs.get(i);
      if (paired) {
        const end = kids[paired.close];
        const span = el("span", paired.cls);
        fill(node, span, c.to, end.from);
        into.appendChild(span);
        pos = end.to;
        i = paired.close;
        continue;
      }
      render(c, into);
      pos = c.to;
    }
    if (pos < to) into.appendChild(copy(pos, to));
  };

  const render = (node: SyntaxNode, into: Node) => {
    const name = node.name;
    if (SKIP.has(name)) return;
    const wrap = (tag: string, cls?: string) => {
      const e = el(tag, cls);
      fill(node, e, node.from, node.to);
      into.appendChild(e);
    };
    switch (name) {
      case "Emphasis": return wrap("em");
      case "StrongEmphasis": return wrap("strong");
      case "Strikethrough": return wrap("s");
      case "Highlight": return wrap("mark", "cm-highlight");
      case "InlineCode": {
        const marks = node.getChildren("CodeMark");
        const code = el("code", "cm-inline-code");
        code.appendChild(copy(marks[0]?.to ?? node.from, marks[1]?.from ?? node.to));
        into.appendChild(code);
        return;
      }
      case "Escape":
        into.appendChild(copy(node.from + 1, node.to));
        return;
      case "Entity": {
        const raw = src.slice(node.from, node.to);
        const decoded = decodeEntity(raw);
        if (decoded !== raw) {
          const span = el("span");
          span.textContent = decoded;
          into.appendChild(standsFor(span, node));
        } else {
          into.appendChild(copy(node.from, node.to));
        }
        return;
      }
      case "Comment":
        return;
      case "InlineMath":
        into.appendChild(standsFor(inlineMath(node, (from, to) => src.slice(from, to)).toDOM(), node));
        return;
      case "WikiLink": {
        const target = node.getChild("WikiLinkTarget");
        const alias = node.getChild("WikiLinkAlias");
        const to = target ? src.slice(target.from, target.to) : "";
        const link = el("span", linkMissing(hooks, to, "wiki") ? "cm-wikilink cm-unresolved" : "cm-wikilink");
        link.dataset.target = to;
        const shown = alias ?? target;
        if (shown) link.appendChild(copy(shown.from, shown.to));
        into.appendChild(link);
        return;
      }
      case "Embed": {
        const embed = embedOf(node, (from, to) => src.slice(from, to));
        if (embed) into.appendChild(standsFor(new EmbedWidget(embed.target, hooks, { size: embed.size }).render(), node));
        return;
      }
      case "Image": {
        const image = imageOf(node, (from, to) => src.slice(from, to));
        if (image) into.appendChild(standsFor(new EmbedWidget(image.target, hooks, { size: image.size, markdown: true, alt: image.alt }).render(), node));
        else fill(node, into, node.from, node.to);
        return;
      }
      case "Link": {
        const marks = node.getChildren("LinkMark");
        const href = hrefOf(node, (from, to) => src.slice(from, to));
        // `[text]` alone reads as the text it is.
        if (href === null && !node.getChild("LinkLabel") && marks.length >= 2) {
          into.appendChild(copy(marks[0].from, marks[0].to));
          fill(node, into, marks[0].to, marks[1].from);
          into.appendChild(copy(marks[1].from, node.to));
          return;
        }
        const link = el("span", href !== null && linkMissing(hooks, href, "markdown") ? "cm-link cm-unresolved" : "cm-link");
        if (href !== null) link.dataset.href = href;
        if (marks.length >= 2) fill(node, link, marks[0].to, marks[1].from);
        into.appendChild(link);
        return;
      }
      case "FootnoteRef": {
        // Its label (a cell doesn't know the note's numbering), raised.
        const label = node.getChild("FootnoteLabel");
        const sup = el("sup", "cm-footnote-ref");
        if (label) sup.appendChild(copy(label.from, label.to));
        into.appendChild(sup);
        return;
      }
      case "URL":
      case "Autolink": {
        const link = el("span", "cm-link");
        link.appendChild(copy(node.from + Number(src[node.from] === "<"), node.to - Number(src[node.to - 1] === ">")));
        link.dataset.href = link.textContent ?? "";
        into.appendChild(link);
        return;
      }
      default:
        fill(node, into, node.from, node.to);
    }
  };
  fill(para, out, Math.max(para.from, LEAD.length), para.to);
  return out;
}

/** ⌘-clicks on rendered links inside a block widget follow them. */
export function followClicks(root: HTMLElement, hooks: PreviewHooks | null, otherwise: (e: MouseEvent) => void) {
  root.addEventListener("mousedown", (e) => {
    const link = (e.target as HTMLElement).closest?.<HTMLElement>(".cm-wikilink, .cm-link, .cm-embed-note");
    if (isFollowClick(e) && link && hooks?.follow) {
      e.preventDefault();
      const href = link.dataset.href;
      const { embed, target } = link.dataset;
      if (embed !== undefined) hooks.follow({ kind: "embed", target: embed }, true);
      else if (href !== undefined) hooks.follow(hrefLink(href), true);
      else if (target !== undefined) hooks.follow({ kind: "wiki", target }, true);
      return;
    }
    otherwise(e);
  });
}
