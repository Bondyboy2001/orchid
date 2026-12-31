// "Export as PDF" of a note: the note as one self-contained HTML page, which
// headless Chrome prints (page_pdf.rs). It is reading view's own drawing (a
// view of its own, off screen, showing every line), copied with the app's
// styles and `print.css`'s light palette over them; its pictures and fonts
// go in the page, since Chrome can't load the app's addresses.
import { forceParsing, foldedRanges, unfoldAll } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Orchid } from "../app.svelte";
import { seeded } from "../editor/cellsShown";
import { frameHtml } from "../editor/html";
import { loadTables } from "../editor/livePreview";
import { editorExtensions, loadNotebookBundle, preloadLanguages } from "../editor/setup";
import { parsedToEnd } from "../editor/syntax";
import { frontmatterEnd } from "../noteText";
import { displayName } from "../paths";
import printCss from "./print.css?raw";

/** A4 between print.css's margins, in px. */
const WIDTH = 658;
/** Drawn once nothing has changed for this long and nothing is awaited. */
const QUIET = 120;
/** The longest a page is waited for (a picture that never loads, a scene). */
const LONGEST = 20_000;
/** A code block or callout of up to this many lines isn't split over pages. */
const WHOLE = 24;

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The note at `path`, whose text is `text`, as a page to print. */
export async function notePage(app: Orchid, path: string, text: string): Promise<string> {
  const [tables] = await Promise.all([
    loadTables(),
    loadNotebookBundle(),
    app.notebooks.ensureLoaded(),
    preloadLanguages(text, path, false, 5000),
  ]);
  const host = document.createElement("div");
  host.className = "note reading";
  host.inert = true;
  host.setAttribute("aria-hidden", "true");
  host.style.cssText = `position: fixed; left: -20000px; top: 0; width: ${WIDTH}px; height: 900px; contain: strict`;
  document.body.append(host);
  const state = EditorState.create({
    doc: text,
    extensions: editorExtensions(
      {
        backend: app.backend,
        path: () => path,
        notes: () => app.vault.notes(),
        onFollow: () => {},
        resolves: (from, target, markdown) => app.vault.resolves(from, target, markdown),
        filesVersion: () => app.vault.filesVersion,
        cells: app.notebooks,
        codeCompletion: () => false,
        hoverPreview: () => false,
      },
      "read",
    ),
  });
  const view = new EditorView({ state: seeded(parsedToEnd(state, 5000)), parent: host });
  try {
    await drawn(view, host);
    tables.drawAllRows(host);
    return await pageOf(host, text, displayName(path));
  } finally {
    view.destroy();
    host.remove();
  }
}

/** Has `view` draw every line, as CodeMirror does for the browser's own
 *  Print: it only draws those on screen otherwise. */
function drawAll(view: EditorView) {
  const inner = view as unknown as { viewState: { printing: boolean }; measure(flush?: boolean): void };
  inner.viewState.printing = true;
  inner.measure();
}

/** What is still loading: a scene, a `<details>`' text, a diagram (empty
 *  until its code is in; one that can't be drawn becomes its source). */
const AWAITED = ".cm-scene-rendering, .player.loading, .spinner, .cm-html-body.loading, .cm-diagram > :first-child:empty, .cm-html-body .diagram:empty";
/** Maths: in the note, and in a `<details>`' text. */
const MATHS = ".cm-math, .cm-html-body .math, .cm-html-body .math-block";

function waiting(view: EditorView, host: HTMLElement): boolean {
  const { from, to } = view.viewport;
  if (from > 0 || to < view.state.doc.length) return true;
  if (host.querySelector(AWAITED)) return true;
  for (const img of host.querySelectorAll<HTMLImageElement>("img:not(.cm-widgetBuffer)")) {
    img.loading = "eager";
    if (!img.complete || !img.hasAttribute("src")) return true;
  }
  for (const math of host.querySelectorAll(MATHS)) if (!math.querySelector("math, .temml-error")) return true;
  for (const pdf of host.querySelectorAll(".cm-embed-pdf")) if (!pdf.querySelector(".pdf-embed-notice") && !pageShown(pdf)?.width) return true;
  return false;
}

/** Resolves once the whole note is drawn: its lines, and what loads after them. */
async function drawn(view: EditorView, host: HTMLElement) {
  let changed = performance.now();
  const observer = new MutationObserver(() => (changed = performance.now()));
  observer.observe(host, { childList: true, subtree: true, characterData: true });
  const until = performance.now() + LONGEST;
  try {
    do {
      forceParsing(view, view.state.doc.length, 200);
      if (foldedRanges(view.state).size) unfoldAll(view);
      drawAll(view);
      await pause(30);
    } while (performance.now() < until && (waiting(view, host) || performance.now() - changed < QUIET));
    await document.fonts?.ready;
  } finally {
    observer.disconnect();
  }
  if (view.viewport.to < view.state.doc.length) throw new Error("the note took too long to draw");
}

/** The page an embedded PDF opens at, which stands for it in print. */
function pageShown(box: Element): HTMLCanvasElement | null {
  const n = /#page=(\d+)$/i.exec(box.getAttribute("aria-label") ?? "")?.[1] ?? "1";
  return box.querySelector<HTMLCanvasElement>(`canvas[data-page="${n}"]`);
}

/** Controls, and what the editor draws for itself. */
const DROPPED = "button, script, .cm-embed-actions, .cm-cell-host, .cm-cell-host-block, .cm-fold-toggle, .cm-callout-toggle, .cm-layer, .cm-gutters, .cm-panels, .cm-tooltip, .cm-frontmatter, .cm-announced, .cm-widgetBuffer";

async function pageOf(host: HTMLElement, text: string, title: string): Promise<string> {
  const body = await copyOf(host);
  const page = body as HTMLElement;
  page.removeAttribute("style");
  page.removeAttribute("inert");
  page.removeAttribute("aria-hidden");
  linkHeadings(page);
  keepTogether(page);
  // A note is titled by its file's name, unless it starts with a title itself.
  const start = text.slice(frontmatterEnd(text)).trimStart();
  if (!/^#\s/.test(start)) {
    const h1 = document.createElement("h1");
    h1.className = "print-title";
    h1.textContent = title;
    page.prepend(h1);
  }
  const styles = await stylesOf(`${title}${text}`);
  const head = document.createElement("title");
  head.textContent = title;
  // The fonts and sizes chosen in Settings are on the app's own <html>.
  const root = document.createElement("html");
  root.lang = document.documentElement.lang;
  root.style.cssText = document.documentElement.style.cssText;
  const open = root.outerHTML.replace(/<\/html>$/, "");
  return `<!doctype html>\n${open}<head><meta charset="utf-8">${head.outerHTML}<style>${inStyle(`${styles}\n${printCss}`)}</style></head><body>${page.outerHTML}</body></html>`;
}

/** `css` inside a `<style>`, which only `</style` could end. */
const inStyle = (css: string) => css.replace(/<\/(style)/gi, "<\\/$1");

/** `from` copied to print: canvases, videos and frames as what they show,
 *  shadow roots written out, vault pictures in the page, controls gone. */
async function copyOf(from: Element): Promise<Element> {
  const to = from.cloneNode(true) as Element;
  await settleCopy(from, to);
  return to;
}

async function settleCopy(from: Element | ShadowRoot, to: ParentNode) {
  const [olds, news] = [[...from.querySelectorAll("*")], [...to.querySelectorAll("*")]];
  await Promise.all(olds.map((old, i) => settleOne(old, news[i])));
  for (const el of to.querySelectorAll(DROPPED)) el.remove();
}

async function settleOne(old: Element, copy: Element) {
  if (old.shadowRoot) {
    const inner = document.createElement("div");
    inner.innerHTML = old.shadowRoot.innerHTML;
    await settleCopy(old.shadowRoot, inner);
    const template = document.createElement("template");
    template.setAttribute("shadowrootmode", "open");
    template.innerHTML = inner.innerHTML;
    for (const sheet of old.shadowRoot.adoptedStyleSheets) {
      const style = document.createElement("style");
      style.textContent = inStyle(cssOf(sheet));
      template.content.append(style);
    }
    copy.prepend(template);
  }
  if (old.matches(".cm-embed-pdf")) {
    const page = pageShown(old);
    if (page?.width) copy.replaceChildren(pictureOf(page));
  } else if (old instanceof HTMLCanvasElement) {
    if (old.width && old.height && copy.parentNode) copy.replaceWith(pictureOf(old));
  } else if (old instanceof HTMLImageElement) {
    copy.removeAttribute("loading");
    // White paper needs no white behind dark ink.
    copy.removeAttribute("data-dark-ink");
    const url = await inPage(old.currentSrc || old.src);
    if (url) copy.setAttribute("src", url);
  } else if (old instanceof HTMLVideoElement) {
    const still = await lastFrame(old.currentSrc || old.src).catch(() => null);
    const player = copy.closest(".player") ?? copy;
    if (still) player.replaceWith(still);
  } else if (old instanceof HTMLIFrameElement) {
    const html = frameHtml(old);
    if (html !== null) {
      copy.removeAttribute("src");
      copy.setAttribute("srcdoc", `<!doctype html><meta charset="utf-8"><style>body { margin: 0; color: #1f2024; font: 11pt sans-serif }</style>${html}`);
    }
  } else if (old instanceof HTMLDetailsElement) {
    copy.setAttribute("open", "");
  } else if (old instanceof HTMLAnchorElement) {
    // To another file of the vault: nothing the PDF could open.
    if (!/^(https?:|mailto:|#)/i.test(old.getAttribute("href") ?? "")) copy.removeAttribute("href");
  } else if (old instanceof HTMLElement && /^(https?:|mailto:|#)/i.test(old.dataset.href ?? "")) {
    const a = document.createElement("a");
    a.className = old.className;
    a.href = old.dataset.href!;
    a.append(...copy.childNodes);
    copy.replaceWith(a);
  } else if (old.matches(".cm-fence, .cm-quote-mark")) {
    // Hidden, but copied with the text around it.
    copy.replaceChildren();
  }
}

function pictureOf(canvas: HTMLCanvasElement): HTMLImageElement {
  const img = document.createElement("img");
  img.className = "print-picture";
  img.src = canvas.toDataURL("image/png");
  return img;
}

/** A video's last frame: a scene's finished picture. */
async function lastFrame(src: string): Promise<HTMLImageElement> {
  const video = document.createElement("video");
  video.crossOrigin = "anonymous";
  video.muted = true;
  video.preload = "auto";
  const next = (type: string) =>
    new Promise<void>((resolve, reject) => {
      video.addEventListener(type, () => resolve(), { once: true });
      video.addEventListener("error", () => reject(new Error("no video")), { once: true });
      setTimeout(() => reject(new Error("no video")), 5000);
    });
  const loaded = next("loadeddata");
  video.src = src;
  await loaded;
  const sought = next("seeked");
  video.currentTime = Math.max(0, video.duration - 0.05);
  await sought;
  const canvas = document.createElement("canvas");
  [canvas.width, canvas.height] = [video.videoWidth, video.videoHeight];
  canvas.getContext("2d")!.drawImage(video, 0, 0);
  video.removeAttribute("src");
  return pictureOf(canvas);
}

/** What the app serves at `url` as a `data:` URL; null for one to leave as it
 *  is (on the web, which Chrome loads itself, or not there). */
async function inPage(url: string): Promise<string | null> {
  if (!url || url.startsWith("data:")) return null;
  try {
    const got = await fetch(url);
    if (!got.ok) return null;
    const blob = await got.blob();
    return await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
  } catch {
    return null;
  }
}

const HEADING = ".cm-h1, .cm-h2, .cm-h3, .cm-h4, .cm-h5, .cm-h6";
const plainWords = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

/** Links to the note's own headings (`[x](#a-heading)`) go to them. */
function linkHeadings(page: ParentNode) {
  const ids = new Map<string, string>();
  for (const line of page.querySelectorAll(HEADING)) {
    const words = plainWords(line.textContent ?? "");
    if (!words || ids.has(words)) continue;
    line.id = `h${ids.size + 1}`;
    ids.set(words, line.id);
  }
  for (const a of page.querySelectorAll<HTMLAnchorElement>('a[href^="#"]')) {
    let to = a.getAttribute("href")!.slice(1);
    try {
      to = decodeURIComponent(to);
    } catch {
      // A bare `%`: as written.
    }
    const id = ids.get(plainWords(to));
    if (id) a.setAttribute("href", `#${id}`);
    else a.removeAttribute("href");
  }
}

/** Marks lines a page may not end after: a heading (and the blank lines
 *  under it), and all but the last of a short code block or callout. */
export function keepTogether(page: ParentNode) {
  const content = page.querySelector(".cm-content");
  if (!content) return;
  const lines = [...content.children];
  const blank = (el: Element) => el.classList.contains("cm-line") && !el.textContent?.trim() && !el.querySelector("img, svg, math");
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].matches(HEADING)) {
      lines[i].classList.add("print-stay");
      while (i + 1 < lines.length && blank(lines[i + 1])) lines[++i].classList.add("print-stay");
      continue;
    }
    const [first, last] = lines[i].matches(".cm-codeblock-first") ? [".cm-codeblock-first", ".cm-codeblock-last"] : lines[i].matches(".cm-callout-title") ? [".cm-callout-title", ".cm-callout-last"] : [];
    if (!first || !last) continue;
    let end = i;
    while (end < lines.length && !lines[end].matches(last)) end++;
    if (end === lines.length || end - i > WHOLE) continue;
    for (let n = i; n < end; n++) lines[n].classList.add("print-stay");
    i = end;
  }
}

/** A constructed sheet's rules as text. Only for one with no source to read:
 *  WebKit writes a rule back without its shorthands that use `var()`, and
 *  with some that Chrome hasn't got (`border-bottom-radius`). */
const cssOf = (sheet: CSSStyleSheet) => [...sheet.cssRules].map((r) => r.cssText).join("\n");

/** The text a `<style>` or a linked stylesheet was given. */
async function sourceOf(sheet: CSSStyleSheet): Promise<string> {
  if (!sheet.href) return sheet.ownerNode?.textContent ?? "";
  try {
    return await (await fetch(sheet.href)).text();
  } catch {
    return ""; // another site's
  }
}

/** The app's styles, with the fonts `text` is drawn in inside them. */
async function stylesOf(text: string): Promise<string> {
  const used = usedFonts();
  const chars = new Set([...text].map((c) => c.codePointAt(0)!));
  const sheets = await Promise.all(
    [...document.styleSheets].map(async (sheet) => {
      const css = await sourceOf(sheet);
      const fonts: Promise<string>[] = [];
      const rules = css.replace(/@font-face\s*\{[^}]*\}/g, (face) => {
        const family = /font-family:\s*([^;}]+)/i.exec(face)?.[1].replace(/["']/g, "").trim().toLowerCase() ?? "";
        if (used.includes(family) && covers(/unicode-range:\s*([^;}]+)/i.exec(face)?.[1] ?? "", chars)) fonts.push(withFont(face, sheet.href ?? document.baseURI));
        return "";
      });
      return [...(await Promise.all(fonts)), rules].join("\n");
    }),
  );
  return [...sheets, ...document.adoptedStyleSheets.map(cssOf)].join("\n");
}

/** The families notes are drawn in, and maths'. */
function usedFonts(): string[] {
  const style = getComputedStyle(document.documentElement);
  const families = ["--font-text", "--font-mono", "--font-ui"].flatMap((name) => style.getPropertyValue(name).split(","));
  return [...families, "Latin Modern Math", "Temml"].map((f) => f.replace(/["']/g, "").trim().toLowerCase());
}

/** Whether a font face for `range` (`U+0-FF, U+131`) draws any of `chars`. */
export function covers(range: string, chars: ReadonlySet<number>): boolean {
  if (!range.trim()) return true;
  const spans = range.split(",").map((part) => {
    const [from = "", to] = part.trim().replace(/^u\+/i, "").split("-");
    return [parseInt(from.replace(/\?/g, "0"), 16), parseInt((to ?? from).replace(/\?/g, "f"), 16)];
  });
  for (const c of chars) if (spans.some(([from, to]) => c >= from && c <= to)) return true;
  return false;
}

/** A `@font-face` rule with its files in it. */
async function withFont(css: string, base: string): Promise<string> {
  const urls = [...new Set([...css.matchAll(/url\((["']?)(.*?)\1\)/g)].map((m) => m[2] ?? ""))].filter((u) => !u.startsWith("data:"));
  const files = await Promise.all(urls.map((u) => inPage(new URL(u, base).href)));
  return urls.reduce((out, url, i) => (files[i] ? out.replaceAll(url, files[i]!) : out), css);
}
