// Excalidraw's fonts, served with the app rather than from its CDN (the
// app works offline, and its CSP allows fonts only from itself):
// assets.ts sets `window.EXCALIDRAW_ASSET_PATH` to `/excalidraw/`, and
// Excalidraw loads `fonts/<family>/<file>.woff2` under it. Xiaolai (CJK,
// 12 MB) is left out: such text falls back to a system font.
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { Plugin } from "vite";
import { patch } from "../pdf/vite.ts";

const BASE = "excalidraw/fonts";
const LEFT_OUT = new Set(["Xiaolai", "Assistant"]);

function fontsDir(): string {
  const entry = createRequire(import.meta.url).resolve("@excalidraw/excalidraw");
  return join(dirname(entry), "..", "prod", "fonts");
}

/** Each font file: its path under `BASE` → its path on disk. */
function fonts(): Map<string, string> {
  const dir = fontsDir();
  const files = new Map<string, string>();
  for (const family of readdirSync(dir)) {
    if (LEFT_OUT.has(family)) continue;
    for (const file of readdirSync(join(dir, family))) files.set(`${family}/${file}`, join(dir, family, file));
  }
  if (files.size === 0) throw new Error(`excalidraw-fonts: no fonts in ${dir}`);
  return files;
}

export function excalidrawFonts(): Plugin {
  return {
    name: "excalidraw-fonts",
    enforce: "pre",
    resolveId(id) {
      if (id.startsWith(`/${BASE}/`)) return { id, external: true };
    },
    transform(code, id) {
      if (!id.includes("@excalidraw/excalidraw") || !id.split("?")[0].endsWith(".css")) return;
      return code.replaceAll(/@font-face\{[^}]*font-family:\s*Assistant\b[^}]*\}/g, "");
    },
    configureServer(server) {
      const files = fonts();
      server.middlewares.use(`/${BASE}/`, (req, res, next) => {
        const file = files.get(decodeURIComponent((req.url ?? "").split("?")[0].replace(/^\//, "")));
        if (!file) return next();
        res.setHeader("Content-Type", "font/woff2");
        res.end(readFileSync(file));
      });
    },
    generateBundle() {
      for (const [name, file] of fonts()) this.emitFile({ type: "asset", fileName: `${BASE}/${name}`, source: readFileSync(file) });
    },
  };
}

const OTHER_LOCALE = /@excalidraw\/excalidraw\/dist\/prod\/locales\/(?!en-)[^/?]+\.js(?:\?|$)/;
const MERMAID = /@excalidraw\/mermaid-to-excalidraw\/dist\/index\.js(?:\?|$)/;
const SUBSET_WORKER = /@excalidraw\/excalidraw\/dist\/prod\/subset-worker\.chunk\.js(?:\?|$)/;
const SUBSET_SHARED = /@excalidraw\/excalidraw\/dist\/prod\/subset-shared\.chunk\.js(?:\?|$)/;

/** What the app ships of Excalidraw, trimmed (about 6.3 MB):
 *  - its translations but English, never loaded (DrawingView passes no
 *    langCode and its menu has no language list);
 *  - Mermaid (with cytoscape and KaTeX), which turns pasted Mermaid into a
 *    drawing; pasted Mermaid lands as text, and DrawingView hides its menu
 *    item;
 *  - HarfBuzz font subsetting (used only to inline fonts into exported SVGs;
 *    DrawingView disables export, and picture.ts passes skipInliningFonts).
 *  The build only: in dev, Excalidraw comes pre-bundled whole. */
export function excalidrawTrimmed(): Plugin {
  return {
    name: "excalidraw-trimmed",
    apply: "build",
    enforce: "pre",
    load: {
      filter: { id: [OTHER_LOCALE, MERMAID, SUBSET_WORKER, SUBSET_SHARED] },
      handler: (id) => {
        if (MERMAID.test(id)) return 'export async function parseMermaidToExcalidraw() { throw new Error("Mermaid is not available in drawings"); }';
        if (SUBSET_WORKER.test(id)) return "export const WorkerUrl = undefined;";
        if (SUBSET_SHARED.test(id)) return 'export const Commands = {}; export async function subsetToBase64() { throw new Error("Font subsetting is not available"); } export async function subsetToBinary() { throw new Error("Font subsetting is not available"); } export function toBase64() { return ""; }';
        return "export default {};";
      },
    },
  };
}

const RENDERER = /@excalidraw\/excalidraw\/dist\/prod\/chunk-K2UTITRG\.js(?:\?|$)/;
const EDITOR = /@excalidraw\/excalidraw\/dist\/prod\/index\.js(?:\?|$)/;

/** Excalidraw draws each shape to a canvas of its own and copies that to the
 *  screen. A canvas replaced (the shape changed, or the zoom did, which redraws
 *  every one) or whose drawing was closed kept its memory until WebKit cleaned
 *  up, if it did: 470 MB after zooming in on 200 shapes, 50 to 90 MB more each
 *  time a drawing was opened again. The canvas a new shape is drawn on, as big
 *  as the window, was left behind by each. Here it is all given back at once.
 *  @excalidraw/excalidraw is pinned, and the build stops if the code patched
 *  isn't as it was. */
export function excalidrawFreesCanvases(): Plugin {
  const free = (kept: string) => `${kept}.canvas.width=0,${kept}.boundTextCanvas.width=0`;
  return {
    name: "excalidraw-frees-canvases",
    apply: "build",
    enforce: "pre",
    transform(code, id) {
      if (RENDERER.test(id)) {
        return patch(code, [
          ["Jo=new WeakMap,", `Jo=new WeakMap,orchidFree=e=>{let t=Jo.get(e);t&&(Jo.delete(e),${free("t")})},`],
          ["return U?(Jo.set(e,U),U):null", `return U?(i&&(${free("i")}),Jo.set(e,U),U):null`],
          ["Jo.delete(t);", "orchidFree(t);"],
          ['"delete",t=>Xe.cache.delete(t)', '"delete",t=>(orchidFree(t),Xe.cache.delete(t))'],
        ], "excalidraw-frees-canvases");
      }
      if (EDITOR.test(id)) {
        return patch(code, [
          ["this.renderer.destroy(),this.scene.destroy(),", "this.renderer.destroy(),this.scene.getElementsIncludingDeleted().forEach(e=>fr.delete(e)),this.scene.destroy(),"],
          ["var j5=e=>{let o=Z5(null);return ", "var j5=e=>{let o=Z5(null);$5(()=>{let t=o.current;return()=>{t.width=t.height=0}},[]);return "],
        ], "excalidraw-frees-canvases");
      }
    },
  };
}
