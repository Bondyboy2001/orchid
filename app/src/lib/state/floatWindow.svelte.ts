// The copilot's floating window: which corner of the panes it sits in, and
// its size. It's always anchored to a corner, so a window resized smaller never leaves it astray.

type Corner = "tl" | "tr" | "bl" | "br";
const CORNERS: readonly Corner[] = ["tl", "tr", "bl", "br"];

const FLOAT_MIN = { width: 300, height: 240 };
const FLOAT_MAX = { width: 2400, height: 1600 };

export class FloatWindow {
  corner = $state<Corner>("br");
  width = $state(400);
  height = $state(560);
  #changed: () => void;

  constructor(changed: () => void = () => {}) {
    this.#changed = changed;
  }

  place(corner: Corner) {
    this.corner = corner;
    this.#changed();
  }

  /** Mid-drag sizes aren't remembered: `done` once the drag ends. */
  resize(width: number, height: number, done = false) {
    this.width = Math.round(Math.min(FLOAT_MAX.width, Math.max(FLOAT_MIN.width, width)));
    this.height = Math.round(Math.min(FLOAT_MAX.height, Math.max(FLOAT_MIN.height, height)));
    if (done) this.#changed();
  }

  restore(saved: { corner?: unknown; width?: unknown; height?: unknown }) {
    if (CORNERS.includes(saved.corner as Corner)) this.corner = saved.corner as Corner;
    const w = typeof saved.width === "number" && Number.isFinite(saved.width) ? saved.width : this.width;
    const h = typeof saved.height === "number" && Number.isFinite(saved.height) ? saved.height : this.height;
    this.resize(w, h);
  }
}

/** The corner of `area` nearest the point (x, y). */
export function nearestCorner(x: number, y: number, area: { left: number; top: number; width: number; height: number }): Corner {
  const top = y < area.top + area.height / 2;
  const left = x < area.left + area.width / 2;
  return `${top ? "t" : "b"}${left ? "l" : "r"}`;
}
