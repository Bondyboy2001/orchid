// HTML written in a note, shown as the HTML it is (as Obsidian does) while
// the cursor is away from it. A block of HTML renders as itself; a
// `<details>` whose body is Markdown between blank lines (the usual way to
// write a collapsible answer) renders as one disclosure, its body as the note
// would show it. Its own `<style>` styles it and nothing else. `$x$`
// and `$$x$$` in its text typeset as the note's maths do, an SVG `<text>`
// label's too (as HTML in a `<foreignObject>`, the only way MathML goes into
// an SVG). Scripts, frames and event handlers are dropped.
import { type EditorView, WidgetType } from "@codemirror/view";
import { mount, unmount } from "svelte";
import { BoundedMap } from "../boundedMap";
import { lazy } from "../lazy";
import { isFollowClick } from "../platform";
import { hrefLink } from "../paths";
import { watchInk } from "../imageInk";
import { mathReady } from "../math/render";
import { heightOf, measure, metrics, unmeasure } from "./heights";
import { DISPLAY_TEX, INLINE_TEX } from "./syntax";
import { actions, editSourceButton, MathWidget, openBlockSource, unwatchEmbedActions, watchEmbedActions, type PreviewHooks } from "./widgets";
import widgetShell from "./widgetShell.html?raw";

/** Elements dropped with everything in them. */
const DROPPED = new Set(["SCRIPT", "STYLE", "IFRAME", "FRAME", "FRAMESET", "OBJECT", "EMBED", "LINK", "META", "BASE", "FORM", "TEMPLATE"]);

/** `html` made safe to show: no scripts, frames or forms, no event handlers,
 *  no `javascript:` links. `<style>` stays only when `styles` (it is shown
 *  where its rules reach nothing else). */
export function sanitize(html: string, styles = false): DocumentFragment {
  const template = document.createElement("template");
  template.innerHTML = html;
  const walk = (node: ParentNode) => {
    for (const el of [...node.children]) {
      if (DROPPED.has(el.tagName) && !(styles && el.tagName === "STYLE")) {
        el.remove();
        continue;
      }
      for (const attr of [...el.attributes]) {
        const name = attr.name.toLowerCase();
        const value = attr.value.replace(/[\s\u0000-\u001f]/g, "").toLowerCase();
        if (name.startsWith("on") || ((name === "href" || name === "src" || name === "xlink:href" || name === "action") && /^(javascript|vbscript|data:text\/html)/.test(value))) {
          el.removeAttribute(attr.name);
        }
      }
      walk(el);
    }
  };
  walk(template.content);
  return template.content;
}

/** An opening `<details>` block: what follows its summary, if anything. */
const DETAILS_OPEN = /^\s*<details(\s[^>]*)?>/i;
/** The `<details>` in `html` left open (less than 0: closed from before it). */
export const detailsDepth = (html: string) => (html.match(/<details[\s>]/gi)?.length ?? 0) - (html.match(/<\/details\s*>/gi)?.length ?? 0);
export const opensDetails = (html: string) => DETAILS_OPEN.test(html) && detailsDepth(html) > 0;
const DETAILS_END = /<\/details\s*>\s*$/i;
export const closesDetails = (html: string) => DETAILS_END.test(html);
/** What a block that closes a `<details>` has before it does. */
export const beforeDetailsClose = (html: string) => html.replace(DETAILS_END, "");

/** A block that is only a `<style>` or `<script>`: it belongs to the HTML
 *  above it. */
export const onlyStyleOrScript = (html: string) => /^\s*<(style|script)[\s>][\s\S]*<\/\1\s*>\s*$/i.test(html);

/** Whether how `html` is drawn hangs on the blocks around it. */
export const crossesBlocks = (html: string) => opensDetails(html) || closesDetails(html) || onlyStyleOrScript(html);

/** `\$`, or maths as the editor reads it in a line. */
const MATH = new RegExp(String.raw`\\\$|${DISPLAY_TEX}|${INLINE_TEX}`, "g");

type Piece = string | { tex: string; display: boolean };

/** `text` as plain text and TeX, or null if it holds no maths. */
export function mathPieces(text: string): Piece[] | null {
  const out: Piece[] = [];
  let plain = "";
  let last = 0;
  for (const m of text.matchAll(MATH)) {
    plain += text.slice(last, m.index);
    last = m.index + m[0].length;
    const tex = (m[1] ?? m[2])?.trim();
    if (!tex) {
      plain += m[0] === "\\$" ? "$" : m[0];
      continue;
    }
    if (plain) out.push(plain);
    plain = "";
    out.push({ tex, display: m[1] !== undefined });
  }
  plain += text.slice(last);
  if (plain) out.push(plain);
  return out.some((p) => typeof p !== "string") ? out : null;
}

const SVG = "http://www.w3.org/2000/svg";
const XHTML = "http://www.w3.org/1999/xhtml";

const typeset = (pieces: Piece[], inline = false) =>
  pieces.map((p) => (typeof p === "string" ? document.createTextNode(p) : new MathWidget(p.tex, p.display && !inline).toDOM()));

/** What `el`, or the nearest element around it, sets `attr` to. */
const inherited = (el: Element, attr: string) => el.closest(`[${attr}]`)?.getAttribute(attr) ?? null;

/** Each SVG label's placing, run whenever its size changes. */
const placements = new WeakMap<Element, () => void>();
const labels = typeof ResizeObserver === "undefined" ? null : new ResizeObserver((entries) => entries.forEach((e) => placements.get(e.target)?.()));

/** An SVG `<text>` holding maths, redrawn as HTML in a `<foreignObject>`
 *  whose baseline sits where the text's did, anchored as it was. It is placed
 *  once it has a size (and again if that changes: Temml loading, a font). */
function svgLabel(text: Element, pieces: Piece[]) {
  const at = (attr: string) => parseFloat(text.getAttribute(attr) ?? "") || 0;
  const [x, y] = [at("x"), at("y")];
  const anchor = inherited(text, "text-anchor");
  const size = inherited(text, "font-size");
  const fill = inherited(text, "fill");
  const object = document.createElementNS(SVG, "foreignObject");
  for (const attr of ["transform", "class", "opacity"]) {
    const value = text.getAttribute(attr);
    if (value !== null) object.setAttribute(attr, value);
  }
  object.setAttribute("x", String(x));
  object.setAttribute("y", String(y));
  object.setAttribute("width", "1");
  object.setAttribute("height", "1");
  object.style.overflow = "visible";
  object.style.visibility = "hidden";
  const label = document.createElementNS(XHTML, "div") as HTMLElement;
  label.style.cssText = "position: relative; width: max-content; white-space: nowrap; line-height: 1";
  if (size) label.style.fontSize = /^[\d.]+$/.test(size) ? `${size}px` : size;
  // Its fill colours its maths too, not the theme's maths colour.
  if (fill && fill !== "none") {
    label.style.color = fill;
    label.style.setProperty("--math", fill);
  }
  // An empty inline-block sits on the baseline: how far down the label it is.
  const baseline = document.createElementNS(XHTML, "span") as HTMLElement;
  baseline.style.cssText = "display: inline-block; width: 0; height: 0";
  label.append(...typeset(pieces, true), baseline);
  object.append(label);
  text.replaceWith(object);
  placements.set(label, () => {
    const [w, h] = [label.offsetWidth, label.offsetHeight];
    if (!w && !h) return;
    object.setAttribute("x", String(x - (anchor === "middle" ? w / 2 : anchor === "end" ? w : 0)));
    object.setAttribute("y", String(y - baseline.offsetTop));
    object.setAttribute("width", String(w + 1));
    object.setAttribute("height", String(h + 1));
    object.style.visibility = "";
  });
  labels?.observe(label);
}

/** Text that is never maths: code, and what isn't text to read. */
const NOT_MATHS = "pre, code, kbd, samp, textarea, math, script, style, svg";

/** Typesets the maths in `root`'s text and SVG labels; whether it had any. */
export function typesetMaths(root: ParentNode): boolean {
  let any = false;
  for (const text of root.querySelectorAll("svg text")) {
    const pieces = mathPieces(text.textContent ?? "");
    if (pieces) svgLabel(text, pieces);
    any ||= !!pieces;
  }
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const found: [Text, Piece[]][] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.parentElement?.closest(NOT_MATHS)) continue;
    const pieces = mathPieces(node.textContent ?? "");
    if (pieces) found.push([node as Text, pieces]);
  }
  for (const [node, pieces] of found) node.replaceWith(...typeset(pieces));
  return any || found.length > 0;
}

/** The page's rules for maths (Temml's and the app's), gathered once Temml's
 *  have loaded, for maths in a shadow root, which the page's CSS doesn't reach. */
const mathsSheet = lazy(async () => {
  await mathReady();
  const sheet = new CSSStyleSheet();
  const out: string[] = [];
  for (const page of document.styleSheets) {
    let rules: CSSRuleList;
    try {
      rules = page.cssRules;
    } catch {
      continue;
    }
    for (const rule of rules) {
      const about = rule instanceof CSSStyleRule ? rule.selectorText : rule instanceof CSSGroupingRule ? rule.cssText : "";
      if (/\bmath\b|\.tml-|temml/i.test(about)) out.push(rule.cssText);
    }
  }
  sheet.replaceSync(out.join("\n"));
  return sheet;
});

const mounted = new WeakMap<HTMLElement, ReturnType<typeof mount>>();
const destroyed = new WeakSet<HTMLElement>();
const sanitizedCache = new BoundedMap<string, DocumentFragment>(100);

interface WidgetEntry {
  id: string;
  frame: HTMLIFrameElement;
  html: string;
  bg: string;
  fg: string;
  font: string;
}

const widgetFrames = new Map<HTMLIFrameElement, WidgetEntry>();
const frameByBox = new WeakMap<HTMLElement, HTMLIFrameElement>();
let widgetSeq = 0;
let listening = false;

function listenWidgetMessages() {
  if (listening || typeof window === "undefined") return;
  listening = true;
  window.addEventListener("message", (e: MessageEvent) => {
    const data = e.data;
    if (!data || typeof data !== "object") return;
    if (data.type === "orchid-widget-ready") {
      for (const entry of widgetFrames.values()) {
        if (entry.frame.contentWindow === e.source) {
          entry.frame.contentWindow?.postMessage(
            { type: "orchid-widget-render", id: entry.id, html: entry.html, bg: entry.bg, fg: entry.fg, font: entry.font },
            "*",
          );
          break;
        }
      }
    } else if (data.type === "orchid-widget-height" && typeof data.id === "string" && typeof data.height === "number") {
      for (const entry of widgetFrames.values()) {
        if (entry.id === data.id && entry.frame.contentWindow === e.source) {
          const h = Math.min(Math.max(16, Math.ceil(data.height)), 10_000);
          entry.frame.style.height = `${h}px`;
          break;
        }
      }
    }
  });
}

function createSandboxedFrame(box: HTMLElement, raw: string, key: string, styleTarget: Element): HTMLIFrameElement {
  listenWidgetMessages();
  const frame = document.createElement("iframe");
  frame.className = "cm-html-frame";
  frame.setAttribute("sandbox", "allow-scripts allow-forms");
  frame.referrerPolicy = "no-referrer";
  frame.style.height = `${Math.max(40, Math.round(heightOf(key, () => 160)))}px`;
  const style = typeof getComputedStyle === "function" ? getComputedStyle(styleTarget) : null;
  const entry: WidgetEntry = {
    id: `w${++widgetSeq}`,
    frame,
    html: raw,
    bg: "transparent",
    fg: style?.color ?? "",
    font: style?.font ?? "",
  };
  widgetFrames.set(frame, entry);
  frameByBox.set(box, frame);
  if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
    frame.src = "widget://localhost/";
  } else {
    frame.srcdoc = widgetShell;
  }
  return frame;
}

/** The HTML a sandboxed frame made here shows; null for another's frame. */
export const frameHtml = (frame: HTMLIFrameElement): string | null => widgetFrames.get(frame)?.html ?? null;

/** Mount a standalone HTML/SVG snippet (used by LinkPreview) and return cleanup. */
export function mountHtmlPreview(box: HTMLElement, raw: string): () => void {
  box.textContent = "";
  if (/<script[\s>]/i.test(raw)) {
    const frame = createSandboxedFrame(box, raw, `preview\n${raw}`, box);
    box.append(frame);
    return () => {
      widgetFrames.delete(frame);
      frameByBox.delete(box);
      box.textContent = "";
    };
  }
  const styled = /<style[\s>]/i.test(raw);
  const root = styled ? (box.shadowRoot ?? box.attachShadow({ mode: "open" })) : box;
  root.textContent = "";
  root.append(cachedSanitize(raw, styled));
  return () => {
    root.textContent = "";
  };
}

function cachedSanitize(raw: string, styled: boolean): DocumentFragment {
  const key = `${styled ? 1 : 0}\n${raw}`;
  let frag = sanitizedCache.get(key);
  if (!frag) {
    frag = sanitize(raw, styled);
    sanitizedCache.set(key, frag);
  }
  return frag.cloneNode(true) as DocumentFragment;
}

function mayHaveMath(raw: string): boolean {
  return raw.includes("$") || raw.includes("\\(") || raw.includes("\\[");
}

/** A note's HTML, rendered. `markdown` is a `<details>` body written as
 *  Markdown, shown inside the disclosure that `html` opens. */
export class HtmlWidget extends WidgetType {
  constructor(
    readonly html: string,
    readonly markdown: string | null,
    readonly hooks: PreviewHooks | null,
  ) {
    super();
  }

  eq(other: HtmlWidget) {
    return other.html === this.html && other.markdown === this.markdown;
  }

  get #key() {
    return `html\n${this.html}\n${this.markdown ?? ""}`;
  }

  /** Its height before it's drawn (heights.ts): a closed `<details>` is its
   *  summary; other HTML, a line for each of its own. */
  get estimatedHeight() {
    return heightOf(this.#key, () => (this.markdown !== null ? 1.6 : this.html.split("\n").length) * metrics.lineHeight);
  }

  toDOM(view: EditorView) {
    const box = document.createElement("div");
    box.className = "cm-html";
    // Interactive HTML with `<script>` runs in a sandboxed iframe (`allow-scripts`
    // without `allow-same-origin`, isolated from Orchid/Tauri APIs and the vault).
    if (this.markdown === null && /<script[\s>]/i.test(this.html)) {
      box.append(createSandboxedFrame(box, this.html, this.#key, view.contentDOM));
    } else {
      // HTML with its own CSS goes in a shadow root its rules can't leave; the
      // <> button stays outside it (slotted) so the editor's styles reach it.
      const styled = this.markdown === null && /<style[\s>]/i.test(this.html);
      const root = styled ? box.attachShadow({ mode: "open" }) : box;
      // A <details> is `<details …><summary>…</summary> leading HTML`, then the Markdown.
      const raw = this.markdown === null ? this.html : `${this.html.replace(/<\/details\s*>\s*$/i, "")}</details>`;
      box.addEventListener("click", (e) => {
        if (e.detail === 0 || isFollowClick(e)) return;
        if (e.composedPath().some(node => node instanceof Element && node.matches("a[href]"))) {
          e.preventDefault();
          e.stopPropagation();
        }
      }, true);
      root.append(cachedSanitize(raw, styled));
      if (mayHaveMath(raw) && typesetMaths(root) && styled) void mathsSheet.load().then((sheet) => (box.shadowRoot!.adoptedStyleSheets = [sheet]));
      root.querySelectorAll("img").forEach(watchInk);
      if (styled) {
        root.append(document.createElement("slot"));
        box.style.contain = "paint";
      }
      const details = this.markdown === null ? null : box.querySelector("details");
      if (details && this.markdown !== null) {
        const md = this.markdown;
        const body = document.createElement("div");
        // `loading` until its text is drawn (an export waits for it).
        body.className = "cm-html-body loading";
        details.append(body);
        const follow = (href: string) => this.hooks?.follow?.(hrefLink(href), false);
        void import("../primitives/Markdown.svelte").then(({ default: Markdown }) => {
          if (destroyed.has(box)) return;
          mounted.set(
            box,
            mount(Markdown, {
              target: body,
              props: {
                text: md,
                onlink: follow,
                onwikilink: (target: string) => this.hooks?.follow?.({ kind: "wiki", target }, false),
                resolves: (target: string) => this.hooks?.resolves?.(target, "wiki") ?? true,
              },
            }),
          );
        }).finally(() => body.classList.remove("loading"));
      }
    }
    // Its HTML is edited from its <> button only: a click on what it draws does nothing.
    box.append(actions(editSourceButton("Edit the HTML", () => openBlockSource(view, box))));
    const imgs = box.querySelectorAll<HTMLImageElement>(":scope > img, :scope > figure img");
    if (imgs.length === 1) watchEmbedActions(box, imgs[0]);
    measure(box, this.#key);
    return box;
  }

  destroy(dom: HTMLElement) {
    destroyed.add(dom);
    unwatchEmbedActions(dom);
    unmeasure(dom);
    const frame = frameByBox.get(dom);
    if (frame) {
      widgetFrames.delete(frame);
      frameByBox.delete(dom);
    }
    const app = mounted.get(dom);
    mounted.delete(dom);
    if (app) void unmount(app);
  }

  ignoreEvent() {
    return true;
  }
}
