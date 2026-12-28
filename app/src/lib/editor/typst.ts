// Typst's syntax for the editor, which CodeMirror's languages lack: markup
// (headings, *strong*, _emphasis_, `raw`, <labels>, @references), code after
// `#` and inside {…} and (…), and maths between $…$. A stack of frames
// follows the nesting: a [content] block in code is markup again, and an
// `#expression` in markup is code until the expression (or, for `#let`,
// `#set`, `#show`…, its line) ends.
import { HighlightStyle, LanguageSupport, StreamLanguage, syntaxHighlighting, type StringStream } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";
import { registerCodeHighlight } from "./theme";

type Mode = "markup" | "code" | "math";

interface Frame {
  mode: Mode;
  /** What closes it ("]", "}", ")", "$"); "" for the file and an `#embed`. */
  close: string;
  /** Code after `#` in markup: it ends with its expression or its line. */
  embed?: "expr" | "line";
  /** An embedded expression finished a part: only `.field`, `(…)` or `[…]` go on with it. */
  after?: boolean;
}

interface State {
  stack: Frame[];
  strong: boolean;
  emph: boolean;
  /** The heading level of the line so far, or 0. */
  heading: number;
  /** Open block comments (they nest). */
  comment: number;
  /** The backticks an open raw block ends with. */
  raw: string | null;
  /** The last code token was `.` (a field or method follows) or `let` (a name is defined). */
  last: "." | "let" | null;
}

const KEYWORDS = new Set("let set show import include if else for in while break continue return context and or not as".split(" "));
/** Keywords whose `#` statement runs to the end of the line. */
const STATEMENTS = new Set("let set show import include if for while context return".split(" "));
const ATOMS = new Set(["none", "auto", "true", "false"]);

const top = (s: State) => s.stack[s.stack.length - 1];

/** A part of an embedded expression ended: see whether more of it follows. */
function ended(s: State) {
  const f = top(s);
  if (f.embed === "expr") f.after = true;
}

function pop(s: State) {
  if (s.stack.length > 1) s.stack.pop();
}

/** The frame on top closed: back to the one it was opened in. */
function close(s: State) {
  pop(s);
  ended(s);
}

function openMath(stream: StringStream, s: State): string {
  stream.next();
  s.stack.push({ mode: "math", close: "$" });
  return "meta";
}

function escape(stream: StringStream): string {
  stream.match(/^\\(u\{[0-9a-fA-F]+\}|.)?/);
  return "escape";
}

function blockComment(stream: StringStream, s: State): string {
  while (!stream.eol()) {
    if (stream.match("/*")) s.comment++;
    else if (stream.match("*/")) {
      if (--s.comment === 0) break;
    } else stream.next();
  }
  return "comment";
}

function rawBlock(stream: StringStream, s: State): string {
  const fence = s.raw!;
  if (stream.match(fence)) s.raw = null;
  else while (!stream.eol() && !stream.match(fence, false)) stream.next();
  return "monospace";
}

function string(stream: StringStream): string {
  stream.next();
  let escaped = false;
  while (!stream.eol()) {
    const ch = stream.next();
    if (ch === '"' && !escaped) break;
    escaped = !escaped && ch === "\\";
  }
  return "string";
}

/** A comment, as code, markup and maths all have them. */
function comment(stream: StringStream, s: State): string | null {
  if (stream.match("//")) {
    stream.skipToEnd();
    return "comment";
  }
  if (stream.match("/*")) {
    s.comment = 1;
    return blockComment(stream, s);
  }
  return null;
}

function code(stream: StringStream, s: State): string | null {
  const f = top(s);
  if (stream.eatSpace()) {
    // `#name` then a space ends the expression.
    if (f.embed === "expr") pop(s);
    return null;
  }
  const remark = comment(stream, s);
  if (remark) return remark;
  const last = s.last;
  s.last = null;
  const ch = stream.peek()!;
  if (ch === '"') {
    ended(s);
    return string(stream);
  }
  if (stream.match(/^\d+(\.\d+)?(e[+-]?\d+)?(pt|mm|cm|in|em|fr|deg|rad|%)?/)) {
    ended(s);
    return "number";
  }
  const word = stream.match(/^[A-Za-z_][\w-]*/) as RegExpMatchArray | null;
  if (word) {
    const name = word[0];
    if (last !== "." && KEYWORDS.has(name)) {
      if (f.embed && STATEMENTS.has(name)) f.embed = "line";
      if (name === "let") s.last = "let";
      return "keyword";
    }
    ended(s);
    if (ATOMS.has(name)) return "atom";
    if (last === "let") return "variableName.definition";
    if (stream.match(/^\s*[([]/, false)) return "variableName.function";
    if (last === ".") return "propertyName";
    if (stream.match(/^\s*:(?!:)/, false) && f.close === ")") return "propertyName";
    return "variableName";
  }
  if (ch === "(" || ch === "{") {
    stream.next();
    s.stack.push({ mode: "code", close: ch === "(" ? ")" : "}" });
    return "bracket";
  }
  if (ch === "[") {
    stream.next();
    s.stack.push({ mode: "markup", close: "]" });
    return "bracket";
  }
  if (ch === ")" || ch === "}" || ch === "]") {
    stream.next();
    if (f.close === ch) close(s);
    return "bracket";
  }
  if (ch === "$") return openMath(stream, s);
  if (stream.match(/^<[\w\-.:]+>/)) return "labelName";
  if (stream.match(".")) {
    s.last = ".";
    return "operator";
  }
  if (stream.match(/^(=>|==|!=|<=|>=|\+=|-=|\*=|\/=|\.\.|[-+*/=<>!])/)) return "operator";
  stream.next();
  return "punctuation";
}

/** `#` starts code in markup or maths when an expression follows it. */
function embed(stream: StringStream, s: State): boolean {
  if (!stream.match(/^#(?=[A-Za-z_({["])/)) return false;
  s.stack.push({ mode: "code", close: "", embed: "expr" });
  return true;
}

/** Markup's token: `base`, inside the heading, strong or emphasis it's in. */
function style(s: State, base: string | null): string | null {
  if (s.heading) return `heading${s.heading}`;
  let out = base ?? "";
  if (s.strong) out += " strong";
  if (s.emph) out += " emphasis";
  return out.trim() || null;
}

function markup(stream: StringStream, s: State): string | null {
  const f = top(s);
  if (stream.sol()) {
    const heading = stream.match(/^\s*(=+)(?=\s|$)/) as RegExpMatchArray | null;
    if (heading) {
      s.heading = Math.min(heading[1].length, 6);
      return `heading${s.heading}`;
    }
    if (stream.match(/^\s*([-+]|\/(?= ))(?=\s|$)/)) return "keyword";
  }
  if (stream.match(/^https?:\/\/[^\s<>\])]*/)) return style(s, "link");
  const remark = comment(stream, s);
  if (remark) return remark;
  const ch = stream.peek()!;
  if (ch === "\\") return escape(stream);
  if (ch === "`") {
    const fence = stream.match(/^`{3,}/) as RegExpMatchArray | null;
    if (fence) {
      stream.match(/^[\w-]*/);
      s.raw = fence[0];
      return "monospace";
    }
    stream.next();
    while (!stream.eol() && stream.next() !== "`");
    return "monospace";
  }
  if (ch === "$") return openMath(stream, s);
  if (embed(stream, s)) return "meta";
  if (stream.match(/^<[\w\-.:]+>/)) return "labelName";
  if (stream.match(/^@[\w\-.:]*\w/)) return "labelName";
  if (ch === "*") {
    stream.next();
    s.strong = !s.strong;
    return style(s, "strong");
  }
  if (ch === "_") {
    // Inside a word (snake_case) it's only an underscore.
    const before = stream.string.charAt(stream.pos - 1);
    stream.next();
    if (/\w/.test(before) && /\w/.test(stream.peek() ?? "")) return style(s, null);
    s.emph = !s.emph;
    return style(s, "emphasis");
  }
  if (ch === "[") {
    stream.next();
    s.stack.push({ mode: "markup", close: "]" });
    return style(s, null);
  }
  if (ch === "]" && f.close === "]") {
    stream.next();
    close(s);
    return "bracket";
  }
  // Plain text, up to anything above (an `h` only where a link starts).
  if (!stream.match(/^(?:[^\\`$#<@*_[\]/h]|h(?!ttps?:\/\/))+/)) stream.next();
  return style(s, null);
}

function math(stream: StringStream, s: State): string | null {
  if (stream.eatSpace()) return null;
  const remark = comment(stream, s);
  if (remark) return remark;
  const ch = stream.peek()!;
  if (ch === "$") {
    stream.next();
    close(s);
    return "meta";
  }
  if (ch === "\\") return escape(stream);
  if (ch === '"') return string(stream);
  if (embed(stream, s)) return "meta";
  if (stream.match(/^[A-Za-z][A-Za-z.]+/)) return "variableName.function";
  if (stream.match(/^\d+(\.\d+)?/)) return "number";
  stream.next();
  return "string.special";
}

const parser = StreamLanguage.define<State>({
  name: "typst",
  startState: () => ({ stack: [{ mode: "markup", close: "" }], strong: false, emph: false, heading: 0, comment: 0, raw: null, last: null }),
  copyState: (s) => ({ ...s, stack: s.stack.map((f) => ({ ...f })) }),
  blankLine: (s) => {
    s.strong = s.emph = false;
  },
  token(stream, s) {
    if (stream.sol()) {
      s.heading = 0;
      // An embedded expression, or a `#let` line, ends with its line.
      while (top(s).embed) pop(s);
    }
    if (s.comment) return blockComment(stream, s);
    if (s.raw) return rawBlock(stream, s);
    let f = top(s);
    // An embedded expression goes on only with `.field`, `(…)` or `[…]`.
    if (f.embed === "expr" && f.after) {
      if (stream.match(/^(\.(?=[A-Za-z_])|[([])/, false)) f.after = false;
      else {
        pop(s);
        f = top(s);
      }
    }
    if (f.mode === "code") return code(stream, s);
    if (f.mode === "math") return math(stream, s);
    return markup(stream, s);
  },
  languageData: {
    commentTokens: { line: "//", block: { open: "/*", close: "*/" } },
    closeBrackets: { brackets: ["(", "[", "{", '"', "$"] },
  },
});

/** Markup as Typst shows it: headings in their level's colour, strong bold,
 *  emphasis slanted; labels and references as code meta. */
const markupHighlight = HighlightStyle.define(
  [
    ...([t.heading1, t.heading2, t.heading3, t.heading4, t.heading5, t.heading6] as const).map((tag, i) => ({ tag, color: `var(--h${i + 1})`, fontWeight: "var(--heading-weight)" })),
    { tag: t.strong, fontWeight: "700", color: "var(--md-bold)" },
    { tag: t.emphasis, fontStyle: "italic", color: "var(--md-italic)" },
    { tag: t.link, color: "var(--code-string)", textDecoration: "underline" },
    { tag: t.labelName, color: "var(--code-meta)" },
    { tag: t.monospace, color: "var(--code-string)" },
    { tag: t.definition(t.variableName), color: "var(--code-function)" },
  ],
  { scope: parser },
);

registerCodeHighlight("Typst", markupHighlight);

export function typst(): LanguageSupport {
  return new LanguageSupport(parser, syntaxHighlighting(markupHighlight));
}
