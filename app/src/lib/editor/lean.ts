// Lean 4 for the editor, which CodeMirror's languages lack: its syntax
// (comments that nest, `/-- docs -/`, commands, tactics, `#eval`, `@[attr]`,
// the name a `def`/`theorem` defines) and Lean's Unicode input, as its own
// editors have it: `\to` becomes `→`, `\a` `α`, `\N` `ℕ`, using Lean's table
// (`leanAbbreviations.json`, from vscode-lean4).
import { HighlightStyle, LanguageSupport, StreamLanguage, syntaxHighlighting, type StringStream } from "@codemirror/language";
import { EditorSelection, Prec, type Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";
import table from "./leanAbbreviations.json";
import { leanCompletion } from "./leanCompletion";
import { registerCodeHighlight } from "./theme";

interface State {
  /** Open block comments (they nest). */
  comment: number;
  /** The open block comment is a doc comment. */
  doc: boolean;
  /** The last token was a command that names what follows (`def`, `theorem`…). */
  defining: boolean;
}

const words = (s: string) => new Set(s.split(/\s+/).filter(Boolean));

const KEYWORDS = words(`
  def theorem lemma example abbrev instance structure class inductive coinductive where extends deriving
  fun let have show from by do if then else match with at calc namespace section end open import
  variable variables universe Type Prop Sort mutual private protected noncomputable partial unsafe macro syntax
  macro_rules elab notation infix infixl infixr prefix postfix set_option attribute local scoped
  return for in unless mut termination_by decreasing_by opaque axiom export public meta try catch
  finally break continue suffices obtain nomatch nofun omit include initialize builtin_initialize
`);
/** Commands after which the next name is the one being defined. */
const DEFINING = words("def theorem lemma abbrev instance structure class inductive coinductive opaque axiom namespace section macro elab");
const TACTICS = words(`
  intro intros rintro exact apply refine rfl simp simp_all simpa simp_rw dsimp rw rwa erw omega
  linarith nlinarith positivity ring ring_nf abel group module polyrith field_simp norm_num
  norm_cast push_cast exact_mod_cast bound continuity measurability fun_prop cases rcases
  induction constructor use exists existsi aesop grind bv_decide decide native_decide trivial
  assumption contradiction exfalso unfold delta specialize generalize subst congr ext funext left
  right split by_cases by_contra push_neg contrapose gcongr tauto fin_cases interval_cases
  simp? exact? apply? rw? first repeat all_goals any_goals focus case next refine' conv change
  symm trans injection injections exacts constructorm infer_instance clear revert rename_i wlog
  choose set haveI letI sorry admit
`);
const ATOMS = words("true false True False");
/** A name, dotted ones whole (`Nat.succ_le`): letters of any script,
 *  subscripts, and `'`, `!`, `?` after the first. */
const IDENTIFIER = /^[\p{L}_][\p{L}\p{N}_'!?₀-₉ₐ-ₜ]*(?:\.[\p{L}_][\p{L}\p{N}_'!?₀-₉ₐ-ₜ]*)*/u;

function blockComment(stream: StringStream, s: State): string {
  while (!stream.eol()) {
    if (stream.match("/-")) s.comment++;
    else if (stream.match("-/")) {
      if (--s.comment === 0) break;
    } else stream.next();
  }
  return s.doc ? "docComment" : "comment";
}

const parser = StreamLanguage.define<State>({
  name: "lean",
  startState: () => ({ comment: 0, doc: false, defining: false }),
  token(stream, s) {
    if (s.comment) return blockComment(stream, s);
    if (stream.eatSpace()) return null;
    if (stream.match("--")) {
      stream.skipToEnd();
      return "comment";
    }
    if (stream.match("/-")) {
      s.comment = 1;
      s.doc = stream.match(/^[-!]/) !== null;
      return blockComment(stream, s);
    }
    if (stream.match(/^"(?:[^"\\]|\\.)*"?/)) return "string";
    // A character literal: an identifier's `'` (`h'`) is taken with its name.
    if (stream.match(/^'(?:\\.|[^'\\])'/)) return "string";
    if (stream.match(/^(?:0x[0-9a-fA-F_]+|0b[01_]+|\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?)/)) return "number";
    if (stream.match(/^#[A-Za-z_]+/)) return "keyword";
    if (stream.match("@[")) {
      stream.skipTo("]") ? stream.next() : stream.skipToEnd();
      return "keyword";
    }
    // `«a name»` is one identifier.
    if (stream.match(/^«[^»]*»?/)) return name(s, stream.current());
    if (stream.match(/^[λ∀∃Π]/u)) return "keyword";
    const word = stream.match(IDENTIFIER);
    if (word) return name(s, (word as RegExpMatchArray)[0]);
    if (stream.match(/^[()[\]{}⟨⟩⦃⦄]/)) return "bracket";
    if (stream.match(/^(?::=|=>|<-|->|[→←↔∧∨¬≠≤≥∈∉⊆⊂∩∪∘×·•∣=<>+\-*/%^&|!~@$:;,.?⊢]+)/)) return "operator";
    stream.next();
    return null;
  },
  languageData: {
    commentTokens: { line: "--", block: { open: "/-", close: "-/" } },
    closeBrackets: { brackets: ["(", "[", "{", "⟨", '"'] },
    autocomplete: leanCompletion(KEYWORDS, TACTICS),
  },
});

/** The style of an identifier (or keyword) `word`. */
function name(s: State, word: string): string {
  const defining = s.defining;
  s.defining = false;
  if (KEYWORDS.has(word)) {
    s.defining = DEFINING.has(word);
    return "keyword";
  }
  if (defining) return "def";
  if (ATOMS.has(word)) return "atom";
  if (TACTICS.has(word)) return "keyword";
  if (/^[A-Z]/.test(word)) return "typeName";
  return "variableName";
}

// ---- Unicode input ------------------------------------------------------

const ABBREVIATIONS = table as Record<string, string>;
/** Every proper prefix of an abbreviation key, built lazily on first `\`. */
let extendable: Set<string> | null = null;

/** Whether some abbreviation other than `name` starts with `name`. */
function extended(name: string): boolean {
  if (!extendable) {
    extendable = new Set<string>();
    for (const key of Object.keys(ABBREVIATIONS)) {
      for (let i = 1; i < key.length; i++) extendable.add(key.slice(0, i));
    }
  }
  return extendable.has(name);
}

const hasAbbrev = (name: string) => Object.hasOwn(ABBREVIATIONS, name);

/** The `\abbreviation` being typed before `pos` on its line: where its `\`
 *  is and the text after it; null if there is none. */
function pending(view: EditorView, pos: number): { from: number; name: string } | null {
  const line = view.state.doc.lineAt(pos);
  const before = line.text.slice(0, pos - line.from);
  const slash = before.lastIndexOf("\\");
  if (slash < 0) return null;
  const name = before.slice(slash + 1);
  if (/\s/.test(name)) return null;
  return { from: line.from + slash, name };
}

/** Replace `\name` at `from` with its symbol, then `rest` (what was typed
 *  after it). A symbol's `$CURSOR` is where the caret goes. */
function expand(view: EditorView, from: number, to: number, name: string, rest: string) {
  const symbol = ABBREVIATIONS[name]!;
  const cursor = symbol.indexOf("$CURSOR");
  const text = cursor >= 0 ? symbol.slice(0, cursor) + symbol.slice(cursor + 7) : symbol;
  const insert = text + rest;
  const caret = cursor >= 0 ? from + cursor : from + insert.length;
  view.dispatch({
    changes: { from, to, insert },
    selection: EditorSelection.cursor(caret),
    userEvent: "input.type",
  });
}

/** Lean's Unicode input: `\name` turns into its symbol as soon as no longer
 *  name could follow, or when the next character can't continue it (that
 *  character is kept: `\to ` gives `→ `). Tab finishes one too. */
function leanInput(): Extension {
  /** Tab: the abbreviation before the caret goes in as it is. */
  const finish = (view: EditorView): boolean => {
    const sel = view.state.selection.main;
    if (!sel.empty) return false;
    const p = pending(view, sel.head);
    if (!p || !hasAbbrev(p.name)) return false;
    expand(view, p.from, sel.head, p.name, "");
    return true;
  };
  return [
    EditorView.inputHandler.of((view, from, to, text) => {
      if (from !== to || view.state.selection.ranges.length > 1 || text.length !== 1) return false;
      if (text === "\\") return false;
      const p = pending(view, from);
      if (!p) return false;
      const name = p.name + text;
      if (extended(name)) return false;
      // Complete and nothing longer can follow: in at once.
      if (hasAbbrev(name)) {
        expand(view, p.from, from, name, "");
        return true;
      }
      // `text` ends the abbreviation typed so far.
      if (!hasAbbrev(p.name)) return false;
      expand(view, p.from, from, p.name, text);
      return true;
    }),
    Prec.highest(keymap.of([{ key: "Tab", run: finish }])),
  ];
}

/** Lean declarations (`def`, `theorem`, `lemma`, `structure`…) emit `def`,
 *  which maps to `t.definition(t.variableName)`. */
const leanHighlight = HighlightStyle.define(
  [{ tag: t.definition(t.variableName), color: "var(--code-function)" }],
  { scope: parser },
);

registerCodeHighlight("Lean", leanHighlight);

export function lean(): LanguageSupport {
  return new LanguageSupport(parser, [leanInput(), syntaxHighlighting(leanHighlight)]);
}
