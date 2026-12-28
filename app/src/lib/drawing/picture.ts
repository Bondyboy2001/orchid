// A drawing file's text as a picture (an SVG), for showing a drawing where
// Excalidraw itself isn't open (Note history). Excalidraw loads only when
// the first is drawn.
import "./assets";
import { parseScene } from "./scene";

/** Null if the text isn't a drawing. */
export async function drawingPicture(text: string): Promise<SVGSVGElement | null> {
  const scene = parseScene(text);
  if (!scene) return null;
  const { exportToSvg, restoreElements } = await import("@excalidraw/excalidraw");
  const elements = restoreElements(scene.elements, null).filter((e) => !e.isDeleted);
  return exportToSvg({
    elements,
    appState: { ...scene.appState, exportBackground: false },
    files: scene.files,
    exportPadding: 16,
    skipInliningFonts: true,
  });
}
