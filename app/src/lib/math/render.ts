import { BoundedMap } from "../boundedMap";
import { lazy } from "../lazy";
import { errorLabel, errorOnLine, PLAIN_ERROR } from "../renderError";
import { splitGiven, takeDefinitions } from "./definitions";
import { forTemml } from "./latex";

type Temml = typeof import("temml").default & { takeDiagrams: typeof import("./diagram").takeDiagrams };

const temml = lazy(async (): Promise<Temml> => {
  const [m, { takeDiagrams }] = await Promise.all([import("temml"), import("./diagram"), import("temml/dist/Temml-Latin-Modern.css")]);
  return { ...m.default, takeDiagrams };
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
  "\\*": "",
  "\\ensuremath": "#1",
  "\\mathrsfs": "\\mathscr",
  "\\mathsection": "\\S",
  "\\normalfont": "",
  "\\linebreak": "",
  "\\hole": "",
};

/** The TeX each element was last asked to show. */
const wanted = new WeakMap<HTMLElement, string>();

/** Typesets TeX into MathML with Temml. The library, its stylesheet and the
 *  Latin Modern Math font load with the first formula, not at startup: that
 *  formula shows its source until they arrive, and every later one renders at
 *  once. TeX that Temml can't typeset shows as its source, in red,
 *  display maths with what is wrong after it. `tex` can start with the
 *  definitions of its commands (see `withDefinitions`). */
export function renderMath(tex: string, target: HTMLElement, display: boolean): void {
  wanted.set(target, tex);
  if (temml.value) return typeset(temml.value, tex, target, display);
  target.textContent = splitGiven(tex).tex;
  temml.load().then(
    // Skipped if a newer call has since asked the element for other TeX.
    (t) => wanted.get(target) === tex && typeset(t, tex, target, display),
    (error: unknown) => console.error("Math can't render: Temml failed to load.", error),
  );
}

/** What Temml said, without where it is in the formula (its line is given
 *  instead) and in words where it names its parser's marks. */
function wrong(tex: string, error: unknown): string {
  const { message = "", position } = error as { message?: string; position?: number };
  const said = /^\s*(.+?) at (?:end of input|position \d+)(?::|$)/s.exec(message)?.[1];
  if (!said) return PLAIN_ERROR;
  const line = position === undefined ? null : tex.slice(0, position).split("\n").length;
  const words = said
    .replace(/^Unexpected end of input in a macro argument, expected /, "Missing ")
    .replace(/^Expected 'EOF', got /, "Unexpected ")
    .replace(/^Expected (.+), got 'EOF'$/, "Missing $1")
    .replace(/^Expected group (?:after|as argument to) /, "Nothing after ")
    .replace(/^Unsupported function name: /, "Unknown command ")
    .replace(/^Expected & or .+ or \\end$/, "Missing \\end");
  return errorOnLine(tex, line, words);
}

function typeset(t: Temml, given: string, target: HTMLElement, display: boolean) {
  const key = `${display ? "$$" : "$"}${given}`;
  const done = typesetCache.get(key);
  if (done) return target.replaceChildren(done.cloneNode(true));
  const { tex, macros } = splitGiven(given);
  try {
    const own = takeDefinitions(tex, macros);
    const draw = (part: string, to: HTMLElement, displayMode = false) => t.render(part, to, { displayMode, throwOnError: true, macros: { ...COMPAT_MACROS, ...macros } });
    const diagrams = own.includes("\\xymatrix") ? t.takeDiagrams(own, draw) : null;
    draw(forTemml(diagrams?.tex ?? own), target, display);
    diagrams?.put(target);
  } catch (e) {
    // A ParseError, or anything else Temml throws (a TypeError for `x^`,
    // say), rather than breaking the view that holds the formula.
    const span = document.createElement("span");
    span.className = "temml-error"; // red, in app.css
    span.textContent = tex;
    const reason = wrong(tex, e);
    if (display) target.replaceChildren(span, errorLabel(reason));
    else {
      span.title = reason;
      target.replaceChildren(span);
    }
  }
  const range = document.createRange();
  range.selectNodeContents(target);
  typesetCache.set(key, range.cloneContents());
}
