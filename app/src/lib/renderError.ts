// A block that renders (a Mermaid diagram, display maths, an SVG) and
// can't shows its source with a red label (`.render-error` in app.css) saying
// what is wrong and on which line, or just "Error" where that isn't known:
// beside a note's code block's buttons, in a reply's code block's bar, after
// maths' TeX.
import { BoundedMap } from "./boundedMap";

/** The label for something that isn't known to say more. */
export const PLAIN_ERROR = "Error";

export function errorLabel(reason = PLAIN_ERROR): HTMLElement {
  const label = document.createElement("span");
  label.className = "render-error";
  label.textContent = label.title = reason;
  return label;
}

/** `what` is wrong on `line` (from 1) of `source`; a source of one line needs no number. */
export function errorOnLine(source: string, line: number | null | undefined, what: string): string {
  const said = what.trim().replace(/\.$/, "");
  if (!said) return PLAIN_ERROR;
  if (!line || !source.trim().includes("\n")) return said[0].toUpperCase() + said.slice(1);
  return `Line ${line}: ${said[0].toLowerCase()}${said.slice(1)}`;
}

/** Each SVG's answer: a note's preview asks again on every rebuild. */
const checked = new BoundedMap<string, string | null>(100);

/** Why `svg` (an SVG image's text) doesn't parse, as an `.svg` file with it
 *  wouldn't show; null if it does. */
export function svgError(svg: string): string | null {
  let error = checked.get(svg);
  if (error === undefined) {
    const doc = new DOMParser().parseFromString(svg, "image/svg+xml");
    const failed = doc.getElementsByTagName("parsererror")[0];
    // As WebKit and Chromium word it: "error on line 2 at column 5: …".
    const said = /error on line (\d+) at column \d+: (.+?)(?=error on line|Below is|\n|$)/.exec(failed?.textContent ?? "");
    error = said ? errorOnLine(svg, Number(said[1]), said[2]) : failed ? PLAIN_ERROR : doc.documentElement.localName !== "svg" ? "Not an SVG" : null;
    checked.set(svg, error);
  }
  return error;
}

export const svgFails = (svg: string) => svgError(svg) !== null;

/** Whether a block of HTML is an SVG image (or adjacent SVGs) that doesn't parse. */
export const htmlSvgFails = (html: string) => {
  if (!/^\s*<svg[\s>]/i.test(html)) return false;
  const trimmed = html.trim();
  // Multiple adjacent `<svg>…</svg>` elements in one HTML block are valid HTML
  // even though XML allows only a single root; wrap them in one `<svg>` to check.
  return svgFails(trimmed) && (trimmed.startsWith("<?") || svgFails(`<svg>${trimmed}</svg>`));
};

/** Why a note's ```svg or ```html block can't be drawn; null if it can. */
export const fencedHtmlError = (language: string, code: string) => (fencedHtmlFails(language, code) ? (svgError(code) ?? PLAIN_ERROR) : null);

/** Whether a note's ```svg or ```html block (`code`, trimmed) can't be
 *  drawn: an SVG that doesn't parse. */
export const fencedHtmlFails = (language: string, code: string) => (language === "svg" ? svgFails(code) : htmlSvgFails(code));
