// Where the window's traffic lights go, as Obsidian keeps them: centred in the
// title strip, which zoom and the interface size make taller or shorter. The
// shell places them there (macos.rs); the strip leaves them `room`.

/** The strip's height in CSS px at the default interface size (app.css
 *  `--bar-height`), and where the lights sit in it: 16pt in, 25pt down being
 *  the inset AppKit centres them at in a 40pt strip. The inset is their
 *  container's height less theirs, and AppKit keeps them a fixed way above
 *  its bottom: so they stay centred as the strip grows by the inset growing
 *  half as much. */
const STRIP = 40;
const INSET = { x: 16, y: 25 };
/** The three buttons' width, and the gap kept after them, in points
 *  (16 + 60 + 12: the room at the default strip). */
const BUTTONS = 60;
const GAP = 12;
/** The room the strip leaves them in CSS px at no zoom (app.css `--traffic-lights`). */
const ROOM = 88;

/** For an interface scaled by `uiScale` and a page zoomed by `zoom`: the
 *  lights' inset in points (as the shell takes it), and the room in CSS px. */
export function trafficLights(uiScale: number, zoom: number): { x: number; y: number; room: number } {
  const height = STRIP * Math.max(1, uiScale) * zoom;
  const x = Math.max(INSET.x, (INSET.x * height) / STRIP);
  return { x, y: INSET.y + (height - STRIP) / 2, room: Math.max(ROOM, (x + BUTTONS + GAP) / zoom) };
}
