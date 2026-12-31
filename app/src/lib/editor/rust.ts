// Rust, as CodeMirror's Lezer grammar parses it, with some of its tags
// changed so it's coloured as Cursor colours it (theme.ts). builtins.ts
// colours what only a name's spelling tells. Loaded when Rust is first used.
import { LanguageSupport } from "@codemirror/language";
import { rustLanguage } from "@codemirror/lang-rust";
import { styleTags, tags as t } from "@lezer/highlight";

const retagged = styleTags({
  // Only a declaration's keywords are slanted.
  "pub unsafe async extern default move impl type": t.keyword,
  "mod mut": t.definitionKeyword,
  macro_rules: t.macroName,
  _: t.punctuation,
  Escape: t.escape,
  Lifetime: t.labelName,
  // `!x`, which the grammar tags as a macro's `!`.
  "LogicOp/\"!\"": t.logicOperator,
  // Plain, but for the names in it: `#[derive(Debug)]`.
  Attribute: t.punctuation,
  // A field is plain, a method a function (as the grammar has it).
  FieldIdentifier: t.punctuation,
  "CallExpression/ScopedIdentifier/Identifier MacroDefinition/Identifier": t.function(t.variableName),
});

export const rust = () => new LanguageSupport(rustLanguage.configure({ props: [retagged] }));
