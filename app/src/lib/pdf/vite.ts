// The build step that patches pdf.js for the PDF viewer, only where
// pdf.js goes wrong: a stroke lets go of the last one's listeners, and a
// freehand highlight is outlined by freehand.ts (round, smooth corners)
// rather than pdf.js's outliner. The editors themselves are pdf.js's own.
// And the viewer, where it's slow: each page's text layer is put in reading
// order by a sort that measured both spans at every comparison; and where
// it's soft: at a fractional pixel ratio a page's canvas was a few pixels
// short of the page.
// pdfjs-dist is pinned in package.json, and the build stops if the code patched
// isn't as it was. vite.config.ts uses it, and keeps pdfjs-dist out of dependency
// pre-bundling, which would miss the patch.
// Part of the PDF module.
import { dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";
import { SHARP_PART } from "./sharpPart.ts";

const outliner = fileURLToPath(new URL("./freehand.ts", import.meta.url));

/** Each `[from, to]` in `code`, where `from` must be there once (else the build stops, naming `plugin`). */
export function patch(code: string, patches: string[][], plugin = "pdfjs-patches") {
  for (const [from, to] of patches) {
    if (code.split(from).length !== 2) throw new Error(`${plugin}: not found once: ${from}`);
    code = code.replace(from, to);
  }
  return code;
}

/** Top-level selector prefixes in pdf_viewer.css for Firefox UI Orchid never
 *  renders (sidebar, thumbnails/views manager, dialogs, comments, signatures,
 *  alt-text, message bar, stamp editor, highlight params toolbar). Stripping
 *  them also drops ~40 KB of inlined SVG icons they reference. */
const UNUSED_PDF_CSS = [
  "#viewsManager",
  "#outerContainer",
  "#addSignatureDialog",
  "#editSignatureDescriptionDialog",
  "#editorSignatureParamsToolbar",
  ".signatureDialog",
  "#editorCommentsSidebar",
  ".commentPopup",
  "#commentManagerDialog",
  ".sidebarCommentText",
  ".dialog",
  "#altTextSettingsDialog",
  ".editDescription.altText",
  ".messageBar",
  ".popupMenu",
  "button.hasPopupMenu",
  ".treeView",
  "#highlightParamsToolbarContainer",
  ".sidebar",
  ".toggle-button",
  ".annotationEditorLayer .stampEditor",
  ".annotationEditorLayer .freeTextEditor",
  ".annotationEditorLayer freeTextEditor",
  ".annotationEditorLayer .signatureEditor",
  ".annotationEditorLayer.freetextEditing",
  "#editorUndoBar",
  ".xfaLayer",
  ".commentPopupText",
  ".annotationLayer.disabled :is(.annotationCommentButton)",
  ":is(.annotationLayer, .annotationEditorLayer)",
  ".annotationEditorLayer :is( .freeTextEditor, .inkEditor, .stampEditor, .highlightEditor, .signatureEditor ), .textLayer",
  ".primaryButton",
  ".secondaryButton",
  ".colorPicker",
  ".basicColorPicker",
  ".newBadge",
  "#viewerContainer.pdfPresentationMode:fullscreen",
];

/** Top-level selector substrings for stripped Firefox UI (XFA forms, alt-text badge). */
const UNUSED_PDF_HEADER_PARTS = [".xfa", ".noAltTextBadge"];

/** Top-level `:root` and `@media` blocks that define styles/variables solely for
 *  the stripped Firefox UI above (dialog buttons, toggle-button, XFA, signatures). */
const UNUSED_PDF_BLOCK_MARKERS = [
  "--button-primary-bg-color:",
  "--xfa-unfocused-field-background:",
  "--xfa-focus-outline:",
  ".xfaTextfield,",
  ".toggle-button",
  "--clear-signature-button-icon:",
];

/** Remove top-level CSS blocks whose selector starts with one of `prefixes`,
 *  contains one of `UNUSED_PDF_HEADER_PARTS`, or is a `:root`/`@media` block
 *  belonging exclusively to stripped Firefox UI. */
function stripCssBlocks(code: string, prefixes: readonly string[]): string {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  let stripped = 0;
  for (let i = 0; i < code.length; i++) {
    if (code[i] === "/" && code[i + 1] === "*") {
      const end = code.indexOf("*/", i + 2);
      i = end === -1 ? code.length - 1 : end + 1;
      continue;
    }
    const c = code[i];
    if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) {
        const block = code.slice(start, i + 1);
        const header = block
          .slice(0, block.indexOf("{"))
          .replace(/\/\*[\s\S]*?\*\//g, "")
          .trim()
          .replace(/\s+/g, " ");
        const unused =
          prefixes.some((p) => {
            if (!header.startsWith(p)) return false;
            const next = header[p.length];
            return next === undefined || /[\s,.:#[{>]/.test(next);
          }) ||
          UNUSED_PDF_HEADER_PARTS.some((p) => header.includes(p)) ||
          ((header === ":root" || header.startsWith("@media")) &&
            UNUSED_PDF_BLOCK_MARKERS.some((m) => block.includes(m))) ||
          (header.startsWith("@media") && block.includes("--editorFreeText-editing-cursor:"));
        if (unused) stripped++;
        else out.push(block);
        start = i + 1;
      }
    }
  }
  if (start < code.length) out.push(code.slice(start));
  if (stripped === 0) throw new Error("pdfjs-patches: no unused blocks found in pdf_viewer.css");
  return out.join("");
}

export function pdfjsPatches(): Plugin {
  return {
    name: "pdfjs-patches",
    transform(code, id) {
      const file = id.split("?")[0];
      if (file.endsWith("pdfjs-dist/web/pdf_viewer.css")) {
        return patch(
          stripCssBlocks(code, UNUSED_PDF_CSS),
          [
            // Orchid only renders ink and highlight editors; drop the other
            // three from nested :is() lists before CSS lowering multiplies them.
            [":is(.freeTextEditor, .inkEditor, .stampEditor, .signatureEditor)", ":is(.inkEditor)"],
            [
              ":is(\n      .freeTextEditor,\n      .inkEditor,\n      .stampEditor,\n      .signatureEditor,\n      .commentPopup\n    )",
              ":is(.inkEditor)",
            ],
            ["  --editorFreeText-editing-cursor: text;\n", ""],
          ],
          "pdfjs-patches(css)",
        );
      }
      if (file.endsWith("pdfjs-dist/web/pdf_viewer.mjs")) {
        return patch(code, [
          // WebKit spends a frame budget many times over compiling the autolinker's
          // Unicode set subtractions on first render. Negated classes express the
          // same exclusions. Domain labels also allow the ASCII hyphen.
          [
            String.raw`this.#regex ??= /\b(?:https?:\/\/|mailto:|www\.)(?:[\S--[\p{P}<>]]|\/|[\S--[\[\]]]+[\S--[\p{P}<>]])+|(?=\p{L})[\S--[@\p{Ps}\p{Pe}<>]]{1,64}@([\S--[[\p{P}--\-]<>]]{1,63}(?:\.[\S--[[\p{P}--\-]<>]]{1,63})+)/gv;`,
            String.raw`this.#regex ??= /\b(?:https?:\/\/|mailto:|www\.)(?:[^\s\p{P}<>]|\/|[^\s\[\]]+[^\s\p{P}<>])+|(?=\p{L})[^\s@\p{Ps}\p{Pe}<>]{1,64}@((?:-|[^\s\p{P}<>]){1,63}(?:\.(?:-|[^\s\p{P}<>]){1,63})+)/gu;`,
          ],
          // In a single vertical column the previous first page is usually
          // still first. Verify both edges against live layout before using it.
          [
            "function getVisibleElements({\n  scrollEl,",
            "function getVisibleElements({\n  firstHint = -1,\n  scrollEl,",
          ],
          [
            "      sortByVisibility: true,",
            "      firstHint: this._scrollMode === ScrollMode.VERTICAL && this._spreadMode === SpreadMode.NONE ? (this._location?.pageNumber ?? 0) - 1 : -1,\n      sortByVisibility: true,",
          ],
          [
            "  let firstVisibleElementInd = binarySearchFirstItem(views, horizontal ? isElementNextAfterViewHorizontally : isElementBottomAfterViewTop);\n  if (firstVisibleElementInd > 0 && firstVisibleElementInd < numViews && !horizontal) {",
            `  const sameFirst = firstHint >= 0 && firstHint < numViews &&
    isElementBottomAfterViewTop(views[firstHint]) &&
    (firstHint === 0 || !isElementBottomAfterViewTop(views[firstHint - 1]));
  let firstVisibleElementInd = sameFirst ? firstHint : binarySearchFirstItem(views, horizontal ? isElementNextAfterViewHorizontally : isElementBottomAfterViewTop);
  if (!sameFirst && firstVisibleElementInd > 0 && firstVisibleElementInd < numViews && !horizontal) {`,
          ],
          // Share the pages pdf.js already measured, in visibility order.
          ["location: this._location", "location: this._location, visiblePages"],
          // Half as many pages kept drawn: each is a canvas the size of the
          // page in device pixels (tens of MB). pdf.js's own rule still keeps
          // twice the pages in view, plus one.
          ["const DEFAULT_CACHE_SIZE = 10;", "const DEFAULT_CACHE_SIZE = 5;"],
          // Use the existing second-page lookahead on vertical scroll too.
          // Visible pages retain priority and the canvas cache stays bounded.
          [
            "const preRenderExtra = this._spreadMode !== SpreadMode.NONE && this._scrollMode !== ScrollMode.HORIZONTAL;",
            "const preRenderExtra = this._scrollMode === ScrollMode.VERTICAL || (this._spreadMode !== SpreadMode.NONE && this._scrollMode !== ScrollMode.HORIZONTAL);",
          ],
          // A text layer put back as it was only when it isn't: pdf.js
          // re-appended each one's end marker and rewrote its class at
          // every key up and caret move anywhere (typing in a note beside
          // the PDF), each a DOM change in every drawn page.
          [
            '    const reset = (end, textLayer) => {\n      textLayer.append(end);\n      end.style.width = "";\n      end.style.height = "";\n      textLayer.classList.remove("selecting");\n    };',
            '    const reset = (end, textLayer) => {\n      if (textLayer.lastChild !== end) textLayer.append(end);\n      end.style.width = "";\n      end.style.height = "";\n      if (textLayer.classList.contains("selecting")) textLayer.classList.remove("selecting");\n    };',
          ],
          // The end marker goes beside the line selected in, not inside it: a
          // line of words placed one by one (page.ts) has spans of its own,
          // and a marker among them broke the selection off.
          [
            'const parentTextLayer = anchor.parentElement?.closest(".textLayer");',
            'anchor = anchor.parentElement?.closest(".textLayer span:not(.markedContent)") ?? anchor;\n      const parentTextLayer = anchor.parentElement?.closest(".textLayer");',
          ],
          // The spans measured once, before the sort, not at each comparison
          // (thousands of layout reads a page): the same rects, the same order.
          [
            "static #compareElementPositions(e1, e2) {\n    const rect1 = e1.getBoundingClientRect();\n    const rect2 = e2.getBoundingClientRect();",
            "static #rects = null;\n  static #compareElementPositions(e1, e2) {\n    const rect1 = TextAccessibilityManager.#rects?.get(e1) ?? e1.getBoundingClientRect();\n    const rect2 = TextAccessibilityManager.#rects?.get(e2) ?? e2.getBoundingClientRect();",
          ],
          [
            "this.#textChildren.sort(TextAccessibilityManager.#compareElementPositions);",
            "TextAccessibilityManager.#rects = new Map(this.#textChildren.map((e) => [e, e.getBoundingClientRect()]));\n    this.#textChildren.sort(TextAccessibilityManager.#compareElementPositions);\n    TextAccessibilityManager.#rects = null;",
          ],
          // A page a little over the canvas size limit is drawn whole at the
          // limit, at 60% or more of the screen's pixels. pdf.js drew any page
          // over it at half the limit's sharpness, with the part in view drawn
          // sharp on top, again every few frames of a scroll: it flashed. That
          // is only for a page zoomed in further.
          ["  #computeScale() {", "  #needsDetail = false;\n  #hasDetail = false;\n  #computeScale() {"],
          ["    this.#hasRestrictedScaling = this.#needsRestrictedScaling;", "    this.#hasRestrictedScaling = this.#needsRestrictedScaling;\n    this.#hasDetail = this.#needsDetail;"],
          // Zoomed back out from there, it is drawn again, not left blurry.
          [
            "const onlyCssZoom = this.#hasRestrictedScaling && this.#needsRestrictedScaling;",
            "const onlyCssZoom = this.#hasRestrictedScaling && this.#needsRestrictedScaling && (this.#needsDetail || !this.#hasDetail);",
          ],
          [
            "      if (this.#needsRestrictedScaling && this.enableDetailCanvas) {",
            "      this.#needsDetail = this.#needsRestrictedScaling && outputScale.sx < OutputScale.pixelRatio * 0.6;\n      if (this.#needsDetail && this.enableDetailCanvas) {",
          ],
          [
            "      if (this.#needsRestrictedScaling && this.maxCanvasPixels > 0 && visibleArea) {",
            "      if (this.#needsDetail && this.maxCanvasPixels > 0 && visibleArea) {",
          ],
          ...SHARP_PART,
          // A page's canvas has as many pixels as the page covers on screen.
          // pdf.js works the canvas out from the page's width unrounded, by
          // the pixel ratio (a float), and floors both: at a fractional
          // ratio (a window zoom: 83% is 1.67 on Retina) it came out a few
          // pixels narrower than the page laid out, and the whole page was
          // stretched onto the screen, soft. Here it's the width the page is
          // laid out at (to a multiple that makes whole pixels, as pdf.js's
          // CSS rounds it), times the ratio. Pages drawn smaller to stay
          // under the canvas size limit are left to pdf.js.
          [
            "function floorToDivide(x, div) {",
            "function pixelFraction(x) {\n  for (let q = 1; q <= 8; q++) {\n    const p = Math.round(x * q);\n    if (Math.abs(x * q - p) < 1e-3) return [p, q];\n  }\n  return [x, 1];\n}\nfunction laidOut(x, div) {\n  return Math.floor((calcRound(x) + 1e-3) / div) * div;\n}\nfunction floorToDivide(x, div) {",
          ],
          [
            "    const sfx = approximateFraction(outputScale.sx);\n    const sfy = approximateFraction(outputScale.sy);\n    const canvasWidth = canvas.width = floorToDivide(calcRound(width * outputScale.sx), sfx[0]);\n    const canvasHeight = canvas.height = floorToDivide(calcRound(height * outputScale.sy), sfy[0]);\n    const pageWidth = floorToDivide(calcRound(width), sfx[1]);\n    const pageHeight = floorToDivide(calcRound(height), sfy[1]);",
            "    const exact = !this.#hasRestrictedScaling;\n    const sfx = exact ? pixelFraction(outputScale.sx) : approximateFraction(outputScale.sx);\n    const sfy = exact ? pixelFraction(outputScale.sy) : approximateFraction(outputScale.sy);\n    const pageWidth = exact ? laidOut(width, sfx[1]) : floorToDivide(calcRound(width), sfx[1]);\n    const pageHeight = exact ? laidOut(height, sfy[1]) : floorToDivide(calcRound(height), sfy[1]);\n    const canvasWidth = canvas.width = exact ? Math.round(pageWidth * outputScale.sx) : floorToDivide(calcRound(width * outputScale.sx), sfx[0]);\n    const canvasHeight = canvas.height = exact ? Math.round(pageHeight * outputScale.sy) : floorToDivide(calcRound(height * outputScale.sy), sfy[0]);",
          ],
        ]);
      }
      if (!file.endsWith("pdfjs-dist/build/pdf.mjs")) return;
      code = patch(code, [
        // Where a stroke lets go of the last one's listeners (pdf.js can
        // leave them on, and they then end the new stroke at its first
        // move).
        ["const ac = DrawingEditor.#currentDrawingAC = new AbortController();", "DrawingEditor.#currentDrawingAC?.abort();\n    CurrentPointers.clearPointerIds();\n    const ac = DrawingEditor.#currentDrawingAC = new AbortController();"],
        // Leaving highlight mode cancels an in-progress freehand highlight:
        // pdf.js starts it outside startDrawingSession, so updateMode never
        // ended it (it kept drawing after switching to Select/Draw, leaving
        // an unsaved SVG behind).
        [
          "    this.#updateModeCapability = Promise.withResolvers();\n    this.#currentDrawingSession?.commitOrRemove();",
          "    this.#updateModeCapability = Promise.withResolvers();\n    this.#currentDrawingSession?.commitOrRemove();\n    if (HighlightEditor._currentParent && mode !== AnnotationEditorType.HIGHLIGHT) {\n      HighlightEditor._currentParent.toggleDrawing(true);\n      if (HighlightEditor._currentDrawId !== -1) HighlightEditor._currentParent.drawLayer?.remove(HighlightEditor._currentDrawId);\n      HighlightEditor._cleanup(true);\n    }",
        ],
        // Remove the SVG from drawLayer if mode changed before commit so
        // createAndAddNewEditor returned null.
        [
          "      this._cleanup(true);\n      return editor;",
          "      if (!editor && this._currentDrawId !== -1) parent.drawLayer?.remove(this._currentDrawId);\n      this._cleanup(true);\n      return editor;",
        ],
        // A freehand highlight's outline: drawn, saved, read back, thickened.
        ["class FreeHighlightOutliner extends FreeDrawOutliner {", "class FreeHighlightOutliner extends FreehandOutliner {"],
      ]);
      const spec = relative(dirname(file), outliner).split("\\").join("/");
      return `import { FreehandOutliner } from ${JSON.stringify(spec.startsWith(".") ? spec : `./${spec}`)};\n${code}`;
    },
  };
}
