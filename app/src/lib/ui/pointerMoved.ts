/** Whether a move event over a list's rows is the pointer moving. WebKit sends
 *  one too when rows appear or scroll under a still pointer, as the list opens
 *  or the arrow keys go through it: those select nothing. One for each list. */
export function pointerMoved(): (e: MouseEvent) => boolean {
  let at: { x: number; y: number } | null = null;
  return ({ clientX: x, clientY: y }) => {
    const moved = at !== null && (at.x !== x || at.y !== y);
    at = { x, y };
    return moved;
  };
}
