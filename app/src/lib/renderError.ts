// A block that renders (a Mermaid diagram, display maths, an SVG) and
// can't shows its source with a red "Error" label (`.render-error` in
// app.css): beside a note's code block's buttons, in a reply's code block's
// bar, after maths' TeX.
import { BoundedMap } from "./boundedMap";

export function errorLabel(): HTMLElement {
  const label = document.createElement("span");
  label.className = "render-error";
  label.textContent = "Error";
  return label;
}

/** Each SVG's answer: a note's preview asks again on every rebuild. */
const checked = new BoundedMap<string, boolean>(100);

/** Whether `svg` (an SVG image's text) doesn't parse, as an `.svg` file
 *  with it wouldn't show. */
export function svgFails(svg: string): boolean {
  let fails = checked.get(svg);
  if (fails === undefined) {
    const doc = new DOMParser().parseFromString(svg, "image/svg+xml");
    fails = doc.getElementsByTagName("parsererror").length > 0 || doc.documentElement.localName !== "svg";
    checked.set(svg, fails);
  }
  return fails;
}

/** Whether a block of HTML is an SVG image (or adjacent SVGs) that doesn't parse. */
export const htmlSvgFails = (html: string) => {
  if (!/^\s*<svg[\s>]/i.test(html)) return false;
  const trimmed = html.trim();
  // Multiple adjacent `<svg>…</svg>` elements in one HTML block are valid HTML
  // even though XML allows only a single root; wrap them in one `<svg>` to check.
  return svgFails(trimmed) && (trimmed.startsWith("<?") || svgFails(`<svg>${trimmed}</svg>`));
};

/** Whether a note's ```svg or ```html block (`code`, trimmed) can't be
 *  drawn: an SVG that doesn't parse. */
export const fencedHtmlFails = (language: string, code: string) => (language === "svg" ? svgFails(code) : htmlSvgFails(code));
