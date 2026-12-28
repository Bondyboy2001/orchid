// A drawing file (`.excalidraw`) is the JSON excalidraw.com saves: its
// elements, a few settings (background, grid) and its images as data URLs.
import type { ExcalidrawInitialDataState } from "@excalidraw/excalidraw/types";

export type Scene = Required<Pick<ExcalidrawInitialDataState, "elements" | "appState" | "files">>;

/** A new drawing's text, as excalidraw.com saves an empty one. */
export const EMPTY_DRAWING = `${JSON.stringify(
  { type: "excalidraw", version: 2, source: "https://excalidraw.com", elements: [], appState: { gridSize: 20, viewBackgroundColor: "#ffffff" }, files: {} },
  null,
  2,
)}\n`;

/** The scene in a drawing file's text; an empty file is an empty drawing.
 *  Null if it isn't a drawing (so it is never saved over). */
export function parseScene(text: string): Scene | null {
  if (!text.trim()) return { elements: [], appState: {}, files: {} };
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof data !== "object" || data === null) return null;
  const { type, elements, appState, files } = data as Record<string, unknown>;
  if ((type !== undefined && type !== "excalidraw") || !Array.isArray(elements)) return null;
  return {
    elements,
    appState: typeof appState === "object" && appState !== null ? appState : {},
    files: typeof files === "object" && files !== null ? files : {},
  } as Scene;
}
