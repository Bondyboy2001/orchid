// Where a tooltip goes: centred under what's hovered, over it when there's no
// room below, inside the window, and clear of live websites. Those are native
// views, drawn over the whole page, so a tooltip that reaches one is cut off.

import type { Box } from "../primitives/layers";

const GAP = 7;
const EDGE = 6;

/** The left and right edges a tooltip `height` tall for `anchor` stays between. */
export function sides(anchor: Box, height: number, views: Box[], width: number): { left: number; right: number } {
  const centre = (anchor.left + anchor.right) / 2;
  const reach = GAP + height;
  let left = EDGE;
  let right = width - EDGE;
  for (const v of views) {
    if (v.bottom <= anchor.top - reach || v.top >= anchor.bottom + reach) continue;
    if (v.right <= centre) left = Math.max(left, v.right + EDGE);
    else if (v.left >= centre) right = Math.min(right, v.left - EDGE);
  }
  return { left, right };
}

/** Where a tooltip of `size` goes, and how far along it the arrow is. */
export function placeTooltip(
  anchor: Box,
  size: { width: number; height: number },
  views: Box[],
  screen: { width: number; height: number },
): { left: number; top: number; arrow: number; above: boolean } {
  const { left: min, right: max } = sides(anchor, size.height, views, screen.width);
  const centre = (anchor.left + anchor.right) / 2;
  const left = Math.max(Math.min(centre - size.width / 2, max - size.width), min);
  const under = anchor.bottom + GAP;
  const over = anchor.top - GAP - size.height;
  const free = (top: number) =>
    top >= EDGE &&
    top + size.height <= screen.height - EDGE &&
    !views.some((v) => v.left < left + size.width && v.right > left && v.top < top + size.height && v.bottom > top);
  const above = !free(under) && free(over);
  return { left, top: above ? over : under, arrow: centre - left, above };
}
