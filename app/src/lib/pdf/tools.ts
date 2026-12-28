import type { PdfIconName as IconName } from "./Icon.svelte";
import {
  ANNOTATION_COLORS, annotationColorOf, HIGHLIGHT_THICKNESSES, nearestLevel, OPACITIES, PEN_COLOR, PEN_THICKNESS,
  PEN_THICKNESSES, type PageBox,
} from "./model";

export type Tool = "select" | "text" | "freehand" | "draw" | "erase";

/** One of pdf.js's pages: what Orchid asks of it. */
export type PdfPage = { getAnnotations(): Promise<unknown> };

/** One of pdf.js's highlights or drawings on the page. */
export type Highlight = {
  id: string;
  uid: string;
  editorType?: string;
  serialize?(): {
    paths?: { points?: ArrayLike<number>[] };
    rect?: number[];
    thickness?: number;
    quadPoints?: ArrayLike<number> | null;
  } | null;
  updateParams?(type: number, value: unknown): void;
  annotationElementId?: string | null;
  remove(): void;
  color?: string;
  opacity?: number;
  _updateColorAndOpacity?(color: string, opacity: number, type: number): void;
};

/** pdf.js's highlight class, which holds new highlights' opacity (pdf.js has no setting for it). */
export type HighlightClass = {
  _editorType: number;
  _DEFAULT_OPACITY: number;
  _defaultDrawingOptions?: { updateProperty(name: string, value: unknown): void };
};

/** pdf.js's highlight editor: what Orchid asks of it. */
export type EditorManager = {
  unselectAll(): void;
  getEditor(id: string): Highlight | undefined;
  firstSelectedEditor?: Highlight;
  registerEditorTypes(types: HighlightClass[]): void;
  addCommands(command: { cmd: () => void; undo: () => void; mustExec: boolean }): void;
  rebuild(highlight: Highlight): void;
  undo(): void;
  redo(): void;
  isDeletedAnnotationElement(id: string): boolean;
  getEditors(index: number): Iterable<Highlight>;
  setSelected(highlight: Highlight): void;
  highlightSelection(how?: string): void;
  getSelectionBoxes(textLayer: Element | null): PageBox[] | null;
};

export const TOOLS: readonly { tool: Tool; icon: IconName; label: string; key: string }[] = [
  { tool: "select", icon: "pointer", label: "Select", key: "V" },
  { tool: "text", icon: "highlighter", label: "Highlight text", key: "H" },
  { tool: "freehand", icon: "scribble", label: "Highlight freehand", key: "F" },
  { tool: "draw", icon: "pen", label: "Draw", key: "D" },
  { tool: "erase", icon: "eraser", label: "Eraser", key: "E" },
];

export const TOOLS_KEY = "pdf-annotation-tools";
type ToolSettings = { color: string; thickness: number; opacity: number };

export function savedSettings(): { highlight: ToolSettings; draw: ToolSettings } {
  const fallback = {
    highlight: { color: ANNOTATION_COLORS[0].hex, thickness: 12, opacity: 1 },
    draw: { color: PEN_COLOR, thickness: PEN_THICKNESS, opacity: 1 },
  };
  try {
    const kept = JSON.parse(localStorage.getItem(TOOLS_KEY) ?? "{}");
    const pick = (k: keyof typeof fallback, levels: readonly number[]): ToolSettings => {
      const v = kept?.[k] ?? {};
      return {
        color: annotationColorOf(String(v.color))?.hex ?? fallback[k].color,
        thickness: typeof v.thickness === "number" ? nearestLevel(levels, v.thickness) : fallback[k].thickness,
        opacity: typeof v.opacity === "number" ? nearestLevel(OPACITIES, v.opacity) : fallback[k].opacity,
      };
    };
    return { highlight: pick("highlight", HIGHLIGHT_THICKNESSES), draw: pick("draw", PEN_THICKNESSES) };
  } catch {
    return fallback;
  }
}

/** Wait this long after a change before saving highlights into the file. */
export const SAVE_MS = 700;
