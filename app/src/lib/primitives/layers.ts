// What lies over the panes. A live website is a native view, drawn over the
// whole page whatever the page's own stacking: it asks here where to let the page
// show through, and says here where it is, for what must keep clear of it.
// Anything that draws over the panes registers itself (`Modal.svelte` and
// `placeMenu` do so for theirs), and shows through a hole in the site.

export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

const boxes = new Set<HTMLElement>();
const floating = new Set<HTMLElement>();
const through = new Set<HTMLElement>();
const dialogs = new Set<HTMLElement>();
const scrims = new Set<HTMLElement>();
const marks = new Set<HTMLElement>();
const listeners = new Set<() => void>();
let queued = false;

/** A layer has come, gone, moved or changed size. */
export function notifyLayers() {
  if (queued) return;
  queued = true;
  queueMicrotask(() => {
    queued = false;
    for (const listener of listeners) listener();
  });
}

/** Told (once a turn) after layers change. Returns what ends that. */
export function onLayersChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function register(set: Set<HTMLElement>, el: HTMLElement): () => void {
  set.add(el);
  notifyLayers();
  return () => {
    set.delete(el);
    notifyLayers();
  };
}

/** `el` covers the box it's in, as a menu does: it shows through a live website.
 *  If it moves, `notifyLayers`. */
export const coverBox = (el: HTMLElement) => register(boxes, el);

/** `el` is a dialog's box: as `coverBox`, and followed as it changes size. Usable as an attachment. */
export function dialogBox(el: HTMLElement): () => void {
  const end = register(dialogs, el);
  const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(notifyLayers) : null;
  observer?.observe(el);
  return () => {
    observer?.disconnect();
    end();
  };
}

/** `el` dims the whole window, behind a dialog: a live website is dimmed as
 *  much. Usable as an attachment. */
export const dimWindow = (el: HTMLElement) => register(scrims, el);

/** What dims the window: its colour, solid, and how much of what's behind it
 *  still shows (one dialog over another dims it twice). Null with nothing. */
export function dimming(): { color: string; shows: number } | null {
  let color = "";
  let shows = 1;
  for (const el of scrims) {
    const [r, g, b, a = 1] = getComputedStyle(el).backgroundColor.match(/[\d.]+/g)?.map(Number) ?? [0, 0, 0, 0];
    color = `rgb(${r}, ${g}, ${b})`;
    shows *= 1 - a;
  }
  return color ? { color, shows } : null;
}

/** `el` floats over the panes for as long as it's open: it shows through a
 *  live website. If it moves, `notifyLayers`. */
export const floatOver = (el: HTMLElement) => register(floating, el);

/** `el` shows through a live website, as a tooltip does.
 *  If it moves, `notifyLayers`. */
export const showThrough = (el: HTMLElement) => register(through, el);

/** Whether a menu or a dialog is open: it has the keyboard, and a click
 *  anywhere, on a website too, is its own (to shut it). */
export const layerOpen = () => boxes.size + dialogs.size + scrims.size > 0;

/** `el` marks where what's dragged would land. Over a live website it tints it,
 *  by its `--fill` and, `EDGE` wide, its `--edge` (percentages), and must be solid
 *  itself. Usable as an attachment. */
export const markDrop = (el: HTMLElement) => register(marks, el);

/** How wide a drop mark's edge is. */
const EDGE = 2;

export interface Hole extends Box {
  radius: number;
  /** How much of the site still shows there. */
  shows: number;
}

/** What of `rect` must let the page show, each over the ones before it. */
export function holesIn(rect: Box): Hole[] {
  return [...marks, ...floating, ...through, ...boxes, ...dialogs].flatMap((el): Hole[] => {
    const b = el.getBoundingClientRect();
    if (b.right <= rect.left || b.left >= rect.right || b.bottom <= rect.top || b.top >= rect.bottom) return [];
    const style = getComputedStyle(el);
    const hole = { left: b.left, top: b.top, right: b.right, bottom: b.bottom, radius: parseFloat(style.borderTopLeftRadius) || 0, shows: 0 };
    if (!marks.has(el)) return [hole];
    const share = (name: string) => (parseFloat(style.getPropertyValue(name)) || 0) / 100;
    const fill = 1 - share("--fill");
    return [
      { ...hole, shows: fill * (1 - share("--edge")) },
      { left: b.left + EDGE, top: b.top + EDGE, right: b.right - EDGE, bottom: b.bottom - EDGE, radius: Math.max(0, hole.radius - EDGE), shows: fill },
    ];
  });
}

/** A native view shows over `el`'s box. If it moves, `notifyLayers`. (Marked
 *  in the page, so a UI test's plain box can stand in for one.) */
export function showNativeView(el: HTMLElement): () => void {
  el.dataset.nativeView = "";
  notifyLayers();
  return () => {
    delete el.dataset.nativeView;
    notifyLayers();
  };
}

/** The parts of the window native views cover, for something at `at`: none,
 *  when that floats over them. */
export function nativeViews(at?: Element): Box[] {
  if (at && [...floating, ...dialogs].some((el) => el.contains(at))) return [];
  return [...document.querySelectorAll("[data-native-view]")].map((el) => el.getBoundingClientRect()).filter((r) => r.width > 0 && r.height > 0);
}
