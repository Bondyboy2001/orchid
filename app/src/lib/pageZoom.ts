// The window's page zoom (⌘+ / ⌘−, set by app.svelte.ts). WebKit hands wheel
// events their deltas in screen points, unscaled by it, while its own
// scrolling moves a box delta / zoom CSS pixels. Code that scrolls by the
// wheel itself divides by this, to move at the same rate as native scrolling.
let zoom = 1;

export function setPageZoom(value: number) {
  zoom = value > 0 ? value : 1;
}

/** CSS pixels one unit of a wheel event's delta moves, as native scrolling would. */
export function wheelUnit(e: WheelEvent): number {
  return (e.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : e.deltaMode === WheelEvent.DOM_DELTA_PAGE ? 400 : 1) / zoom;
}
