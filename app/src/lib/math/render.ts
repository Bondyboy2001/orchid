import { BoundedMap } from "../boundedMap";
import { lazy } from "../lazy";
import { errorLabel } from "../renderError";

type Temml = typeof import("temml").default;

const temml = lazy(async () => {
  const [m] = await Promise.all([import("temml"), import("temml/dist/Temml-Latin-Modern.css")]);
  return m.default;
});

/** Resolves once Temml and its stylesheet have loaded, loading them if need be. */
export const mathReady = (): Promise<void> => temml.load().then(() => undefined);

/** Each formula's MathML, by display mode and TeX: a note's widget typesets
 *  again whenever it is redrawn (scrolled into view, a tab switch, the cursor
 *  leaving it), and a copilot reply on every re-render. Sized above the
 *  formula count of long math articles (700+ formulas) to avoid cache thrash. */
const typesetCache = new BoundedMap<string, DocumentFragment>(2000);

/** Standard LaTeX / MathJax / LaTeXML macros that Temml 0.14 doesn't alias by default. */
const COMPAT_MACROS: Record<string, string> = {
  "\\mbox": "\\text",
  "\\hdots": "\\ldots",
  "\\NVar": "#1",
  "\\mathbbmss": "\\mathbb",
};

/** The TeX each element was last asked to show. */
const wanted = new WeakMap<HTMLElement, string>();

/** Typesets TeX into MathML with Temml. The library, its stylesheet and the
 *  Latin Modern Math font load with the first formula, not at startup: that
 *  formula shows its source until they arrive, and every later one renders at
 *  once. TeX that Temml can't typeset shows as its source, in red (no
 *  error message), display maths with an Error label after it. */
export function renderMath(tex: string, target: HTMLElement, display: boolean): void {
  wanted.set(target, tex);
  if (temml.value) return typeset(temml.value, tex, target, display);
  target.textContent = tex;
  temml.load().then(
    // Skipped if a newer call has since asked the element for other TeX.
    (t) => wanted.get(target) === tex && typeset(t, tex, target, display),
    (error: unknown) => console.error("Math can't render: Temml failed to load.", error),
  );
}

function typeset(t: Temml, tex: string, target: HTMLElement, display: boolean) {
  const key = `${display ? "$$" : "$"}${tex}`;
  const done = typesetCache.get(key);
  if (done) return target.replaceChildren(done.cloneNode(true));
  try {
    t.render(tex, target, { displayMode: display, throwOnError: true, macros: { ...COMPAT_MACROS } });
  } catch {
    // A ParseError, or anything else Temml throws (a TypeError for `x^`,
    // say), rather than breaking the view that holds the formula.
    const span = document.createElement("span");
    span.className = "temml-error"; // red, in app.css
    span.textContent = tex;
    if (display) target.replaceChildren(span, errorLabel());
    else target.replaceChildren(span);
  }
  const range = document.createRange();
  range.selectNodeContents(target);
  typesetCache.set(key, range.cloneContents());
}
