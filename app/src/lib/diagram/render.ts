import { lazy } from "../lazy";
import { BoundedMap } from "../boundedMap";
import { errorOnLine, PLAIN_ERROR } from "../renderError";

/** Pele's core, loaded with the first diagram, not at startup; each diagram
 *  type's parser and layout (a few kB) loads the first time a diagram of
 *  that type is drawn, so a note of flowcharts never loads the rest. */
const pele = lazy(() => import("pele/lazy"));

type Pele = NonNullable<typeof pele.value>;
type Drawing = { svg: string; width: number; height: number };
type Failure = { error: string };
const failure = (d: Drawing | Failure): d is Failure => "error" in d;

/** The source each element was last asked to show. */
const wanted = new WeakMap<HTMLElement, string>();

/** Pele's text size, in px. A diagram's box is sized in em of it, so its
 *  text is the size of the text around it (not on the SVG itself, whose own
 *  em is this). */
const PELE_PX = 16;

/** Each drawing, by the fonts it was measured in and its source, or why
 *  Pele can't draw it: a note's preview asks first whether it can
 *  (`diagramFails`), then draws it. */
const drawings = new BoundedMap<string, Drawing | Failure>(100);

/** What Pele said, in words: its own list the parser's tokens ("Expecting
 *  'SQE', got '$end'"), so what is there instead is shown. */
function wrong(source: string, e: unknown): string {
  const { message = "", line, column } = e as { message?: string; line?: number; column?: number };
  if (/^No diagram type/.test(message)) return "Unknown diagram type";
  if (!line) return PLAIN_ERROR;
  const text = source.split("\n")[line - 1] ?? "";
  // What it stopped at: a sign in the line, or its end.
  const arrow = column ? column - 1 : undefined;
  const rest = arrow === undefined ? "" : text.slice(arrow).trim();
  if (!rest) return errorOnLine(source, line, arrow === undefined ? "can't be read" : "ends too early");
  return errorOnLine(source, line, `unexpected “${rest.length > 20 ? `${rest.slice(0, 20)}…` : rest}”`);
}

let cachedStyleKey = "";
let cachedFonts = { fontFamily: "sans-serif", fontFamilyMono: "monospace" };

/** The note's text and code fonts, which Pele measures labels in (on a
 *  canvas, keeping each width) and `.pele` in app.css draws them with. */
function fonts() {
  const inline = document.documentElement.style;
  const key = `${inline.getPropertyValue("--font-text")}\n${inline.getPropertyValue("--font-mono")}`;
  if (key === cachedStyleKey && cachedStyleKey !== "") return cachedFonts;
  const style = getComputedStyle(document.documentElement);
  cachedStyleKey = key.trim() ? key : "computed";
  cachedFonts = {
    fontFamily: style.getPropertyValue("--font-text").trim() || "sans-serif",
    fontFamilyMono: style.getPropertyValue("--font-mono").trim() || "monospace",
  };
  return cachedFonts;
}

function drawing(p: Pele, source: string): Drawing | Failure {
  const font = fonts();
  const cacheKey = `${font.fontFamily}\n${font.fontFamilyMono}\n${source}`;
  if (drawings.has(cacheKey)) return drawings.get(cacheKey)!;
  let d: Drawing | Failure;
  try {
    const { svg, width, height } = p.render(source, { ...font, fontSize: PELE_PX });
    d = { svg, width, height };
  } catch (e) {
    // Mermaid can't parse it: the caller shows its code instead.
    d = { error: wrong(source, e) };
  }
  drawings.set(cacheKey, d);
  return d;
}

/** The diagram type `source` declares, or null if it names none Pele knows. */
function typeOf(p: Pele, source: string) {
  try {
    return p.detectType(source);
  } catch {
    return null;
  }
}

/** Whether Pele can draw `source` now, without loading anything: its core
 *  and its type's code are in (or it names no type, so can't be drawn). */
function ready(p: Pele | undefined, source: string): p is Pele {
  if (!p) return false;
  const type = typeOf(p, source);
  return type === null || p.registered(type);
}

/** Why Pele can't draw `source` (null until it and the diagram's type have
 *  loaded, or if it can). */
export function diagramError(source: string): string | null {
  if (!ready(pele.value, source)) return null;
  const d = drawing(pele.value, source);
  return failure(d) ? d.error : null;
}

/** Whether Pele is known to be unable to draw `source`. */
export const diagramFails = (source: string) => diagramError(source) !== null;

/** A diagram's size in em of the text around it, once Pele can draw it
 *  (null before, or if it can't). */
export function diagramSize(source: string): { width: number; height: number } | null {
  if (!ready(pele.value, source)) return null;
  const d = drawing(pele.value, source);
  return failure(d) ? null : { width: d.width / PELE_PX, height: d.height / PELE_PX };
}

/** Draws a Mermaid diagram as SVG with Pele. A diagram is empty until Pele
 *  and its type's code load, and every later one of that type draws at
 *  once. Source Pele can't draw calls `failed` (to show its code instead),
 *  leaving `target` empty; `loaded` runs once one that had to wait for its
 *  code is drawn. */
export function renderDiagram(source: string, target: HTMLElement, failed: () => void, loaded?: () => void): void {
  wanted.set(target, source);
  if (ready(pele.value, source)) return draw(pele.value, source, target, failed);
  pele
    .load()
    // Its labels are measured in the text font, so that has to have loaded.
    .then(async (p) => (await Promise.all([p.load(typeOf(p, source)), document.fonts?.load(`${PELE_PX}px ${fonts().fontFamily}`)]), p))
    .then(
      // Skipped if a newer call has since asked the element for another diagram.
      (p) => {
        if (wanted.get(target) !== source) return;
        draw(p, source, target, failed);
        if (target.firstChild) loaded?.();
      },
      (error: unknown) => console.error("Diagrams can't render: Pele failed to load.", error),
    );
}

function draw(p: Pele, source: string, target: HTMLElement, failed: () => void) {
  const d = drawing(p, source);
  if (failure(d)) {
    target.replaceChildren();
    failed();
    return;
  }
  target.innerHTML = `<div class="diagram-box" style="width: ${d.width / PELE_PX}em">${d.svg}</div>`;
}

/** A click on a diagram's link, which goes to `follow` rather than taking
 *  over the window. Pele drops links that aren't web or relative ones. */
export function diagramLink(e: MouseEvent, follow: (href: string) => void): void {
  const href = (e.target as Element).closest?.("a")?.getAttribute("href");
  if (href == null) return;
  e.preventDefault();
  follow(href);
}
