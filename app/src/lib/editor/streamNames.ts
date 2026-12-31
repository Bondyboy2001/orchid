// CodeMirror's older language modes read a line word by word and leave names
// uncoloured. This gives them what their spelling and what's round them tell:
// a name before `(` is a function, a CamelCase one a type, an ALL_CAPS one a
// constant, so they're coloured as Cursor colours them (theme.ts).
import { StreamLanguage, type StreamParser } from "@codemirror/language";

/** Another style for a mode's own: fixed, or by the word that has it. */
type Restyle = string | null | ((word: string) => string | null);

export interface StreamNames {
  /** How a call looks: `f(x)` unless given; `(f x)` in Lisps; `f x`, which
   *  can't be told from two names, is none. */
  calls?: "lisp" | "none";
  /** CamelCase names are types; `constructors`: before a `(` too. */
  types?: boolean | "constructors";
  /** ALL_CAPS names aren't constants: all of a language's may be. */
  noConstants?: boolean;
  /** Lower-case built-in types are keywords: `int`, `void`. */
  primitives?: boolean;
  /** `$name` is a variable, coloured as one. */
  sigils?: boolean;
  /** The mode's own styles changed. */
  styles?: Record<string, Restyle>;
}

const NAME = /^[\p{L}_][\p{L}\p{N}_.]*[?!]?$/u;
const LISP_NAME = /^[^\s()[\]{}"'`,;#:\d][^\s()[\]{}"'`,;]*$/;
const TYPE = /^[A-Z][A-Za-z0-9]*[a-z][A-Za-z0-9]*$/;
const CONSTANT = /^[A-Z][A-Z0-9_]+$/;
/** Styles that say no more than "a name". */
const PLAIN = new Set(["variable", "variableName", "variableName.definition", "propertyName", "property", "def"]);

export function namedStream<State>(language: StreamLanguage<State>, options: StreamNames): StreamLanguage<State> {
  const parser = (language as unknown as { streamParser: StreamParser<State> }).streamParser;
  const { calls, types, noConstants, primitives, sigils, styles } = options;
  return StreamLanguage.define<State>({
    ...parser,
    token(stream, state) {
      let style = parser.token(stream, state);
      const word = stream.current();
      if (style && styles && Object.hasOwn(styles, style)) {
        const restyle = styles[style];
        style = typeof restyle === "function" ? restyle(word) : restyle;
      }
      if (primitives && style?.startsWith("type")) return /^[a-z]\w*$/.test(word) ? "keyword" : style;
      if (style && !PLAIN.has(style)) return style;
      if (sigils && word.length > 1 && word.startsWith("$")) return "typeName";
      if (calls === "lisp") {
        return LISP_NAME.test(word) && stream.string[stream.start - 1] === "(" ? "variableName.function" : style;
      }
      if (!NAME.test(word)) return style;
      if (word === "self") return "self";
      const called = calls !== "none" && /^\s?\(/.test(stream.string.slice(stream.pos, stream.pos + 2));
      if (types && TYPE.test(word) && (!called || types === "constructors")) return "typeName";
      if (called) return "variableName.function";
      return !noConstants && CONSTANT.test(word) ? "typeName" : style;
    },
  });
}
