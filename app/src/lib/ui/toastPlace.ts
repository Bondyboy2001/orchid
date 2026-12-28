// Where a message goes: the window's bottom middle, unless a live website
// (drawn over the whole page) is there. Then the middle of the widest room
// left beside it, or, with none, just above the website, over its toolbar.
import type { Box } from "../primitives/layers";

/** Its usual place, this far above the window's bottom edge. */
export const BOTTOM = 32;
const SIDE = 16;
/** Narrower than this, a message is better off above the website. */
const ROOM = 320;

/** The message's middle, most width and top; null for its usual place. */
export function placeToast(
  size: { width: number; height: number },
  views: Box[],
  screen: { width: number; height: number },
): { middle: number; room: number; top: number } | null {
  const top = screen.height - BOTTOM - size.height;
  const inWay = views.filter((v) => v.top < top + size.height && v.bottom > top).sort((a, b) => a.left - b.left);
  const from = (screen.width - size.width) / 2;
  if (!inWay.some((v) => v.left < from + size.width && v.right > from)) return null;
  let best = { left: 0, right: 0 };
  let left = 0;
  for (const v of [...inWay, { left: screen.width, right: screen.width }]) {
    if (v.left - left > best.right - best.left) best = { left, right: v.left };
    left = Math.max(left, v.right);
  }
  const room = best.right - best.left - 2 * SIDE;
  if (room >= ROOM) return { middle: (best.left + best.right) / 2, room, top };
  const widest = inWay.reduce((a, b) => (b.right - b.left > a.right - a.left ? b : a));
  return {
    middle: (widest.left + widest.right) / 2,
    room: widest.right - widest.left - 2 * SIDE,
    top: Math.max(4, Math.min(...inWay.map((v) => v.top)) - size.height - 4),
  };
}
