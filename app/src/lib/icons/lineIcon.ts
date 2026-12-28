const SVG = "http://www.w3.org/2000/svg";

/** A drawn 24×24 line icon from SVG path data, for DOM built without Svelte; CSS
 *  strokes it. (A text glyph sits on its baseline and changes with the font.) */
export function lineIcon(...paths: string[]): SVGSVGElement {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "14");
  svg.setAttribute("height", "14");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.75");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  for (const d of paths) {
    const path = document.createElementNS(SVG, "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}

/** Up and down arrows (find panel's previous/next, a sorted table's column). */
export const arrowUp = () => lineIcon("M12 19V5", "m6 11 6-6 6 6");
export const arrowDown = () => lineIcon("M12 5v14", "m6 13 6 6 6-6");
/** Lucide's funnel: a table showing only some rows. */
export const funnel = () => lineIcon("M10 20a1 1 0 0 0 .553.895l2 1A1 1 0 0 0 14 21v-7a2 2 0 0 1 .517-1.341L21.74 4.67A1 1 0 0 0 21 3H3a1 1 0 0 0-.742 1.67l7.225 7.989A2 2 0 0 1 10 14z");

/** A drawn chevron pointing right; CSS turns it down while a range is open. */
export const chevron = () => lineIcon("m9 18 6-6-6-6");
