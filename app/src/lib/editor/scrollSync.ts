// Split view: the two views of a note scroll together. Each is held at the
// same place in the text, not the same pixel offset, since reading view's
// lines are shorter or taller than the editing view's (markup hidden, images,
// tables). Whichever side was last scrolled, clicked or typed in leads.
import type { EditorView } from "@codemirror/view";

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

/** Where the document starts in the view's scrolled content (below any
 *  padding or widgets above the text). */
function documentOffset(view: EditorView): number {
  return view.documentTop - view.scrollDOM.getBoundingClientRect().top + view.scrollDOM.scrollTop;
}

/** The place in the text at `height` (from the document's top): a position
 *  with a fraction through its line block, its line break counted in, so the
 *  place moves on smoothly through blank lines and tall blocks alike. */
function placeAt(view: EditorView, height: number): number {
  const block = view.lineBlockAtHeight(height);
  const t = block.height > 0 ? clamp((height - block.top) / block.height, 0, 1) : 0;
  return block.from + t * (block.to + 1 - block.from);
}

/** The height (from the document's top) of a place from `placeAt`. */
function heightAt(view: EditorView, place: number): number {
  const block = view.lineBlockAt(clamp(Math.floor(place), 0, view.state.doc.length));
  const t = clamp((place - block.from) / (block.to + 1 - block.from), 0, 1);
  return block.top + t * block.height;
}

/** Where each follower was last scrolled to. */
const written = new WeakMap<EditorView, number>();

/** Scroll `follower` to where `leader` is. */
function follow(leader: EditorView, follower: EditorView) {
  const from = leader.scrollDOM;
  const to = follower.scrollDOM;
  // Batch all layout reads before writing `to.scrollTop` to avoid read-after-write thrash.
  const fromScrollTop = from.scrollTop;
  const fromScrollHeight = from.scrollHeight;
  const fromClientHeight = from.clientHeight;
  const toScrollTop = to.scrollTop;
  const toScrollHeight = to.scrollHeight;
  const toClientHeight = to.clientHeight;
  const fromMax = fromScrollHeight - fromClientHeight;
  const toMax = toScrollHeight - toClientHeight;
  if (toMax <= 0) return;
  const fromOffset = documentOffset(leader);
  const toOffset = documentOffset(follower);
  const top = fromScrollTop - fromOffset;
  let target =
    top < 0
      ? fromOffset > 0 ? (fromScrollTop / fromOffset) * toOffset : 0
      : toOffset + heightAt(follower, placeAt(leader, top));
  // Over the last screenful, eased to the end, so both reach the bottom together.
  const left = fromMax - fromScrollTop;
  if (fromMax > 0 && left < fromClientHeight) {
    const t = 1 - left / Math.min(fromClientHeight, fromMax);
    target += (toMax - target) * clamp(t, 0, 1);
  }
  target = clamp(target, 0, toMax);
  if (Math.abs(toScrollTop - target) < 1) return;
  to.scrollTop = target;
  written.set(follower, target);
}

/** Keep `a` and `b` scrolled together until the returned function is called. */
export function syncScroll(a: EditorView, b: EditorView): () => void {
  let leader = a;
  /** Placings in a row the follower hasn't stayed at. */
  let settling = 0;
  let raf = 0;
  const other = (view: EditorView) => (view === a ? b : a);
  const sync = () => follow(leader, other(leader));
  const schedule = () => {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      sync();
    });
  };
  const cleanups: (() => void)[] = [];
  for (const view of [a, b]) {
    const lead = () => (leader = view);
    const onScroll = () => {
      if (leader === view) schedule();
      // Moved by CodeMirror, not by us: it drew the lines it had only
      // estimated and kept them in place. Placed again, by their real heights.
      else if (Math.abs(view.scrollDOM.scrollTop - (written.get(view) ?? NaN)) >= 1 && settling++ < 4) schedule();
      else settling = 0;
    };
    const scroller = view.scrollDOM;
    for (const type of ["wheel", "pointerdown", "touchstart", "keydown"] as const) {
      scroller.addEventListener(type, lead, { capture: true, passive: true });
    }
    scroller.addEventListener("scroll", onScroll, { passive: true });
    cleanups.push(() => {
      for (const type of ["wheel", "pointerdown", "touchstart", "keydown"] as const) {
        scroller.removeEventListener(type, lead, { capture: true });
      }
      scroller.removeEventListener("scroll", onScroll);
    });
  }
  // Text typed or heights measured on either side, or the panes resized.
  const resized = new ResizeObserver(schedule);
  for (const view of [a, b]) {
    resized.observe(view.contentDOM);
    resized.observe(view.scrollDOM);
  }
  sync();
  return () => {
    if (raf) cancelAnimationFrame(raf);
    resized.disconnect();
    for (const cleanup of cleanups) cleanup();
  };
}
