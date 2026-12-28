// The languages code is coloured in: CodeMirror's, and Typst, Lean, Zig and
// Stan, which it lacks (`typst.ts`, `lean.ts`). Each loads when first used.
import { HighlightStyle, LanguageDescription, LanguageSupport, StreamLanguage, syntaxHighlighting } from "@codemirror/language";
import { languages as known } from "@codemirror/language-data";
import { tags as t } from "@lezer/highlight";
import { registerCodeHighlight } from "./theme";

/** Legacy modes whose `variableName.definition` marks only declarations
 *  (functions, classes, structs, commands), never local variables or params. */
const DEF_HIGHLIGHT_LANGS = new Set(["Ruby", "Julia", "C#", "CMake"]);

function withDefHighlight(desc: LanguageDescription): LanguageDescription {
  if (!DEF_HIGHLIGHT_LANGS.has(desc.name)) return desc;
  return LanguageDescription.of({
    name: desc.name,
    alias: desc.alias,
    extensions: desc.extensions,
    filename: desc.filename,
    load: async () => {
      const support = await desc.load();
      const style = HighlightStyle.define(
        [{ tag: t.definition(t.variableName), color: "var(--code-function)" }],
        { scope: support.language },
      );
      registerCodeHighlight(desc.name, style);
      return new LanguageSupport(support.language, [support.support, syntaxHighlighting(style)]);
    },
  });
}

export const languages = [
  // Before CodeMirror's own, whose Mathematica and Objective-C also claim .m.
  LanguageDescription.of({
    name: "Octave",
    alias: ["matlab"],
    extensions: ["m"],
    load: () =>
      import("@codemirror/legacy-modes/mode/octave").then(
        (mode) => new LanguageSupport(StreamLanguage.define(mode.octave)),
      ),
  }),
  // Before CodeMirror's own: the same grammar, with macro variables
  // styled too (`rust.ts`).
  LanguageDescription.of({ name: "Rust", extensions: ["rs"], load: () => import("./rust").then((m) => m.rust()) }),
  ...known.map(withDefHighlight),
  LanguageDescription.of({
    name: "Zig",
    extensions: ["zig", "zon"],
    load: () => import("./clikeModes").then((modes) => new LanguageSupport(modes.zig())),
  }),
  LanguageDescription.of({
    name: "Stan",
    extensions: ["stan"],
    load: () => import("./clikeModes").then((modes) => new LanguageSupport(modes.stan())),
  }),
  LanguageDescription.of({ name: "Lean", alias: ["lean4"], extensions: ["lean"], load: () => import("./lean").then((m) => m.lean()) }),
  LanguageDescription.of({ name: "Typst", alias: ["typ"], extensions: ["typ"], load: () => import("./typst").then((m) => m.typst()) }),
];
