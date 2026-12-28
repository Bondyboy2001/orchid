// Where each note or source file was left (the line at the top of the screen,
// the cursor, and what was folded), per vault, so it opens there again after
// closing it or relaunching. PDFs keep theirs in PdfPlaces.
import { type KeyValueStore, vaultKey } from "../storage";
import { Places } from "./places";

export interface TextPlace {
  /** The line at the top of the screen (from 1), and how far down it the
   *  screen began, in px. */
  line: number;
  offset: number;
  /** The selection: the cursor when they're equal. */
  anchor: number;
  head: number;
  /** The lines whose ranges were folded (headings, callouts); none
   *  kept yet, it opens with its `[!type]-` callouts folded. */
  folds?: number[];
}

function readPlace(saved: unknown): TextPlace | null {
  if (!saved || typeof saved !== "object") return null;
  const { line, offset, anchor, head, folds } = saved as Record<string, unknown>;
  const whole = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0;
  if (!whole(line) || line < 1 || typeof offset !== "number" || !Number.isFinite(offset) || !whole(anchor) || !whole(head)) return null;
  const place: TextPlace = { line, offset: Math.max(0, offset), anchor, head };
  if (Array.isArray(folds)) place.folds = folds.filter((n): n is number => whole(n) && n >= 1);
  return place;
}

function samePlace(a: TextPlace, b: TextPlace): boolean {
  if (a.line !== b.line || a.offset !== b.offset || a.anchor !== b.anchor || a.head !== b.head) return false;
  const af = a.folds;
  const bf = b.folds;
  if (!af && !bf) return true;
  if (!af || !bf || af.length !== bf.length) return false;
  for (let i = 0; i < af.length; i++) if (af[i] !== bf[i]) return false;
  return true;
}

export class TextPlaces extends Places<TextPlace> {
  static load(storage: KeyValueStore | null, root: string): TextPlaces {
    return new TextPlaces(storage, vaultKey("text-places", root), readPlace, samePlace);
  }
}
