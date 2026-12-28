// WebKit on macOS 26+ (including Tauri's WKWebView) ignores `{ preventScroll: true }`
// on `element.focus()`, scrolling ancestors such as CodeMirror's `.cm-scroller` to
// the bottom of the element. CodeMirror 6 works around this for Safari 26+, but
// checks `Version/XX` in `navigator.userAgent` — which WKWebView omits, leaving
// `browser.safari_version === 0` and disabling the workaround.
//
// Saving and restoring ancestor scroll offsets around any `focus({ preventScroll: true })`
// fixes both CodeMirror (before `mousedown` maps click coordinates) and every other
// `preventScroll` focus call in Orchid.

interface SavedScroll {
  node: Element;
  left: number;
  top: number;
}

function captureScrollStack(target: Element): SavedScroll[] {
  const stack: SavedScroll[] = [];
  for (let cur: Node | null = target; cur; cur = cur.nodeType === 11 ? (cur as ShadowRoot).host : cur.parentNode) {
    if (cur.nodeType === 1) {
      const el = cur as Element;
      stack.push({ node: el, left: el.scrollLeft, top: el.scrollTop });
    }
  }
  return stack;
}

function restoreScrollStack(stack: readonly SavedScroll[]) {
  for (const { node, left, top } of stack) {
    if (node.scrollTop !== top) node.scrollTop = top;
    if (node.scrollLeft !== left) node.scrollLeft = left;
  }
}

/** Whether this runtime is Apple WebKit (Safari or WKWebView). */
export function isAppleWebKit(nav: Pick<Navigator, "vendor"> | undefined = globalThis.navigator): boolean {
  return /Apple Computer/.test(nav?.vendor ?? "");
}

/** Patch `proto.focus` so `{ preventScroll: true }` always preserves ancestor
 *  scroll positions. Returns a cleanup function that restores the original method. */
export function installPreventScrollGuard(proto: Pick<HTMLElement, "focus"> = HTMLElement.prototype): () => void {
  const nativeFocus = proto.focus;
  const guarded: HTMLElement["focus"] = function (this: HTMLElement, options?: FocusOptions) {
    if (!options?.preventScroll) {
      nativeFocus.call(this, options);
      return;
    }
    const stack = captureScrollStack(this);
    try {
      nativeFocus.call(this, options);
    } finally {
      restoreScrollStack(stack);
    }
  };
  proto.focus = guarded;
  return () => {
    if (proto.focus === guarded) proto.focus = nativeFocus;
  };
}

let installed = false;

/** Install the `preventScroll` guard once when running in Apple WebKit. */
export function guardPreventScroll() {
  if (installed || typeof HTMLElement === "undefined" || !isAppleWebKit()) return;
  installed = true;
  installPreventScrollGuard(HTMLElement.prototype);
}
