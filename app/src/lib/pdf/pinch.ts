// Pinch to zoom PDF pages, about the fingers: the viewer's and the Typst
// preview's alike. While the fingers move, the pages already drawn are only
// stretched (one GPU transform on the element holding them, smooth); they're
// drawn at the new size once, when the fingers lift, the stretched ones staying
// until then, and the spot that was under the fingers stays there (the gaps
// between the pages staying as they are), unless the pages can't go there (a
// page narrower than the pane stays centred, and nothing scrolls past the
// document's edges): the stretch already shows where they'll be, so nothing
// jumps. WebKit reports a pinch as gesture events; a mouse's Ctrl-scroll comes
// as a wheel with Ctrl held. Part of the PDF module.
import { on } from "svelte/events";

interface PinchZoom {
  /** The zoom now, or null while it can't zoom. */
  zoom(): number | null;
  min: number;
  max: number;
  /** The zoom the fingers have got to, as they move. */
  stretching?(zoom: number): void;
  /** Draw the pages at `zoom`; the stretched ones show until it's done. */
  settle(zoom: number): unknown;
  /** The page elements, in order (the same page at the same index after `settle`). */
  pages(): HTMLElement[];
}

/** Zoom by pinching in `scroller`, stretching `sheet` (what holds the
 *  pages, inside it). Returns what stops it. */
export function pinchZoom(scroller: HTMLElement, sheet: HTMLElement, zoom: PinchZoom): () => void {
  /** A pinch under way: the zoom it began at, where, how far it has
   *  stretched, and how far the stretch is moved to stay where the pages
   *  can go (`dx`, `dy`). */
  let pinch: { from: number; x: number; y: number; by: number; dx: number; dy: number; frame: number } | null = null;
  /** Where the pages can go, taken as a pinch begins (window px): the
   *  pane; the page under the fingers' left, right and top; and, as the
   *  gaps between pages don't grow with the zoom, the height of the pages
   *  above it and all of them, and of the gaps above it and all of them. */
  let room: {
    left: number;
    top: number;
    width: number;
    height: number;
    pageLeft: number;
    pageRight: number;
    pageTop: number;
    pagesAbove: number;
    pagesAll: number;
    gapsAbove: number;
    gapsAll: number;
    /** Each page, the height of the pages above it, of the gaps above it,
     *  and its own; and which one is under the fingers. */
    pages: HTMLElement[];
    pagesTo: number[];
    gapsTo: number[];
    heights: number[];
    at: number;
  } | null = null;
  /** The pages moved to keep their gaps, to put back once drawn. */
  const moved = new Set<HTMLElement>();
  // Holds the scroll area at its size as the pinch began: shrinking the
  // pages would otherwise pull the scroll position in under the fingers.
  const sizer = document.createElement("div");
  sizer.ariaHidden = "true";
  sizer.style.cssText = "position:absolute;top:0;left:0;width:1px;height:1px;visibility:hidden;pointer-events:none";
  /** Drawing at a pinch's new size: no new pinch till it's in. */
  let settling = false;
  let wheelEnd: ReturnType<typeof setTimeout> | undefined;

  function begin(x: number, y: number) {
    const from = zoom.zoom();
    if (pinch || settling || from === null) return;
    const box = sheet.getBoundingClientRect();
    const pane = scroller.getBoundingClientRect();
    const top = pane.top + scroller.clientTop;
    const pages = zoom.pages();
    const under = document.elementFromPoint(x, y)?.closest<HTMLElement>(".page");
    const at = Math.max(0, under ? pages.indexOf(under) : 0);
    const page = pages[at]?.getBoundingClientRect();
    const start = top - scroller.scrollTop; // where the scrolling content begins
    const pagesTo: number[] = [];
    const gapsTo: number[] = [];
    const heights: number[] = [];
    let pagesAll = 0;
    for (const p of pages) {
      const h = p.offsetHeight;
      pagesTo.push(pagesAll);
      gapsTo.push(p.offsetTop - pagesAll);
      heights.push(h);
      pagesAll += h;
    }
    const scrollHeight = scroller.scrollHeight;
    const pagesAbove = pagesTo[at] ?? 0;
    room = page?.width
      ? {
          left: pane.left + scroller.clientLeft,
          top,
          width: scroller.clientWidth,
          height: scroller.clientHeight,
          pageLeft: page.left,
          pageRight: page.right,
          pageTop: page.top,
          pagesAbove,
          pagesAll,
          gapsAbove: page.top - start - pagesAbove,
          gapsAll: scrollHeight - pagesAll,
          pages,
          pagesTo,
          gapsTo,
          heights,
          at,
        }
      : null;
    sizer.style.width = `${scroller.scrollWidth}px`;
    sizer.style.height = `${scrollHeight}px`;
    scroller.append(sizer);
    sheet.style.transformOrigin = `${x - box.left}px ${y - box.top}px`;
    sheet.style.willChange = "transform";
    pinch = { from, x, y, by: 1, dx: 0, dy: 0, frame: 0 };
  }

  /** Move the stretch to where the pages will be once drawn at its zoom. */
  function keepInRoom(p: NonNullable<typeof pinch>) {
    if (!room) return;
    const { left, top, width, height, pageLeft, pageRight, pageTop, pagesAbove, pagesAll, gapsAbove, gapsAll } = room;
    const pageWidth = (pageRight - pageLeft) * p.by;
    const stretchedLeft = p.x + (pageLeft - p.x) * p.by;
    const wantLeft =
      pageWidth <= width ? left + (width - pageWidth) / 2 : Math.min(left, Math.max(left + width - pageWidth, stretchedLeft));
    p.dx = wantLeft - stretchedLeft;
    // Drawn at this zoom, the page would be this far down, out of this much to scroll.
    const down = gapsAbove + pagesAbove * p.by;
    const most = Math.max(0, gapsAll + pagesAll * p.by - height);
    const stretchedTop = p.y + (pageTop - p.y) * p.by;
    p.dy = Math.min(top + down, Math.max(top + down - most, stretchedTop)) - stretchedTop;
  }

  /** The stretch scales the gaps between pages too, which the drawn pages
   *  won't have: move each page that will be in view back to its gap (in
   *  the sheet's own, unstretched px), and put back the ones that won't. */
  function keepGaps(p: NonNullable<typeof pinch>) {
    if (!room) return;
    const { top, height, pageTop, pages, pagesTo, gapsTo, heights, at } = room;
    const anchorTop = p.y + (pageTop - p.y) * p.by + p.dy;
    for (let i = 0; i < pages.length; i++) {
      const gaps = gapsTo[i] - gapsTo[at];
      const pageTop = anchorTop + gaps + (pagesTo[i] - pagesTo[at]) * p.by;
      const page = pages[i];
      // In view where it belongs, or where the stretch alone would put it.
      const stretched = pageTop + gaps * (p.by - 1);
      if (Math.min(pageTop, stretched) < top + height && Math.max(pageTop, stretched) + heights[i] * p.by > top) {
        page.style.transform = `translateY(${gaps * (1 / p.by - 1)}px)`;
        moved.add(page);
      } else if (moved.delete(page)) page.style.transform = "";
    }
  }

  /** Stretch to `by` times the zoom the pinch began at, once a frame. */
  function stretch(by: number) {
    if (!pinch || !(by > 0)) return;
    pinch.by = Math.min(zoom.max, Math.max(zoom.min, pinch.from * by)) / pinch.from;
    pinch.frame ||= requestAnimationFrame(() => {
      if (!pinch) return;
      pinch.frame = 0;
      keepInRoom(pinch);
      keepGaps(pinch);
      sheet.style.transform = `translate(${pinch.dx}px, ${pinch.dy}px) scale(${pinch.by})`;
      zoom.stretching?.(pinch.from * pinch.by);
    });
  }

  function unstretch() {
    sheet.style.transform = sheet.style.transformOrigin = sheet.style.willChange = "";
    sizer.remove();
    for (const page of moved) page.style.transform = "";
    moved.clear();
    room = null;
  }

  async function end() {
    const done = pinch;
    pinch = null;
    if (!done) return;
    cancelAnimationFrame(done.frame);
    // The last frame may not have been drawn: show where it ends up.
    keepInRoom(done);
    keepGaps(done);
    sheet.style.transform = `translate(${done.dx}px, ${done.dy}px) scale(${done.by})`;
    const { x, y } = done;
    const pages = zoom.pages();
    // Binary search for the first page whose bottom is at or below `y` (O(log P) layout reads).
    let lo = 0;
    let hi = pages.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pages[mid].getBoundingClientRect().bottom < y) lo = mid + 1;
      else hi = mid;
    }
    const i = lo < pages.length ? lo : 0;
    // Measured as stretched, which it stays till the new pages are in.
    const before = pages[i]?.getBoundingClientRect();
    settling = true;
    try {
      await zoom.settle(done.from * done.by);
    } catch {
      // Not drawn: the pages go back to how they were.
    } finally {
      settling = false;
    }
    // Unstretched and placed in one go: nothing paints between.
    unstretch();
    const page = zoom.pages()[i];
    if (!page || !before?.width || !before.height) return;
    const after = page.getBoundingClientRect();
    scroller.scrollLeft += after.left + ((x - before.left) / before.width) * after.width - x;
    scroller.scrollTop += after.top + ((y - before.top) / before.height) * after.height - y;
  }

  /** Firefox's rate: a wheel's deltaY of 100 zooms by a factor of e. */
  const factorOf = (event: WheelEvent) => {
    const lines = event.deltaMode === WheelEvent.DOM_DELTA_LINE;
    const deltaY = lines ? event.deltaY * 30 : event.deltaY;
    return Math.exp(-deltaY / 100);
  };

  const onWheel = (event: WheelEvent) => {
    if (!event.ctrlKey) return; // a keyup missed (another app had the focus)
    event.preventDefault();
    begin(event.clientX, event.clientY);
    if (pinch) stretch(pinch.by * factorOf(event));
    clearTimeout(wheelEnd);
    wheelEnd = setTimeout(() => void end(), 150);
  };

  // Not passive: the window itself must not zoom or scroll.
  const passive = { passive: false };

  // A wheel listener that isn't passive makes WebKit hand every scroll to
  // the main thread and wait, so scrolling stuck whenever pdf.js was
  // drawing pages. It's only there while Ctrl is held (Ctrl-scroll zooms).
  let offWheel: (() => void) | undefined;
  const ctrlWheel = (held: boolean) => {
    if (held) offWheel ??= on(scroller, "wheel", onWheel, passive);
    else offWheel = void offWheel?.();
  };

  type Gesture = Event & { scale: number; clientX: number; clientY: number };
  const onGesture = (type: string, handle: (gesture: Gesture) => void) => {
    const listener = (event: Event) => {
      event.preventDefault();
      handle(event as Gesture);
    };
    return on(scroller, type, listener, passive);
  };

  const capture = { capture: true };
  const off = [
    onGesture("gesturestart", (gesture) => begin(gesture.clientX, gesture.clientY)),
    onGesture("gesturechange", (gesture) => stretch(gesture.scale)),
    onGesture("gestureend", () => void end()),
    on(window, "keydown", (event) => ctrlWheel(event.ctrlKey), capture),
    on(window, "keyup", (event) => ctrlWheel(event.ctrlKey), capture),
    on(window, "blur", () => ctrlWheel(false)),
  ];

  return () => {
    clearTimeout(wheelEnd);
    if (pinch) cancelAnimationFrame(pinch.frame);
    unstretch();
    ctrlWheel(false);
    for (const stop of off) stop();
  };
}
