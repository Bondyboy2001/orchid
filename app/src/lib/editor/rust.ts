// Rust, as CodeMirror's Lezer grammar parses it, with what its styling
// leaves out given a tag: `$name` in macro rules. Loaded when Rust is first
// used.
import { LanguageSupport } from "@codemirror/language";
import { rustLanguage } from "@codemirror/lang-rust";
import { styleTags, tags as t } from "@lezer/highlight";

const extra = styleTags({
  Metavariable: t.special(t.variableName),
});

export const rust = () => new LanguageSupport(rustLanguage.configure({ props: [extra] }));
