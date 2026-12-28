// Where each PDF was being read (page, spot on it, zoom), per vault, so it
// opens there again: after switching tabs, closing it or relaunching.
import type { PdfPlace } from "../pdf/host";
import { ZOOM_MODES } from "../pdf/zoomModes";
import { type KeyValueStore, vaultKey } from "../storage";
import { Places } from "./places";

function readPlace(saved: unknown): PdfPlace | null {
  if (!saved || typeof saved !== "object") return null;
  const { page, top, left, zoom, wide } = saved as Record<string, unknown>;
  const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);
  const isZoom = (z: unknown): z is string => typeof z === "string" && (ZOOM_MODES.some((m) => m.value === z) || Number(z) > 0);
  if (!finite(page) || page < 1 || !finite(top) || !finite(left) || !isZoom(zoom)) return null;
  // Kept before as a flag: not wide is 1; wide, worked out on opening.
  const times = wide === false ? 1 : wide;
  return { page: Math.floor(page), top, left, zoom, ...(finite(times) && times >= 1 && { wide: times }) };
}

function samePdfPlace(a: PdfPlace, b: PdfPlace): boolean {
  return a.page === b.page && a.top === b.top && a.left === b.left && a.zoom === b.zoom && a.wide === b.wide;
}

export class PdfPlaces extends Places<PdfPlace> {
  static load(storage: KeyValueStore | null, root: string): PdfPlaces {
    return new PdfPlaces(storage, vaultKey("pdf-places", root), readPlace, samePdfPlace);
  }
}
