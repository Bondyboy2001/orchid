// A diagram over the whole window, from its expand button: fitted to the
// window, then panned by dragging or two-finger scrolling and zoomed by
// pinching (or ⌘-scrolling) about the pointer, or with + − 0. Esc closes it.
import { lineIcon } from "../icons/lineIcon";
import { diagramLink, renderDiagram } from "./render";
import { isFollowClick } from "../platform";
import { dialogBox } from "../primitives/layers";

/** How far the zoom goes either side of fitting the window. */
const MIN_SCALE = 0.1;
const MAX_SCALE = 8;
/** A small diagram fits the window no bigger than this. */
const MAX_FIT = 4;
/** Room left around a fitted diagram, in px. */
const MARGIN = 48;
/** One + or − press. */
const STEP = 1.25;

let open: (() => void) | null = null;

function button(label: string, onClick: () => void, ...icon: string[]) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "icon-button";
  b.setAttribute("aria-label", label);
  b.addEventListener("click", onClick);
  b.append(lineIcon(...icon));
  return b;
}

/** Show `source` over the window; a click on one of its links closes it and
 *  goes to `follow`. `done` runs once it closes. */
export function openDiagram(source: string, follow: (href: string, newTab: boolean) => void, done?: () => void) {
  open?.();
  const viewer = document.createElement("div");
  viewer.className = "diagram-viewer";
  viewer.setAttribute("role", "dialog");
  viewer.setAttribute("aria-label", "Diagram");
  const stage = document.createElement("div");
  stage.className = "diagram-viewer-stage";
  stage.tabIndex = -1;
  const holder = document.createElement("div");

  let svg: SVGSVGElement | null = null;
  let natural = { width: 1, height: 1 };
  let scale = 1;
  let x = 0;
  let y = 0;
  /** Whether the view is the fitted one, which a window resize fits again. */
  let fitted = true;

  const apply = () => {
    if (!svg) return;
    svg.style.width = `${natural.width * scale}px`;
    svg.style.height = `${natural.height * scale}px`;
    svg.style.transform = `translate(${x}px, ${y}px)`;
  };
  const fit = () => {
    const box = stage.getBoundingClientRect();
    scale = Math.min(MAX_FIT, Math.max(MIN_SCALE, Math.min((box.width - 2 * MARGIN) / natural.width, (box.height - 2 * MARGIN) / natural.height)));
    x = (box.width - natural.width * scale) / 2;
    y = (box.height - natural.height * scale) / 2;
    fitted = true;
    apply();
  };
  /** Zoom to `next`, keeping the point (`cx`, `cy`) on the window where it is. */
  const zoomTo = (next: number, cx?: number, cy?: number) => {
    const box = stage.getBoundingClientRect();
    const px = (cx ?? box.left + box.width / 2) - box.left;
    const py = (cy ?? box.top + box.height / 2) - box.top;
    const to = Math.min(MAX_SCALE, Math.max(MIN_SCALE, next));
    x = px - ((px - x) * to) / scale;
    y = py - ((py - y) * to) / scale;
    scale = to;
    fitted = false;
    apply();
  };
  const panBy = (dx: number, dy: number) => {
    x += dx;
    y += dy;
    fitted = false;
    apply();
  };

  stage.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) zoomTo(scale * 2 ** (-Math.max(-24, Math.min(24, e.deltaY)) * 0.02), e.clientX, e.clientY);
      else panBy(-e.deltaX, -e.deltaY);
    },
    { passive: false },
  );
  // WebKit's own pinch.
  let pinchFrom = 0;
  const gesture = (e: Event) => e as Event & { scale: number; clientX: number; clientY: number };
  stage.addEventListener("gesturestart", (e) => {
    e.preventDefault();
    pinchFrom = scale;
  });
  stage.addEventListener("gesturechange", (e) => {
    e.preventDefault();
    const g = gesture(e);
    zoomTo(pinchFrom * g.scale, g.clientX, g.clientY);
  });

  let drag: { id: number; x: number; y: number; moved: number } | null = null;
  stage.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: 0 };
    stage.setPointerCapture(e.pointerId);
    stage.classList.add("dragging");
  });
  stage.addEventListener("pointermove", (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    drag.moved += Math.abs(e.clientX - drag.x) + Math.abs(e.clientY - drag.y);
    panBy(e.clientX - drag.x, e.clientY - drag.y);
    drag.x = e.clientX;
    drag.y = e.clientY;
  });
  const endDrag = (e: PointerEvent) => {
    if (drag && e.pointerId === drag.id) stage.classList.remove("dragging");
  };
  stage.addEventListener("pointerup", endDrag);
  stage.addEventListener("pointercancel", endDrag);
  stage.addEventListener("click", (e) => {
    // A drag that ends on a link doesn't follow it.
    const dragged = (drag?.moved ?? 0) > 4;
    drag = null;
    if (dragged || !isFollowClick(e)) {
      e.preventDefault();
      return;
    }
    diagramLink(e, (href) => {
      close();
      follow(href, true);
    });
  });

  const keydown = (e: KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === "Escape") close();
    else if (e.key === "+" || e.key === "=") zoomTo(scale * STEP);
    else if (e.key === "-") zoomTo(scale / STEP);
    else if (e.key === "0") fit();
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  const resized = () => fitted && fit();

  const close = () => {
    if (open !== close) return;
    open = null;
    window.removeEventListener("keydown", keydown, true);
    window.removeEventListener("resize", resized);
    viewer.remove();
    uncover();
    done?.();
  };
  open = close;

  const tools = document.createElement("div");
  tools.className = "diagram-viewer-tools";
  const closeButton = button("Close (Esc)", close, "M18 6 6 18", "m6 6 12 12");
  closeButton.querySelector("svg")?.setAttribute("data-icon", "x");
  tools.append(
    button("Zoom out (−)", () => zoomTo(scale / STEP), "M5 12h14"),
    button("Zoom in (+)", () => zoomTo(scale * STEP), "M5 12h14", "M12 5v14"),
    button("Fit (0)", fit, "M3 7V5a2 2 0 0 1 2-2h2", "M17 3h2a2 2 0 0 1 2 2v2", "M21 17v2a2 2 0 0 1-2 2h-2", "M7 21H5a2 2 0 0 1-2-2v-2"),
    closeButton,
  );
  viewer.append(stage, tools);
  document.body.append(viewer);
  const uncover = dialogBox(viewer);
  window.addEventListener("keydown", keydown, true);
  window.addEventListener("resize", resized);
  stage.focus();

  // Drawn as in the note (cached there), then taken out of its box to be sized here.
  const show = () => {
    svg = holder.querySelector("svg");
    if (!svg || open !== close) return;
    natural = { width: Number(svg.getAttribute("width")) || svg.getBoundingClientRect().width || 1, height: Number(svg.getAttribute("height")) || 1 };
    svg.removeAttribute("width");
    svg.removeAttribute("height");
    svg.style.maxWidth = "none";
    stage.replaceChildren(svg);
    fit();
  };
  renderDiagram(source, holder, close);
  if (holder.querySelector("svg")) show();
  else new MutationObserver((_, o) => holder.querySelector("svg") && (o.disconnect(), show())).observe(holder, { childList: true, subtree: true });
}
