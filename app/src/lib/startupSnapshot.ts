// Cached workspace HTML snapshot painted immediately at launch before the main
// JS bundle evaluates and hydrates (cleared once the real UI mounts).

const SNAPSHOT_KEY = "orchid:startup-snapshot";
const VARS_KEY = "orchid:startup-vars";
const MAX_SNAPSHOT_BYTES = 150_000;

const SKIP_TAGS = new Set(["SCRIPT", "IFRAME", "CANVAS", "VIDEO"]);
const SKIP_SELECTOR =
  ".cm-cursorLayer, .cm-cell-host, .cm-fold-toggle, .cm-error-ruler, .copilot-orb, .sidebar.closed, .pdf-view, .textLayer, .jupyter, .drawing-host";

let lastPayload = "";

/** The line at the top of each editor, and how far down the editor it starts:
 *  the snapshot's heights differ (no cells' outputs), so it goes by the line. */
let topLines = new WeakMap<Element, number>();

function markTopLine(scroller: Element) {
  const edge = scroller.getBoundingClientRect().top;
  for (const line of scroller.querySelectorAll(".cm-line")) {
    const { top, bottom } = line.getBoundingClientRect();
    if (bottom <= edge) continue;
    topLines.set(line, Math.round(top - edge));
    return;
  }
}

/** Clone `node` while skipping stripped/heavy subtrees before copying them. */
function cloneLight(node: Node): Node | null {
  if (node.nodeType === Node.ELEMENT_NODE) {
    const el = node as Element;
    if (SKIP_TAGS.has(el.tagName) || el.matches(SKIP_SELECTOR)) return null;
    if (el.tagName === "IMG") {
      const src = el.getAttribute("src");
      if (src && src.startsWith("data:") && src.length > 2048) return null;
    }
    const copy = el.cloneNode(false) as Element;
    copy.removeAttribute("contenteditable");
    if (el.matches(".tree, .cm-scroller")) {
      const top = Math.round(el.scrollTop);
      const left = Math.round(el.scrollLeft);
      if (top || left) copy.setAttribute("data-snap-scroll", `${top},${left}`);
      if (top && el.matches(".cm-scroller")) markTopLine(el);
    }
    const down = topLines.get(el);
    if (down !== undefined) copy.setAttribute("data-snap-top", String(down));
    for (let child = el.firstChild; child; child = child.nextSibling) {
      const copied = cloneLight(child);
      if (copied) copy.appendChild(copied);
    }
    return copy;
  }
  return node.cloneNode(false);
}

export function saveStartupSnapshot() {
  if (typeof document === "undefined" || typeof localStorage === "undefined") return;
  const shell = document.querySelector(".shell");
  if (!shell) return;
  try {
    const vars: Record<string, string> = {};
    const style = document.documentElement.style;
    for (let i = 0; i < style.length; i++) {
      if (style[i].startsWith("--")) vars[style[i]] = style.getPropertyValue(style[i]);
    }
    localStorage.setItem(VARS_KEY, JSON.stringify(vars));
    // Even an empty <td></td> takes nine characters in the saved HTML.
    for (const table of shell.querySelectorAll("table.cm-table")) {
      if (table.closest(SKIP_SELECTOR)) continue;
      if (table.querySelectorAll(":scope > tbody > tr > td").length * 9 > MAX_SNAPSHOT_BYTES) return;
    }
    topLines = new WeakMap();
    const clone = cloneLight(shell) as HTMLElement | null;
    if (!clone) return;
    const payload = JSON.stringify({ html: clone.outerHTML });
    if (payload.length <= MAX_SNAPSHOT_BYTES && payload !== lastPayload) {
      localStorage.setItem(SNAPSHOT_KEY, payload);
      lastPayload = payload;
    }
  } catch {
    // Storage unavailable or quota full: skip snapshot.
  }
}

export function clearStartupSnapshot() {
  if (typeof document === "undefined") return;
  document.getElementById("startup-snapshot")?.remove();
}
