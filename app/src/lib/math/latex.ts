// What LaTeX and MathJax read and Temml doesn't, written so that it does.

/** `{…}`, with braces in it up to three deep. */
const BRACES = String.raw`\{(?:\\[^]|[^{}\\]|\{(?:\\[^]|[^{}\\]|\{(?:\\[^]|[^{}\\])*\})*\})*\}`;
const ACCENTS = "acute|bar|breve|check|d{1,4}ot|grave|hat|mathring|overline|overrightarrow|tilde|underline|vec|wide(?:check|hat|tilde)";
const WITH_ARGUMENTS = `(?:${ACCENTS}|bm|bold|boldsymbol|[dt]?binom|[dt]?frac|hbox|math(?:bb|bf|bin|cal|frak|it|op|ord|rel|rm|scr|sf|tt)|mbox|operatorname\\*?|overset|pmb|sqrt|stackrel|text(?:bf|it|normal|rm|sf|tt|up)?|underset)(?![a-zA-Z])`;
/** Operators named by their letters. Any other sign goes after `_` as it is. */
const OPERATORS = "(?:arc(?:cos|sin|tan)|arg|cosh?|coth?|csc|deg|det|dim|exp|gcd|hom|inf|ker|lg|lim|ln|log|max|min|Pr|sec|sinh?|sup|tanh?)(?![a-zA-Z])";
/** A `_`, `^` or accent straight before a command. */
const BEFORE_COMMAND = new RegExp(String.raw`(?:(?<!\\)[_^]|\\(?:${ACCENTS})(?![a-zA-Z]))\s*(?=\\[a-zA-Z])`, "g");
/** One sign or command, which an accent, root or fraction takes without braces. */
const SIGN = String.raw`\s*(?:\\[a-zA-Z]+|[^\\{}\s&$#%^_~])`;
const COMMAND = new RegExp(String.raw`\\(?:${WITH_ARGUMENTS}\s*(?:\[[^\]]*\]\s*)?${BRACES}(?:${BRACES})*|(?:(?:${ACCENTS}|sqrt)(?![a-zA-Z])|[dt]?frac(?![a-zA-Z])${SIGN})${SIGN}|${OPERATORS})`, "y");

/** Puts an operator after `_`, `^` or an accent, or a command with its arguments, in the braces
 *  that LaTeX does without: `\lambda_\min`, `\bar \mathbf{B}`. */
function braceCommands(tex: string): string {
  // The last first: what an accent is over may be one itself.
  for (const m of [...tex.matchAll(BEFORE_COMMAND)].reverse()) {
    const from = m.index + m[0].length;
    COMMAND.lastIndex = from;
    const command = COMMAND.exec(tex)?.[0];
    if (command) tex = `${tex.slice(0, from)}{${command}}${tex.slice(from + command.length)}`;
  }
  return tex;
}

const COLUMNS = new RegExp(String.raw`(\\begin\{array\}\s*(?:\[\w\]\s*)?)(${BRACES})`, "g");
/** What stands between an array's columns, or before or after each cell. */
const BETWEEN_COLUMNS = new RegExp(String.raw`[@!<>]\s*${BRACES}`, "g");
/** `*{3}{c}` is `ccc`. */
const REPEATED = new RegExp(String.raw`\*\s*(?:\{\s*(\d{1,2})\s*\}|(\d))\s*(${BRACES}|[a-zA-Z|])`, "g");
/** Text with a `%` in it, on one line. As a comment, it would take the brace that ends the text. */
const TEXT_WITH_PERCENT = /\\(?:text(?:bf|it|md|normal|rm|sf|tt|up)?|mbox|hbox)\s*\{(?:\\.|[^{}\\\n])*%(?:\\.|[^{}\\\n])*\}/g;
const WIDTHS = new RegExp(String.raw`[pmb]\s*${BRACES}`, "g");

const repeatColumns = (_: string, braced: string | undefined, bare: string | undefined, columns: string) =>
  columns.replace(/^\{([^]*)\}$/, "$1").repeat(Number(braced ?? bare));

/** `tex` as Temml reads it. */
export function forTemml(tex: string): string {
  if (!tex.includes("\\")) return tex;
  let out = braceCommands(tex);
  if (out.includes("%")) out = out.replace(TEXT_WITH_PERCENT, (text) => text.replace(/\\.|%/g, (sign) => (sign === "%" ? "\\%" : sign)));
  if (out.includes("\\begin{")) {
    out = out
      .replace(COLUMNS, (_, begin: string, columns: string) => begin + columns.replace(REPEATED, repeatColumns).replace(BETWEEN_COLUMNS, "").replace(WIDTHS, "l"))
      .replace(/\\(begin|end)\{flalign(\*?)\}/g, "\\$1{align$2}")
      // `a &=& b`: the sign is in a column of its own.
      .replace(/\\begin\{eqnarray(\*?)\}([^]*?)\\end\{eqnarray\1\}/g, (_, star: string, rows: string) =>
        `\\begin{align${star}}${rows.replace(/(?<!\\)&([^&\\]*(?:\\(?!\\)[^&\\]*)*)(?<!\\)&/g, "&$1")}\\end{align${star}}`);
  }
  // The dots Temml has in text.
  return out.includes("dots") ? out.replace(/\\text\{[^{}]*\}/g, (text) => text.replace(/\\dots(?![a-zA-Z])/g, "\\ldots")) : out;
}
