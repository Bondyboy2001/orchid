// The languages code is coloured in: CodeMirror's, and Typst, Lean, Zig and
// Stan, which it lacks (`typst.ts`, `lean.ts`). Each loads when first used.
import { LRLanguage, LanguageDescription, LanguageSupport, StreamLanguage } from "@codemirror/language";
import { languages as known } from "@codemirror/language-data";
import { styleTags, tags as t } from "@lezer/highlight";
import { namedStream, type StreamNames } from "./streamNames";

const FUNCTION = "variableName.function";
const cLike: StreamNames = { types: true, primitives: true, styles: { meta: "keyword" } };
const lisp: StreamNames = { calls: "lisp" };
const verilog: StreamNames = { calls: "none", styles: { meta: (word) => (/\w/.test(word) ? "meta" : "operator") } };
/** `$name`, but not the `name` of `name=…`. */
const shellName = (word: string) => (word.startsWith("$") ? "typeName" : null);
/** Scheme's own forms are keywords, its own procedures functions. */
const schemeName = (word: string) => (/^(?:define|lambda|let|if|cond|case|set!|begin)/.test(word) ? "keyword" : FUNCTION);
/** What names look like in the languages read word by word (streamNames.ts);
 *  one not here has its calls and constants coloured. */
const STREAMED: Record<string, StreamNames> = {
  "C#": { ...cLike, styles: {} },
  Kotlin: { types: "constructors", primitives: true, styles: { meta: "typeName" } },
  Scala: { types: true },
  Dart: { types: true, primitives: true, styles: { "variableName.standard": (word) => (word === "void" ? "keyword" : FUNCTION) } },
  D: { types: true, primitives: true, styles: { "variableName.standard": "keyword" } },
  Groovy: { types: true, primitives: true },
  "Objective-C": cLike,
  "Objective-C++": cLike,
  Swift: { types: true },
  Haxe: { types: true },
  Crystal: { types: "constructors", styles: { tag: "typeName", tagName: "typeName" } },
  Ruby: { types: "constructors", styles: { def: FUNCTION, "variableName.definition": FUNCTION, tag: "typeName", tagName: "typeName", property: FUNCTION, propertyName: FUNCTION } },
  Julia: { types: true, styles: { def: FUNCTION, "variableName.definition": FUNCTION } },
  ProtoBuf: { types: true },
  "VB.NET": { noConstants: true },
  CMake: { calls: "none", noConstants: true, styles: { def: "keyword", "variableName.definition": "keyword" } },
  Cobol: { noConstants: true },
  SAS: { noConstants: true },
  VHDL: { calls: "none", noConstants: true },
  Verilog: verilog,
  SystemVerilog: verilog,
  Haskell: { calls: "none", styles: { meta: null } },
  Elm: { calls: "none", styles: { def: FUNCTION, "variableName.definition": FUNCTION, builtin: "punctuation", "variableName.standard": "punctuation" } },
  OCaml: { calls: "none" },
  "F#": { calls: "none" },
  Erlang: { styles: { tag: FUNCTION, tagName: FUNCTION, attribute: "keyword", attributeName: "keyword" } },
  Scheme: { calls: "none", styles: { builtin: schemeName, "variableName.standard": schemeName } },
  "Common Lisp": { ...lisp, styles: { atom: (word) => (word.startsWith(":") ? null : "atom") } },
  Clojure: lisp,
  ClojureScript: lisp,
  Mathematica: { styles: { keyword: FUNCTION } },
  Cypher: { styles: { atom: null } },
  SPARQL: { styles: { "variableName.local": "typeName", atom: (word) => (word.startsWith("<") ? "typeName" : "keyword") } },
  Turtle: { styles: { "variableName.special": "keyword", keyword: "typeName", meta: null } },
  Perl: { sigils: true, styles: { meta: null } },
  PowerShell: { sigils: true },
  Puppet: { sigils: true, styles: { tag: "typeName", tagName: "typeName" } },
  Shell: { styles: { def: shellName, "variableName.definition": shellName, attribute: "string", attributeName: "string", meta: "comment" } },
  "Properties files": { calls: "none", noConstants: true, styles: { def: "keyword", "variableName.definition": "keyword", quote: "string", header: "typeName", heading: "typeName" } },
  TOML: { calls: "none", noConstants: true, styles: { property: null, propertyName: null } },
  Pug: { styles: { string: (word) => (/^["'`]/.test(word) ? "string" : null), meta: null, builtin: "attributeName", "variableName.standard": "attributeName" } },
  Stylus: { styles: { property: "attributeName", propertyName: "attributeName", meta: "attributeName" } },
  LaTeX: { calls: "none", noConstants: true, styles: { tag: FUNCTION, tagName: FUNCTION, atom: null } },
  sTeX: { calls: "none", noConstants: true, styles: { tag: FUNCTION, tagName: FUNCTION, atom: null } },
};

/** Grammars whose tags are changed so theme.ts colours them as Cursor does:
 *  parameters plain, a decorator's name with its `@`, a class's base as a
 *  type, a Python field plain, a script's variables but not the object whose
 *  field is read, a data file's keys as tags are, CSS properties as
 *  attributes are. */
const script = {
  "VariableName VariableDefinition": t.special(t.variableName),
  "MemberExpression/VariableName": t.variableName,
  PropertyDefinition: t.punctuation,
  "ParamList/VariableDefinition": t.local(t.variableName),
  "NewExpression/VariableName": t.function(t.variableName),
  "ClassDeclaration/VariableName": t.className,
};
const cFamily = { PrimitiveType: t.keyword, "PreprocDirectiveName #include #ifdef #ifndef #if #define #else #endif #elif": t.keyword, "< >": t.punctuation };
const css = { PropertyName: t.attributeName };
const RETAGGED: Record<string, Parameters<typeof styleTags>[0]> = {
  Python: {
    "ParamList/VariableName": t.local(t.variableName),
    "Decorator/VariableName Decorator/PropertyName": t.function(t.variableName),
    "ClassDefinition/ArgList/VariableName": t.className,
    PropertyName: t.punctuation,
    from: t.moduleKeyword,
    '"*" "**"': t.punctuation,
  },
  JavaScript: script, TypeScript: script, JSX: script, TSX: script,
  C: cFamily, "C++": cFamily,
  Java: {
    PrimitiveType: t.keyword,
    "MethodDeclaration/Definition": t.function(t.variableName),
    "ClassDeclaration/Definition InterfaceDeclaration/Definition EnumDeclaration/Definition": t.className,
  },
  Go: { FieldName: t.punctuation, "CallExpr/SelectorExpr/FieldName": t.function(t.propertyName) },
  PHP: { "NamespaceUseDeclaration/Name QualifiedName/Name BaseClause/Name NewExpression/Name": t.className },
  WebAssembly: { Identifier: t.function(t.variableName) },
  JSON: { PropertyName: t.tagName },
  YAML: { "Key/Literal Key/QuotedLiteral": t.tagName, "Literal BlockLiteralContent": t.string },
  CSS: css, SCSS: css, LESS: css, Sass: css,
};

type Loaded = Promise<LanguageSupport>;

const retag = (support: LanguageSupport, name: string) => {
  const tags = RETAGGED[name];
  const { language } = support;
  return tags && language instanceof LRLanguage ? new LanguageSupport(language.configure({ props: [styleTags(tags)] }), support.support) : support;
};

const loadKnown = async (name: string): Loaded => retag(await known.find((desc) => desc.name === name)!.load(), name);

/** HTML with its styles and scripts coloured as their own files are. */
async function page(): Loaded {
  const [{ html }, css, js] = await Promise.all([import("@codemirror/lang-html"), loadKnown("CSS"), loadKnown("JavaScript")]);
  const styles = (css.language as LRLanguage).parser;
  return html({
    nestedLanguages: [
      { tag: "style", attrs: (attrs) => !attrs.lang || attrs.lang === "css", parser: styles },
      { tag: "script", attrs: (attrs) => !attrs.lang && (!attrs.type || /^(?:module|(?:text|application)\/(?:x-)?(?:java|ecma)script)$/i.test(attrs.type)), parser: js.language.parser },
    ],
    nestedAttributes: [{ name: "style", parser: styles.configure({ top: "Styles" }) }],
  });
}

function coloured(desc: LanguageDescription): LanguageDescription {
  return LanguageDescription.of({
    name: desc.name,
    alias: desc.alias,
    extensions: desc.extensions,
    filename: desc.filename,
    load: async () => {
      const support = await (desc.name === "HTML" ? page() : desc.load());
      const { language } = support;
      if (language instanceof StreamLanguage) return new LanguageSupport(namedStream(language, STREAMED[desc.name] ?? {}), support.support);
      return retag(support, desc.name);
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
  // Before CodeMirror's own: the same grammar, tagged anew (`rust.ts`).
  LanguageDescription.of({ name: "Rust", extensions: ["rs"], load: () => import("./rust").then((m) => m.rust()) }),
  ...known.map(coloured),
  LanguageDescription.of({
    name: "Zig",
    extensions: ["zig", "zon"],
    load: () => import("./clikeModes").then((modes) => new LanguageSupport(namedStream(modes.zig(), { types: true, primitives: true }))),
  }),
  LanguageDescription.of({
    name: "Stan",
    extensions: ["stan"],
    load: () => import("./clikeModes").then((modes) => new LanguageSupport(modes.stan())),
  }),
  LanguageDescription.of({ name: "Lean", alias: ["lean4"], extensions: ["lean"], load: () => import("./lean").then((m) => m.lean()) }),
  LanguageDescription.of({ name: "Typst", alias: ["typ"], extensions: ["typ"], load: () => import("./typst").then((m) => m.typst()) }),
];
