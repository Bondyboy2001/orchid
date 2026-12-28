/** Follows the pointer that went down in `e` on its element until it's let go
 *  (or taken away), wherever it goes meanwhile. */
export function followPointer(e: PointerEvent, move: (e: PointerEvent) => void, up?: () => void) {
  e.preventDefault();
  const target = e.currentTarget as HTMLElement;
  const ends = ["pointerup", "pointercancel", "lostpointercapture"];
  const done = () => {
    target.removeEventListener("pointermove", move);
    for (const end of ends) target.removeEventListener(end, done);
    up?.();
  };
  target.setPointerCapture(e.pointerId);
  target.addEventListener("pointermove", move);
  for (const end of ends) target.addEventListener(end, done);
}
