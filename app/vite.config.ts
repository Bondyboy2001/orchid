/// <reference types="vitest/config" />
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { defineConfig, type Plugin } from "vite";
import { excalidrawFonts, excalidrawFreesCanvases, excalidrawTrimmed } from "./src/lib/drawing/vite.ts";
import { completionPatches, legacyModesTrim, markdownPatches, markdownTypingBudget, promptParsing, scrollBatchPatches, selectionLayerPatches } from "./src/lib/editor/vite.ts";
import { patch, pdfjsPatches } from "./src/lib/pdf/vite.ts";
import { terminalPatches } from "./src/lib/ui/terminal/vite.ts";
import { fullVitestRun, testWorkers } from "./test-queue.ts";

/** The font packages' stylesheets (Computer Modern, Fontsource) list
 *  each font as woff2 and also woff or ttf; WebKit only ever loads woff2, so
 *  drop the others (about 3 MB of the app). Also drop Computer Modern's unused
 *  200 thin weights (~280 KB) and non-Latin Fontsource subsets. */
const woff2Only: Plugin = {
  name: "woff2-only",
  enforce: "pre",
  transform(code, id) {
    if (!/computer-modern|@fontsource/.test(id) || !id.split("?")[0].endsWith(".css")) return;
    let out = code
      .replace(/,\s*url\([^)]*\.(?:woff|ttf)["']?\)\s*format\(["'](?:woff|truetype)["']\)/g, "")
      .replace(/@font-face\s*\{[^}]*-(?:cyrillic(?:-ext)?|greek(?:-ext)?|vietnamese)-[^}]*\}/g, "");
    if (id.includes("computer-modern")) {
      out = out.replace(/@font-face\s*\{[^}]*font-weight:\s*200\s*;[^}]*\}/g, "");
    }
    return out;
  },
};

/** Temml's Latin Modern stylesheet expects the font beside it, which the
 *  package doesn't ship; point it at the copy in src/lib/math. */
const latinModernMath: Plugin = {
  name: "latin-modern-math",
  enforce: "pre",
  transform(code, id) {
    if (!id.includes("Temml-Latin-Modern.css")) return;
    const fixed = code.replace(/url\(["']?(?:\.\/)?latinmodernmath\.woff2["']?\)/, "url('/src/lib/math/latinmodernmath.woff2')");
    if (fixed === code) throw new Error("Temml-Latin-Modern.css no longer loads latinmodernmath.woff2 as this plugin expects; update it or maths falls back to the system font.");
    return fixed;
  },
};

// Let the prepaint script start fetching the last workspace's editor before
// the startup bundle has evaluated. Keep non-text launches free of CodeMirror.
const editorHints: Plugin = {
  name: "editor-hints",
  apply: "build",
  transformIndexHtml: {
    order: "post",
    handler(html, { bundle }) {
      const chunks = Object.values(bundle ?? {}).filter((file) => file.type === "chunk");
      const editorFiles = chunks.filter((file) => file.name === "editor" || file.facadeModuleId?.endsWith("/editor/bundle.ts"));
      const notebookFiles = chunks.filter((file) => file.name === "notebook" || file.facadeModuleId?.endsWith("/editor/notebookBundle.ts"));
      return html.replace(
        'src="/prepaint.js"',
        `src="/prepaint.js" data-editor="${editorFiles.map((f) => "/" + f.fileName).join(" ")}" data-notebook="${notebookFiles.map((f) => "/" + f.fileName).join(" ")}"`,
      );
    },
  },
};

/** While a stylesheet is loading, WebKit holds back every style added since,
 *  CodeMirror's too: a note opened as some panel's CSS loaded showed unstyled,
 *  and couldn't scroll its code. One for media that never match isn't waited
 *  for, so Vite's lazy ones load as that and are switched on once they're in:
 *  on the sheet, as the link's own attribute would load it a second time. */
const lazyStylesDontBlock: Plugin = {
  name: "lazy-styles-dont-block",
  apply: "build",
  transform(code, id) {
    if (id !== "\0vite/preload-helper.js") return;
    // Lines Bun and Node print the same: the helper is one of Vite's functions, as text.
    return patch(code, [
      ['link.crossOrigin = "";', 'link.crossOrigin = ""; if (isCss) link.media = "not all";'],
      ['link.addEventListener("load", handleSettle);', 'link.addEventListener("load", () => { link.sheet.media.mediaText = "all"; }); link.addEventListener("load", handleSettle);'],
    ], "lazy-styles-dont-block");
  },
};

export default defineConfig({
  define: {
    __TAURI_BUILD__: JSON.stringify(Boolean(process.env.TAURI_ENV_PLATFORM)),
  },
  plugins: [svelte(), editorHints, lazyStylesDontBlock, woff2Only, latinModernMath, pdfjsPatches(), completionPatches(), markdownPatches(), markdownTypingBudget(), promptParsing(), selectionLayerPatches(), scrollBatchPatches(), terminalPatches(), legacyModesTrim(), excalidrawFonts(), excalidrawTrimmed(), excalidrawFreesCanvases()],
  // Pre-bundled, pdf.js and @codemirror/autocomplete would miss the patches above.
  // Dependencies the startup scan can't see: DrawingView's (imported from a
  // template, {#await import(…)}) and freehand.ts's (imported by the pdf.js
  // patch). Found later, they were pre-bundled mid-session and the page reloaded.
  optimizeDeps: { exclude: ["pdfjs-dist", "@codemirror/autocomplete"], include: ["@excalidraw/excalidraw", "react", "react-dom/client"] },
  // Tests must use Svelte's client runtime (reactive $derived), not the SSR build.
  resolve: process.env.VITEST ? { conditions: ["browser"] } : undefined,
  // Tauri expects a fixed port and its own error output.
  clearScreen: false,
  // Unit tests also read fixtures shared with the Rust core (crates/…).
  server: { port: 1420, strictPort: true, ...(process.env.VITEST ? { fs: { allow: [".."] } } : {}) },
  build: {
    target: "safari17",
    chunkSizeWarningLimit: 2000,
    reportCompressedSize: false,
    // What the window loads at startup in one file, and the core editor runtime
    // in one file rather than 25 tiny chunks over the custom protocol.
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: "startup", tags: ["$initial"] },
            {
              // Not pasteWasm, which only the mock backend uses: its top-level
              // await made WebKit finish a second import() of anything needing
              // the editor before the editor had run (a restored PDF was blank).
              name: "editor",
              test: /node_modules\/(@codemirror\/(state|view|language|commands|autocomplete|lang-markdown)|@lezer\/(common|highlight|lr|markdown)|style-mod|w3c-keyname|crelt)\/|src\/lib\/editor\/(bundle|Editor\.svelte|setup|livePreview|syntax|folding|codeBlocks|cellsShown|flash|errorRuler|format|selection|completionKinds|embedUrls|fences|navigation|paste(?!Wasm)|wordCount|links|embeds|activeActions|theme|mathPairs|stringBrackets|lineEnds|completionMatch)/,
            },
            // On its own: put with the notebook's code, it had every PDF load the
            // editor and notebooks too.
            { name: "slider", test: /src\/lib\/primitives\/Slider\.svelte/ },
            {
              // With the bars a notebook shows: loaded after it, their
              // stylesheets had WebKit hold back the editor's own styles.
              name: "notebook",
              test: /src\/lib\/editor\/(notebookBundle|cells|notebookMode|cellSelection|codeFormat|reactiveRun|codeLayers|inlineEdit)\b|src\/lib\/traceback\b|src\/lib\/ui\/(CellOutput|NotebookActions|NotebookStatus)\.svelte/,
            },
          ],
        },
      },
    },
  },
  test: {
    environment: "jsdom",
    // One jsdom per worker rather than per test file (still isolated per file).
    pool: "vmThreads",
    fsModuleCache: true,
    maxWorkers: process.env.VITEST ? testWorkers(fullVitestRun()) : undefined,
    include: ["src/**/*.test.ts"],
    setupFiles: ["./src/vitest.setup.ts"],
  },
});
