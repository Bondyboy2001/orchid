// The true width of every letter on a page. pdf.js's text layer holds each
// line in a stand-in font stretched to the line's width: only the line's ends
// are right, and a letter inside sits some pixels off the printed one. The
// page's own drawing instructions have the real widths.

import { letterStops } from "textglide/letters";

/** Letter widths in em, by font and then letter. */
export type FontWidths = Map<string, Map<string, number>>;

export interface OperatorList {
  fnArray: ArrayLike<number>;
  argsArray: ArrayLike<unknown>;
  lastChunk?: boolean;
}

/** pdf.js's numbers for the two instructions read. */
export type TextOps = { setFont: number; showText: number };

export interface TextItem {
  str: string;
  dir: string;
  width: number;
  height: number;
  fontName: string;
}

/** Every letter's width, from the page's drawing instructions. */
export function fontWidths({ fnArray, argsArray }: OperatorList, ops: TextOps): FontWidths {
  const fonts: FontWidths = new Map();
  // A ligature's letters share its width, unless they're also there alone.
  const shared: [Map<string, number>, string, number][] = [];
  let font: Map<string, number> | undefined;
  for (let i = 0; i < fnArray.length; i++) {
    if (fnArray[i] === ops.setFont) {
      const [name] = argsArray[i] as [string];
      font = fonts.get(name);
      if (!font) fonts.set(name, (font = new Map()));
    } else if (fnArray[i] === ops.showText && font) {
      for (const glyph of (argsArray[i] as [unknown[]])[0]) {
        if (!glyph || typeof glyph !== "object") continue;
        const { unicode, width } = glyph as { unicode?: string; width?: number };
        if (!unicode || !Number.isFinite(width)) continue;
        const letters = Array.from(unicode);
        const em = width! / 1000 / letters.length;
        if (letters.length > 1) for (const letter of letters) shared.push([font, letter, em]);
        else if (!font.has(unicode)) font.set(unicode, em);
      }
    }
  }
  for (const [map, letter, em] of shared) if (!map.has(letter)) map.set(letter, em);
  return fonts;
}

const known = new WeakMap<object, FontWidths>();

/** The widths on one of pdf.js's pages, once it has been drawn (its
 *  instructions are kept while it's shown); null before. */
export function drawnWidths(page: object, ops: TextOps): FontWidths | null {
  let widths = known.get(page);
  if (widths) return widths;
  const states = (page as { _intentStates?: Map<string, { operatorList?: OperatorList | null }> })._intentStates;
  for (const { operatorList } of states?.values() ?? []) {
    if (!operatorList?.lastChunk) continue;
    known.set(page, (widths = fontWidths(operatorList, ops)));
    return widths;
  }
  return null;
}

/** Where each letter of a line is printed: a function from an offset in its
 *  text to a fraction of the line; null when that can't be told. */
export function printedStops(item: TextItem, fonts: FontWidths): ((offset: number) => number) | null {
  // pdf.js doesn't stretch a single letter.
  if (item.str.length < 2 || item.dir !== "ltr" || !(item.width > 0 && item.height > 0)) return null;
  const font = fonts.get(item.fontName);
  if (!font) return null;
  const letters = Array.from(item.str);
  const widths: number[] = [];
  for (const letter of letters) {
    const width = /^\s$/u.test(letter) ? 0 : font.get(letter);
    if (width === undefined) return null;
    widths.push(width);
  }
  if (!widths.some((w) => w > 0)) return null;
  const stops = letterStops(letters, widths, item.width / item.height);
  return (offset) => stops[Array.from(item.str.slice(0, offset)).length];
}

/** Where the text between two offsets is printed, as fractions of its line;
 *  null when that can't be told. */
export function printedAt(item: TextItem, fonts: FontWidths, from: number, to: number): [number, number] | null {
  const at = printedStops(item, fonts);
  return at && [at(from), at(to)];
}
