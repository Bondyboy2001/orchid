//! Symbol-by-symbol comparison of a converted book's maths with the glyphs its PDF prints.
//!
//! Each formula is flattened into the characters TeX would print, in the order TeX prints
//! them, and aligned with the PDF's glyphs around the same prose. A formula is reported as
//! matching only when every symbol, its weight and its raised or lowered position agree;
//! one that cannot be lined up is listed as unread rather than passed.

use super::markdown::FenceState;
use super::pdf_native::{MathAlphabet, Printed};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::ops::Range;

mod repair;
pub(super) use repair::repair;

/// Characters of prose compared on each side of a formula.
const CONTEXT: usize = 28;
/// How far around a formula its place in the PDF is looked for.
const REACH: usize = 60;
const GRAM: usize = 8;
/// Repeated phrases say little about where a formula stands.
const COMMON: usize = 24;

#[derive(Clone, Copy, Debug, PartialEq)]
struct Atom {
    c: char,
    bold: bool,
    alphabet: MathAlphabet,
    /// Raised 1, lowered -1, on the line 0; None where the page's layout cannot tell.
    script: Option<i8>,
    /// Stands above 1 or below -1 an operator such as a sum.
    limit: i8,
    /// Drawn by stretching pieces in many PDFs, so its absence proves nothing.
    free: bool,
    /// How many raised or lowered parts it is inside, and which way the innermost goes.
    depth: u8,
    side: i8,
    /// Where its letter or command stands in the note; empty when it has none of its own.
    at: (usize, usize),
    /// The whole `\text{…}` or `\operatorname{…}` that sets the word it belongs to.
    word: (usize, usize),
    wrap: Option<Wrap>,
}

/// A bold command in the note, and the argument inside it.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Wrap {
    whole: (usize, usize),
    inner: (usize, usize),
}

fn place(base: usize, piece: &str) -> (usize, usize) {
    let start = piece.as_ptr() as usize - base;
    (start, start + piece.len())
}

#[derive(Clone, Copy)]
struct Style {
    /// Address of the note's text, to find where a piece of it stands.
    base: usize,
    quoted: bool,
    wrap: Option<Wrap>,
    bold: bool,
    alphabet: MathAlphabet,
    script: Option<i8>,
    display: bool,
    fraction: bool,
    depth: u8,
    side: i8,
}

/// Three dots whose height, which TeX picks from what follows, is not compared.
const DOTS: &str = "\u{2024}\u{2024}\u{2024}";

/// A printed glyph whose character the PDF does not say.
const UNNAMED: char = '\u{fffd}';

fn agrees(note: char, printed: char) -> bool {
    note == printed
        || match note {
            '\u{2024}' => matches!(printed, '.' | '·'),
            '′' => printed == '\'',
            '⟨' => printed == '<',
            '⟩' => printed == '>',
            // Some typefaces name their curly l as a plain one.
            'ℓ' => printed == 'l',
            // TeX draws its tail as a piece without a name.
            '↦' => printed == '→',
            _ => false,
        }
}

/// Emits the one spelling both sides use for a character; nothing for layout pieces.
fn normal(c: char, mut emit: impl FnMut(char)) {
    spell(c, &mut emit);
}

fn spell(c: char, emit: &mut dyn FnMut(char)) {
    match c {
        '\u{fb00}' => "ff".chars().for_each(emit),
        '\u{fb01}' => "fi".chars().for_each(emit),
        '\u{fb02}' => "fl".chars().for_each(emit),
        '\u{fb03}' => "ffi".chars().for_each(emit),
        '\u{fb04}' => "ffl".chars().for_each(emit),
        '−' | '–' | '—' | '‐' | '‑' => emit('-'),
        '’' | '‘' | '\u{60}' => emit('\''),
        '“' | '”' => emit('"'),
        '∗' | '⋆' => emit('*'),
        'µ' => emit('μ'),
        'φ' => emit('ϕ'),
        'ε' => emit('ϵ'),
        'ϑ' => emit('θ'),
        '\u{2126}' => emit('\u{3a9}'),
        '∆' => emit('Δ'),
        '⊤' => emit('T'),
        '∣' | '❘' => emit('|'),
        '⎪' => {}
        '\u{20d2}' => emit('|'),
        '‖' | '∥' | '\u{20e6}' => "||".chars().for_each(emit),
        '〈' => emit('⟨'),
        '〉' => emit('⟩'),
        '…' => "...".chars().for_each(emit),
        '⋯' => "···".chars().for_each(emit),
        '⋮' | '⋱' | '⋰' => "...".chars().for_each(emit),
        '⋅' => emit('·'),
        '∙' => emit('•'),
        '∘' | '○' => emit('◦'),
        '∶' => emit(':'),
        '≔' => ":=".chars().for_each(emit),
        '≕' => "=:".chars().for_each(emit),
        '∕' | '⁄' => emit('/'),
        '∖' => emit('\\'),
        '⩽' => emit('≤'),
        '⩾' => emit('≥'),
        '⟂' => emit('⊥'),
        '⟶' => emit('→'),
        '⟼' => emit('↦'),
        '∬' => "∫∫".chars().for_each(emit),
        '∭' => "∫∫∫".chars().for_each(emit),
        '⟵' => emit('←'),
        '⟹' => emit('⇒'),
        '⟸' => emit('⇐'),
        '⟺' => emit('⇔'),
        '⟷' => emit('↔'),
        '⨀' => emit('⊙'),
        '⨁' => emit('⊕'),
        '⨂' => emit('⊗'),
        '⋀' => emit('∧'),
        '⋁' => emit('∨'),
        '⌀' => emit('∅'),
        'ϱ' => emit('ρ'),
        'ϖ' => emit('π'),
        'ϒ' => emit('Υ'),
        'ı' => emit('i'),
        'ȷ' => emit('j'),
        '″' => "′′".chars().for_each(emit),
        '‴' => "′′′".chars().for_each(emit),
        '⎷' => emit('√'),
        '\u{305}' | '‾' | 'ˉ' => emit('¯'),
        '\u{307}' => emit('˙'),
        '\u{308}' => emit('¨'),
        // A struck-out relation in one piece.
        '≠' | '∉' | '≢' | '⊄' | '⊈' | '∄' | '≁' | '≉' | '≰' | '≱' | '∤' | '∌' | '⊅' | '⊉' | '⊀'
        | '⊁' | '≇' | '⊬' | '⊭' | '↚' | '↛' | '↮' | '⇍' | '⇎' | '⇏' => {
            use unicode_normalization::UnicodeNormalization;
            emit('\u{338}');
            for c in std::iter::once(c).nfd().filter(|c| *c != '\u{338}') {
                spell(c, emit);
            }
        }
        // Double-struck, script and Gothic capitals with a code of their own.
        'ℂ' | 'ℍ' | 'ℕ' | 'ℙ' | 'ℚ' | 'ℝ' | 'ℤ' | 'ℬ' | 'ℰ' | 'ℱ' | 'ℋ' | 'ℐ' | 'ℒ' | 'ℳ' | 'ℛ'
        | 'ℯ' | 'ℊ' | 'ℴ' | 'ℭ' | 'ℌ' | 'ℑ' | 'ℜ' | 'ℨ' | 'ℎ' | 'ℏ' => {
            use unicode_normalization::UnicodeNormalization;
            for c in std::iter::once(c).nfkc() {
                spell(c, emit);
            }
        }
        '\u{302}' | '^' => emit('ˆ'),
        '\u{303}' | '~' => emit('˜'),
        '\u{304}' => emit('¯'),
        '\u{e000}'..='\u{f8ff}' | '\u{fffd}' => emit(UNNAMED),
        '\u{ffff}'
        | '︷'
        | '︸'
        | '⏞'
        | '⏟'
        | '\u{ad}'
        | '\u{200b}'..='\u{200f}'
        | '\u{2060}'..='\u{2064}'
        | '\u{fe00}'..='\u{fe0f}' => {}
        '\u{1d400}'..='\u{1d7ff}' => {
            use unicode_normalization::UnicodeNormalization;
            for c in std::iter::once(c).nfkc() {
                if !('\u{1d400}'..='\u{1d7ff}').contains(&c) {
                    spell(c, emit);
                }
            }
        }
        c if c.is_whitespace() || c.is_control() => {}
        c => emit(c),
    }
}

/// What a command without arguments prints.
fn symbol(name: &str) -> Option<&'static str> {
    Some(match name {
        "alpha" => "α",
        "beta" => "β",
        "gamma" => "γ",
        "delta" => "δ",
        "epsilon" | "varepsilon" => "ϵ",
        "zeta" => "ζ",
        "eta" => "η",
        "theta" | "vartheta" => "θ",
        "iota" => "ι",
        "kappa" => "κ",
        "lambda" => "λ",
        "mu" => "μ",
        "nu" => "ν",
        "xi" => "ξ",
        "pi" => "π",
        "rho" | "varrho" => "ρ",
        "sigma" => "σ",
        "tau" => "τ",
        "upsilon" => "υ",
        "phi" | "varphi" => "ϕ",
        "chi" => "χ",
        "psi" => "ψ",
        "omega" => "ω",
        "Gamma" => "Γ",
        "Delta" => "Δ",
        "Theta" => "Θ",
        "Lambda" => "Λ",
        "Xi" => "Ξ",
        "Pi" => "Π",
        "Sigma" => "Σ",
        "Upsilon" => "Υ",
        "Phi" => "Φ",
        "Psi" => "Ψ",
        "Omega" => "\u{3a9}",
        "partial" => "∂",
        "nabla" => "∇",
        "infty" => "∞",
        "ell" => "ℓ",
        "hbar" => "ħ",
        "sum" => "∑",
        "prod" => "∏",
        "int" => "∫",
        "iint" => "∫∫",
        "iiint" => "∫∫∫",
        "oint" => "∮",
        "in" => "∈",
        "ni" => "∋",
        "notin" => "̸∈",
        "times" => "×",
        "cdot" => "·",
        "bullet" => "•",
        "circ" => "◦",
        "odot" => "⊙",
        "oplus" => "⊕",
        "otimes" => "⊗",
        "pm" => "±",
        "mp" => "∓",
        "div" => "÷",
        "ast" | "star" => "*",
        "leq" | "le" => "≤",
        "geq" | "ge" => "≥",
        "ll" => "≪",
        "gg" => "≫",
        "lt" => "<",
        "gt" => ">",
        "neq" | "ne" => "̸=",
        "not" => "̸",
        "approx" => "≈",
        "sim" => "∼",
        "simeq" => "≃",
        "cong" => "≅",
        "equiv" => "≡",
        "propto" => "∝",
        "triangleq" => "≜",
        "mid" | "vert" | "lvert" | "rvert" => "|",
        "parallel" | "Vert" | "lVert" | "rVert" | "|" => "||",
        "perp" | "bot" => "⊥",
        "top" => "T",
        "langle" => "⟨",
        "rangle" => "⟩",
        "lfloor" => "⌊",
        "rfloor" => "⌋",
        "lceil" => "⌈",
        "rceil" => "⌉",
        "lbrace" | "{" => "{",
        "rbrace" | "}" => "}",
        "lbrack" => "[",
        "rbrack" => "]",
        "to" | "rightarrow" | "longrightarrow" => "→",
        "mapsto" | "longmapsto" => "↦",
        "leftarrow" | "gets" | "longleftarrow" => "←",
        "leftrightarrow" | "longleftrightarrow" => "↔",
        "Rightarrow" | "Longrightarrow" | "implies" => "⇒",
        "Leftarrow" | "Longleftarrow" | "impliedby" => "⇐",
        "Leftrightarrow" | "Longleftrightarrow" | "iff" => "⇔",
        "hookrightarrow" => "↪",
        "twoheadrightarrow" => "↠",
        "leftrightarrows" => "⇆",
        "rightleftharpoons" => "⇌",
        "rightharpoonup" => "⇀",
        "preceq" => "⪯",
        "succeq" => "⪰",
        "prec" => "≺",
        "succ" => "≻",
        "precsim" => "≾",
        "succsim" => "≿",
        "lesssim" => "≲",
        "gtrsim" => "≳",
        "lessgtr" => "≶",
        "gtrless" => "≷",
        "doteq" => "≐",
        "coloneqq" => ":=",
        "eqqcolon" => "=:",
        "asymp" => "≍",
        "subsetneq" | "varsubsetneq" => "⊊",
        "subsetneqq" => "⫋",
        "supsetneq" => "⊋",
        "nsubseteq" => "̸⊆",
        "nsupseteq" => "̸⊇",
        "nleq" => "̸≤",
        "ngeq" => "̸≥",
        "nmid" => "̸|",
        "nparallel" => "∦",
        "triangleleft" => "◁",
        "triangleright" => "▷",
        "sqsubseteq" => "⊑",
        "sqsupseteq" => "⊒",
        "sqcap" => "⊓",
        "sqcup" => "⊔",
        "amalg" => "⨿",
        "wr" => "≀",
        "bigoplus" => "⊕",
        "bigotimes" => "⊗",
        "bigwedge" => "∧",
        "bigvee" => "∨",
        "coprod" => "∐",
        "vdash" => "⊢",
        "models" => "⊨",
        "therefore" => "∴",
        "because" => "∵",
        "uparrow" => "↑",
        "downarrow" => "↓",
        "forall" => "∀",
        "exists" => "∃",
        "neg" | "lnot" => "¬",
        "wedge" | "land" => "∧",
        "vee" | "lor" => "∨",
        "cup" => "∪",
        "cap" => "∩",
        "bigcup" => "⋃",
        "bigcap" => "⋂",
        "subset" => "⊂",
        "supset" => "⊃",
        "subseteq" => "⊆",
        "supseteq" => "⊇",
        "emptyset" | "varnothing" => "∅",
        "setminus" | "smallsetminus" => "\\",
        "angle" => "∠",
        "sphericalangle" => "∢",
        "measuredangle" => "∡",
        "degree" => "°",
        "aleph" => "ℵ",
        "beth" => "ℶ",
        "wp" => "℘",
        "Re" => "ℜ",
        "Im" => "ℑ",
        "square" | "Box" => "□",
        "blacksquare" => "■",
        "diamond" => "◇",
        "triangle" => "△",
        "complement" => "∁",
        "flat" => "♭",
        "natural" => "♮",
        "sharp" => "♯",
        "prime" => "′",
        "dagger" => "†",
        "ddagger" => "‡",
        "checkmark" => "✓",
        "dots" | "ldots" | "dotsc" | "vdots" | "ddots" | "cdots" | "dotsb" | "dotsm" => DOTS,
        "colon" => ":",
        "%" => "%",
        "$" => "$",
        "&" => "&",
        "#" => "#",
        "_" => "_",
        "argmax" => "argmax",
        "argmin" => "argmin",
        "bmod" => "mod",
        _ => return word(name),
    })
}

fn word(name: &str) -> Option<&'static str> {
    const WORDS: &[&str] = &[
        "log", "ln", "exp", "max", "min", "sup", "inf", "lim", "liminf", "limsup", "sin", "cos",
        "tan", "sinh", "cosh", "tanh", "arg", "det", "dim", "ker", "deg", "gcd", "Pr", "sec",
        "csc", "cot", "arcsin", "arccos", "arctan", "hom", "Hom", "rank", "tr", "diag", "span",
        "var", "Var", "cov", "Cov", "mod",
    ];
    WORDS.iter().find(|w| **w == name).copied()
}

/// The next argument of a command: a braced group's content or a single token,
/// and what follows it. Both are pieces of `src`, even when empty: `place` needs that.
fn argument(src: &str) -> (&str, &str) {
    let src = src.trim_start();
    let mut chars = src.char_indices();
    match chars.next() {
        Some((_, '{')) => {
            let mut depth = 1;
            let mut escaped = false;
            for (i, c) in chars {
                match c {
                    _ if escaped => escaped = false,
                    '\\' => escaped = true,
                    '{' => depth += 1,
                    '}' => {
                        depth -= 1;
                        if depth == 0 {
                            return (&src[1..i], &src[i + 1..]);
                        }
                    }
                    _ => {}
                }
            }
            (&src[1..], &src[src.len()..])
        }
        Some((_, '\\')) => {
            let letters = src[1..].bytes().take_while(u8::is_ascii_alphabetic).count();
            let end = if letters > 0 {
                1 + letters
            } else {
                1 + src[1..].chars().next().map_or(0, char::len_utf8)
            };
            // An accent or font change takes its own argument with it.
            if matches!(
                &src[1..end],
                "mathbf"
                    | "boldsymbol"
                    | "bm"
                    | "mathcal"
                    | "mathscr"
                    | "mathbb"
                    | "mathbbm"
                    | "mathfrak"
                    | "mathrm"
                    | "text"
                    | "hat"
                    | "tilde"
                    | "bar"
                    | "overline"
                    | "vec"
                    | "dot"
                    | "operatorname"
            ) {
                let (_, rest) = argument(&src[end..]);
                let used = src.len() - rest.len();
                return (&src[..used], rest);
            }
            src.split_at(end)
        }
        Some((_, c)) => src.split_at(c.len_utf8()),
        None => (src, src),
    }
}

fn bracketed(src: &str) -> (Option<&str>, &str) {
    let trimmed = src.trim_start();
    match trimmed.strip_prefix('[').and_then(|r| r.split_once(']')) {
        Some((inner, rest)) => (Some(inner), rest),
        None => (None, src),
    }
}

/// Appends the characters a formula prints. Returns false for a command it cannot read.
fn flatten(mut src: &str, mut style: Style, out: &mut Vec<Atom>) -> bool {
    let mut known = true;
    let display = style.display;
    let push = |out: &mut Vec<Atom>, text: &str, style: Style, free: bool| {
        for c in text.chars() {
            normal(c, |c| {
                let c = if c == '\'' { '′' } else { c };
                out.push(Atom {
                    c,
                    bold: style.bold,
                    alphabet: style.alphabet,
                    script: if style.fraction || c == '′' {
                        None
                    } else {
                        style.script
                    },
                    free,
                    limit: 0,
                    depth: style.depth,
                    side: if c == '′' { 0 } else { style.side },
                    at: (0, 0),
                    word: (0, 0),
                    wrap: style.wrap,
                });
            });
        }
    };
    while let Some(c) = src.chars().next() {
        let start = out.len();
        let mut limits = false;
        match c {
            '\n' if style.quoted => {
                src = src.trim_start_matches(['\n', ' ', '>']);
                continue;
            }
            c if c.is_whitespace() => {
                src = &src[c.len_utf8()..];
                continue;
            }
            '&' | '~' | '}' | '%' => {
                src = &src[1..];
                continue;
            }
            '{' => {
                let (inner, rest) = argument(src);
                known &= flatten(inner, style, out);
                src = rest;
            }
            '\\' => {
                let letters = src[1..].bytes().take_while(u8::is_ascii_alphabetic).count();
                let end = 1 + if letters > 0 {
                    letters
                } else {
                    src[1..].chars().next().map_or(0, char::len_utf8)
                };
                let name = &src[1..end];
                let command = place(style.base, &src[..end]);
                src = &src[end..];
                match name {
                    "" | "," | ";" | ":" | "!" | " " | ">" | "quad" | "qquad" | "displaystyle"
                    | "textstyle" | "limits" | "nolimits" | "hline" | "nonumber" | "notag"
                    | "scriptstyle" | "bigl." => {
                        continue;
                    }
                    "\\" => {
                        src = bracketed(src).1;
                        continue;
                    }
                    "tag" => {
                        let (number, rest) = argument(src.trim_start_matches('*'));
                        let floating = Style {
                            bold: false,
                            script: None,
                            ..style
                        };
                        push(out, &format!("({number})"), floating, true);
                        src = rest;
                        continue;
                    }
                    "label" | "eqref" | "ref" | "color" | "hspace" | "vspace" | "phantom"
                    | "hphantom" | "vphantom" => {
                        src = argument(src.trim_start_matches('*')).1;
                        continue;
                    }
                    "textcolor" => {
                        src = argument(src).1;
                        continue;
                    }
                    "mathbf" | "boldsymbol" | "bm" | "textbf" | "pmb" | "mathbfit" => {
                        let (inner, rest) = argument(src);
                        let whole = (command.0, place(style.base, rest).0);
                        let wrap = Wrap {
                            whole,
                            inner: place(style.base, inner),
                        };
                        // An outer bold covers an inner one.
                        let wrap = Some(style.wrap.unwrap_or(wrap));
                        known &= flatten(
                            inner,
                            Style {
                                bold: true,
                                wrap,
                                ..style
                            },
                            out,
                        );
                        src = rest;
                    }
                    "text" | "textrm" | "textit" | "texttt" | "textsf" | "mbox" => {
                        let (inner, rest) = argument(src);
                        // Text can hold its own maths.
                        for (i, part) in inner.split('$').enumerate() {
                            if i % 2 == 1 {
                                known &= flatten(part, style, out);
                            } else {
                                let part = part
                                    .replace('\\', "")
                                    .replace("---", "-")
                                    .replace("--", "-");
                                // Many books print words at one size, raised or not.
                                let floating = Style {
                                    script: None,
                                    ..style
                                };
                                push(out, &part, floating, false);
                            }
                        }
                        name_word(
                            &mut out[start..],
                            inner,
                            (command.0, place(style.base, rest).0),
                        );
                        src = rest;
                    }
                    "mathbb" | "mathbbm" | "Bbb" => {
                        let (inner, rest) = argument(src);
                        known &= flatten(
                            inner,
                            Style {
                                alphabet: MathAlphabet::Blackboard,
                                ..style
                            },
                            out,
                        );
                        src = rest;
                    }
                    "mathcal" | "mathscr" => {
                        let (inner, rest) = argument(src);
                        known &= flatten(
                            inner,
                            Style {
                                alphabet: MathAlphabet::Script,
                                ..style
                            },
                            out,
                        );
                        src = rest;
                    }
                    "mathfrak" => {
                        let (inner, rest) = argument(src);
                        known &= flatten(
                            inner,
                            Style {
                                alphabet: MathAlphabet::Fraktur,
                                ..style
                            },
                            out,
                        );
                        src = rest;
                    }
                    "overline" => {
                        let (inner, rest) = argument(src);
                        let floating = Style {
                            script: None,
                            bold: false,
                            alphabet: MathAlphabet::Plain,
                            ..style
                        };
                        // Vector-drawn overlines have no glyph, so keep the macron free.
                        push(out, "¯", floating, true);
                        known &= flatten(inner, style, out);
                        src = rest;
                    }
                    "pmod" => {
                        let (inner, rest) = argument(src);
                        let plain = Style {
                            bold: false,
                            alphabet: MathAlphabet::Plain,
                            ..style
                        };
                        push(out, "(mod", plain, true);
                        known &= flatten(inner, style, out);
                        push(out, ")", plain, true);
                        src = rest;
                    }
                    "mathrm" | "mathit" | "mathsf" | "mathtt" | "mathnormal" | "mathop"
                    | "mathrel" | "mathbin" | "boxed" | "underline" | "substack" | "underbrace"
                    | "overbrace" | "operatorname" | "cancel" => {
                        limits = matches!(name, "mathop" | "operatorname");
                        let (inner, rest) = argument(src.trim_start_matches('*'));
                        known &= flatten(inner, style, out);
                        if name == "operatorname" {
                            // A function's name takes no weight of its own.
                            // Many books print it at one size, raised or not.
                            let raised = style.depth > 0;
                            for atom in &mut out[start..] {
                                atom.at = (0, 0);
                                if raised {
                                    (atom.script, atom.side) = (None, 0);
                                }
                            }
                        }
                        if matches!(name, "operatorname" | "mathrm") {
                            let whole = (command.0, place(style.base, rest).0);
                            name_word(&mut out[start..], inner, whole);
                        }
                        src = rest;
                    }
                    "hat" | "widehat" | "tilde" | "widetilde" | "bar" | "vec" | "dot" | "ddot"
                    | "dddot" | "check" | "breve" | "acute" | "grave" | "overrightarrow" => {
                        let (accent, free) = match name {
                            "hat" | "widehat" => ("ˆ", false),
                            "tilde" | "widetilde" => ("˜", false),
                            "bar" => ("¯", false),
                            "vec" => ("⃗", false),
                            "overrightarrow" => ("⃗", true),
                            "dot" => ("˙", false),
                            "ddot" => ("¨", false),
                            "dddot" => ("⃛", true),
                            "check" => ("ˇ", true),
                            "breve" => ("˘", true),
                            "acute" => ("´", true),
                            _ => ("`", true),
                        };
                        let (inner, rest) = argument(src);
                        let floating = Style {
                            script: None,
                            bold: false,
                            alphabet: MathAlphabet::Plain,
                            ..style
                        };
                        push(out, accent, floating, free);
                        known &= flatten(inner, style, out);
                        src = rest;
                    }
                    "frac" | "dfrac" | "tfrac" | "cfrac" | "binom" => {
                        let (top, rest) = argument(src);
                        let (bottom, rest) = argument(rest);
                        let part = Style {
                            fraction: style.fraction || !style.display || style.script != Some(0),
                            // Halves of a raised fraction stand higher and lower themselves.
                            side: 0,
                            display: false,
                            ..style
                        };
                        if name == "binom" {
                            push(out, "(", style, true);
                        }
                        known &= flatten(top, part, out);
                        known &= flatten(bottom, part, out);
                        if name == "binom" {
                            push(out, ")", style, true);
                        }
                        src = rest;
                    }
                    "sqrt" => {
                        let (degree, rest) = bracketed(src);
                        let (inner, rest) = argument(rest);
                        let floating = Style {
                            script: None,
                            ..style
                        };
                        if let Some(degree) = degree {
                            known &= flatten(degree, floating, out);
                        }
                        push(
                            out,
                            "√",
                            Style {
                                bold: false,
                                ..floating
                            },
                            false,
                        );
                        known &= flatten(inner, style, out);
                        src = rest;
                    }
                    "underset" | "overset" | "stackrel" => {
                        let (extra, rest) = argument(src);
                        let (base, rest) = argument(rest);
                        let small = Style {
                            script: None,
                            bold: false,
                            ..style
                        };
                        if name == "underset" {
                            known &= flatten(base, style, out);
                            known &= flatten(extra, small, out);
                        } else {
                            known &= flatten(extra, small, out);
                            known &= flatten(base, style, out);
                        }
                        src = rest;
                    }
                    "xrightarrow" | "xleftarrow" => {
                        let (below, rest) = bracketed(src);
                        let (above, rest) = argument(rest);
                        let small = Style {
                            script: None,
                            bold: false,
                            ..style
                        };
                        known &= flatten(above, small, out);
                        push(out, "→", small, true);
                        known &= flatten(below.unwrap_or(""), small, out);
                        src = rest;
                    }
                    "begin" | "end" => {
                        let (env, mut rest) = argument(src);
                        let open = name == "begin";
                        if open && matches!(env, "array" | "alignedat") {
                            rest = argument(bracketed(rest).1).1;
                        }
                        let fence = match env.trim_end_matches('*') {
                            "bmatrix" => ["[", "]"],
                            "pmatrix" => ["(", ")"],
                            "vmatrix" => ["|", "|"],
                            "Vmatrix" => ["||", "||"],
                            "Bmatrix" => ["{", "}"],
                            "cases" | "dcases" => ["{", ""],
                            "rcases" | "drcases" => ["", "}"],
                            _ => ["", ""],
                        };
                        // Cells are set smaller than a display, as inline formulas are.
                        if !fence[0].is_empty()
                            || !fence[1].is_empty()
                            || matches!(env, "array" | "smallmatrix" | "matrix")
                        {
                            style.display = !open && display;
                        }
                        push(out, fence[usize::from(!open)], style, true);
                        src = rest;
                        if open {
                            continue;
                        }
                    }
                    "left" | "right" | "middle" | "big" | "Big" | "bigg" | "Bigg" | "bigl"
                    | "bigr" | "Bigl" | "Bigr" | "biggl" | "biggr" | "Biggl" | "Biggr" | "bigm"
                    | "Bigm" => {
                        let (delimiter, rest) = argument(src);
                        let shown = delimiter
                            .strip_prefix('\\')
                            .map_or(delimiter, |name| symbol(name).unwrap_or_default());
                        if shown != "." {
                            let plain = Style {
                                bold: false,
                                ..style
                            };
                            push(out, shown, plain, true);
                        }
                        src = rest;
                    }
                    name => match symbol(name) {
                        Some(text) => {
                            limits = matches!(
                                name,
                                "sum"
                                    | "prod"
                                    | "bigcup"
                                    | "bigcap"
                                    | "max"
                                    | "min"
                                    | "sup"
                                    | "inf"
                                    | "lim"
                                    | "argmax"
                                    | "argmin"
                            );
                            // `\Re` is a fraktur letter by itself.
                            let alphabet = match text.chars().next().map(unicode_alphabet) {
                                None | Some(MathAlphabet::Plain) => style.alphabet,
                                Some(own) => own,
                            };
                            push(out, text, Style { alphabet, ..style }, false);
                            if out.len() == start + 1 {
                                out[start].at = command;
                            }
                        }
                        None => known = false,
                    },
                }
            }
            '^' | '_' | '\'' => {}
            c => {
                push(out, c.encode_utf8(&mut [0; 4]), style, false);
                if out.len() == start + 1 {
                    out[start].at = place(style.base, &src[..c.len_utf8()]);
                }
                src = &src[c.len_utf8()..];
            }
        }
        // Raised parts print before lowered ones, and above an operator before it.
        let (mut raised, mut lowered) = (Vec::new(), Vec::new());
        loop {
            let next = src.trim_start();
            let part = |up: i8| Style {
                script: match style.script {
                    Some(0) => Some(up),
                    outer => outer,
                },
                display: false,
                depth: style.depth + 1,
                side: up,
                ..style
            };
            if let Some(rest) = next.strip_prefix('\'') {
                push(&mut raised, "′", part(1), false);
                src = rest;
            } else if let Some(rest) = next.strip_prefix('^') {
                let (inner, rest) = argument(rest);
                known &= flatten(inner, part(1), &mut raised);
                src = rest;
            } else if let Some(rest) = next.strip_prefix('_') {
                let (inner, rest) = argument(rest);
                known &= flatten(inner, part(-1), &mut lowered);
                src = rest;
            } else {
                break;
            }
        }
        if limits && style.display {
            // Set above and below the operator, too far off to judge by their height.
            for (atoms, side) in [(&mut raised, 1), (&mut lowered, -1)] {
                for atom in atoms {
                    atom.script = None;
                    atom.limit = side;
                    if atom.depth == style.depth + 1 {
                        atom.side = 0;
                    }
                }
            }
            let nucleus = out.split_off(start);
            out.append(&mut raised);
            out.extend(nucleus);
        } else {
            out.append(&mut raised);
        }
        out.append(&mut lowered);
    }
    known
}

/// Marks the letters of a command that sets one whole word.
fn name_word(atoms: &mut [Atom], inner: &str, whole: (usize, usize)) {
    if inner.len() > 1 && inner.bytes().all(|b| b.is_ascii_alphabetic()) {
        atoms.iter_mut().for_each(|atom| atom.word = whole);
    }
}

struct Formula {
    line: usize,
    from: usize,
    to: usize,
    display: bool,
    known: bool,
    source: String,
    at: (usize, usize),
}

#[derive(Default)]
struct Note {
    atoms: Vec<Atom>,
    formulas: Vec<Formula>,
}

impl Note {
    fn parse(text: &str) -> Self {
        let mut note = Self::default();
        let front_matter = text
            .strip_prefix("---\n")
            .and_then(|rest| rest.split_once("\n---\n"))
            .map_or(0, |(head, _)| head.lines().count() + 2);
        let base = text.as_ptr() as usize;
        // The line and the offset where an open display begins.
        let mut display: Option<(usize, usize, bool)> = None;
        let mut fence = FenceState::default();
        for (line, raw) in text.lines().enumerate().map(|(at, raw)| (at + 1, raw)) {
            if fence.step(raw).is_fenced() {
                // Code stands between the formulas around it in the PDF too.
                let mark = raw.trim_start_matches([' ', '>', '\t']);
                if line > front_matter && !mark.starts_with("```") && !mark.starts_with("~~~") {
                    note.verbatim(raw);
                }
                continue;
            }
            if line <= front_matter {
                continue;
            }
            let body = raw.trim_start_matches([' ', '>', '\t']);
            let quoted = raw.trim_start().starts_with('>');
            for (i, part) in body.split("$$").enumerate() {
                let (from, _) = place(base, part);
                if i > 0 {
                    match display.take() {
                        Some((start, open, quoted)) => {
                            note.formula(base, &text[open..from - 2], start, true, quoted);
                        }
                        None => display = Some((line, from, quoted)),
                    }
                }
                if display.is_none() {
                    note.inline(base, part, line);
                }
            }
        }
        note
    }

    fn formula(&mut self, base: usize, body: &str, line: usize, display: bool, quoted: bool) {
        let from = self.atoms.len();
        let style = Style {
            base,
            quoted,
            wrap: None,
            bold: false,
            alphabet: MathAlphabet::Plain,
            script: Some(0),
            display,
            fraction: false,
            depth: 0,
            side: 0,
        };
        let known = flatten(body, style, &mut self.atoms);
        // The box that ends a proof is drawn with lines, not printed as a character.
        if self.atoms[from..].iter().all(|a| "□■".contains(a.c)) {
            self.atoms.truncate(from);
        }
        if self.atoms.len() > from {
            self.formulas.push(Formula {
                line,
                from,
                to: self.atoms.len(),
                display,
                known,
                source: body.trim().to_owned(),
                at: place(base, body),
            });
        }
    }

    fn prose(&mut self, text: &str) {
        let marks = |c: &char| matches!(c, '*' | '_' | '#' | '|' | '\\');
        self.plain(text.chars().filter(|c| !marks(c)));
    }

    fn verbatim(&mut self, text: &str) {
        self.plain(text.chars());
    }

    fn plain(&mut self, chars: impl Iterator<Item = char>) {
        for c in chars {
            normal(c, |c| {
                self.atoms.push(Atom {
                    c,
                    bold: false,
                    alphabet: MathAlphabet::Plain,
                    script: None,
                    limit: 0,
                    depth: 0,
                    side: 0,
                    free: false,
                    at: (0, 0),
                    word: (0, 0),
                    wrap: None,
                });
            });
        }
    }

    fn inline(&mut self, base: usize, mut rest: &str, line: usize) {
        rest = rest.strip_prefix("- ").unwrap_or(rest);
        while let Some(at) = rest.find(['$', '`', '<', '!', ']', '\\', '[']) {
            self.prose(&rest[..at]);
            let tail = &rest[at..];
            let after = &tail[1..];
            let skip = match tail.as_bytes()[0] {
                b'\\' => {
                    let next = after.chars().next().map_or(0, char::len_utf8);
                    self.prose(&after[..next]);
                    1 + next
                }
                b'$' => match after.find('$') {
                    Some(end) => {
                        self.formula(base, &after[..end], line, false, false);
                        end + 2
                    }
                    None => 1,
                },
                // A dollar sign in code opens no formula.
                b'`' => {
                    let ticks = tail.bytes().take_while(|&b| b == b'`').count();
                    let code = &tail[ticks..];
                    match code.find(&tail[..ticks]) {
                        Some(end) => {
                            self.verbatim(&code[..end]);
                            end + 2 * ticks
                        }
                        None => ticks,
                    }
                }
                b'!' if after.starts_with('[') => after.find(')').map_or(tail.len(), |end| end + 2),
                b'<' if after.starts_with(|c: char| c == '/' || c.is_ascii_alphabetic()) => {
                    after.find('>').map_or(1, |end| end + 2)
                }
                b']' if after.starts_with('(') => after.find(')').map_or(1, |end| end + 2),
                b'[' if after.starts_with('!') => after.find(']').map_or(1, |end| end + 2),
                b'[' | b']' if after.starts_with('^') || tail.starts_with("](") => 1,
                _ => {
                    self.prose(&tail[..1]);
                    1
                }
            };
            rest = &tail[skip.min(tail.len())..];
        }
        self.prose(rest);
    }
}

/// Whether the character itself belongs to a distinct mathematical alphabet.
fn unicode_alphabet(c: char) -> MathAlphabet {
    match c {
        'ℂ' | 'ℍ' | 'ℕ' | 'ℙ' | 'ℚ' | 'ℝ' | 'ℤ' | '\u{1d538}'..='\u{1d56b}' => {
            MathAlphabet::Blackboard
        }
        'ℬ'
        | 'ℰ'
        | 'ℱ'
        | 'ℋ'
        | 'ℐ'
        | 'ℒ'
        | 'ℳ'
        | 'ℛ'
        | 'ℯ'
        | 'ℊ'
        | 'ℴ'
        | '\u{1d49c}'..='\u{1d503}' => MathAlphabet::Script,
        'ℭ' | 'ℌ' | 'ℑ' | 'ℜ' | 'ℨ' | '\u{1d504}'..='\u{1d537}' | '\u{1d56c}'..='\u{1d59f}' => {
            MathAlphabet::Fraktur
        }
        _ => MathAlphabet::Plain,
    }
}

/// Whether the character itself is a bold letter, as in fonts holding a whole alphabet.
fn is_bold(c: char) -> bool {
    matches!(c,
        '\u{1d400}'..='\u{1d433}'
        | '\u{1d468}'..='\u{1d49b}'
        | '\u{1d4d0}'..='\u{1d503}'
        | '\u{1d56c}'..='\u{1d59f}'
        | '\u{1d5d4}'..='\u{1d607}'
        | '\u{1d63c}'..='\u{1d66f}'
        | '\u{1d6a8}'..='\u{1d6e1}'
        | '\u{1d71c}'..='\u{1d7cb}'
        | '\u{1d7ce}'..='\u{1d7d7}'
        | '\u{1d7ec}'..='\u{1d7f5}')
}

/// How many of a page's last glyphs are the number at its foot.
fn folio(printed: &[Printed]) -> usize {
    let Some(last) = printed.last() else {
        return 0;
    };
    let digits = printed
        .iter()
        .rev()
        .take_while(|p| p.c.is_ascii_digit() && p.y == last.y)
        .count();
    let rest = &printed[..printed.len() - digits];
    let alone = !rest.is_empty() && rest.iter().all(|p| last.y - p.y > last.size * 1.5);
    if alone { digits } else { 0 }
}

/// TeX draws an accent before its letter; others put it after.
fn accents_first(printed: &[Printed]) -> Vec<Printed> {
    let mut printed = printed.to_vec();
    for at in 1..printed.len() {
        let (letter, accent) = (printed[at - 1], printed[at]);
        if !matches!(accent.c, '\u{300}'..='\u{337}' | '\u{20d0}'..='\u{20dc}') {
            continue;
        }
        let far = |p: &Printed| (p.x - accent.x).abs() + (p.y - accent.y).abs();
        let next = printed.get(at + 1).map_or(f32::MAX, far);
        if far(&letter) < next && far(&letter) < letter.size * 0.6 {
            printed.swap(at - 1, at);
        }
    }
    printed
}

/// The bracket a piece of a tall one belongs to.
fn tall(c: char) -> Option<char> {
    Some(match c {
        '⎡' | '⎢' | '⎣' => '[',
        '⎤' | '⎥' | '⎦' => ']',
        '⎛' | '⎜' | '⎝' => '(',
        '⎞' | '⎟' | '⎠' => ')',
        '⎧' | '⎨' | '⎩' => '{',
        '⎫' | '⎬' | '⎭' => '}',
        _ => return None,
    })
}

#[derive(Clone)]
struct Glyph {
    x: f32,
    /// Part of an equation's printed number.
    number: bool,
    c: char,
    bold: bool,
    alphabet: MathAlphabet,
    y: f32,
    size: f32,
    page: u32,
}

/// The PDF's printed characters in drawing order, with lookup of short runs.
pub(super) struct Glyphs {
    glyphs: Vec<Glyph>,
    grams: Vec<(u64, u32)>,
    /// Each page's width and height.
    sizes: Vec<(f32, f32)>,
}

pub(super) fn gram(chars: impl Iterator<Item = char>) -> u64 {
    chars.fold(0xcbf2_9ce4_8422_2325, |h, c| {
        (h ^ u64::from(u32::from(c))).wrapping_mul(0x0100_0000_01b3)
    })
}

/// Smaller than the letters on the line, as raised and lowered parts are.
const SMALL: f32 = 0.87;

/// Puts raised and lowered parts where TeX prints them: raised before lowered, and what
/// stands above an operator before it. Browsers and Typst draw them the other way round.
fn in_tex_order(glyphs: &mut [Glyph]) {
    // The end of the small glyphs from `s` on that go with a letter of size `full`.
    let run = |g: &[Glyph], s: usize, page: u32, full: f32| {
        (s..g.len())
            .take(60)
            .take_while(|&k| g[k].page == page && g[k].size < full * SMALL)
            .count()
            + s
    };
    let mut at = 1;
    while at < glyphs.len() {
        let base = &glyphs[at - 1];
        let (page, full, line) = (base.page, base.size, base.y);
        if glyphs[at].page != page || glyphs[at].size >= full * SMALL {
            at += 1;
            continue;
        }
        let end = run(glyphs, at, page, full);
        let first = &glyphs[at];
        // A lowered part followed, back at the same place, by a raised one.
        let back = (at + 1..end).find(|&k| {
            glyphs[k].x < glyphs[k - 1].x + 0.01
                && (glyphs[k].x - first.x).abs() < full * 0.6
                && glyphs[k].y < first.y - full * 0.35
                && glyphs[k].y < line
        });
        if let Some(k) = back.filter(|_| first.y > line) {
            glyphs[at..end].rotate_left(k - at);
        }
        at = end.max(at + 1);
    }
    const NAMES: [&str; 7] = ["argmax", "argmin", "max", "min", "lim", "sup", "inf"];
    let mut at = 0;
    while at < glyphs.len() {
        let g = &glyphs[at];
        let name = |n: &&&str| {
            n.chars()
                .enumerate()
                .all(|(k, c)| glyphs.get(at + k).is_some_and(|x| x.c == c && x.y == g.y))
        };
        let len = if matches!(g.c, '∑' | '∏' | '⋃' | '⋂') {
            1
        } else if g.c.is_ascii_lowercase() {
            NAMES.iter().find(name).map_or(0, |n| n.len())
        } else {
            0
        };
        if len == 0 {
            at += 1;
            continue;
        }
        let (page, full, x) = (g.page, g.size, g.x);
        let right = glyphs[at + len - 1].x + full;
        let small = |k: usize| glyphs[k].page == page && glyphs[k].size < full * SMALL;
        // The parts drawn just before and just after, each on a line of its own.
        let mut before = Vec::new();
        let mut from = at;
        while from > 0 && small(from - 1) && before.len() < 2 {
            let end = from;
            let y = glyphs[end - 1].y;
            while from > 0 && small(from - 1) && (glyphs[from - 1].y - y).abs() < full * 0.45 {
                from -= 1;
            }
            let part = &glyphs[from..end];
            let over = part.iter().any(|p| p.x > x - full * 0.1)
                && part.iter().all(|p| p.x < right + full * 2.0);
            if !over {
                from = end;
                break;
            }
            before.push(from..end);
        }
        let mut after = Vec::new();
        let mut to = at + len;
        while to < glyphs.len() && small(to) && before.len() + after.len() < 2 {
            let start = to;
            let y = glyphs[start].y;
            while to < glyphs.len() && small(to) && (glyphs[to].y - y).abs() < full * 0.45 {
                to += 1;
            }
            if glyphs[start].x > right - full * 0.35 {
                to = start;
                break;
            }
            after.push(start..to);
        }
        let mut parts: Vec<Range<usize>> = before.into_iter().chain(after).collect();
        if parts.is_empty() {
            at += len;
            continue;
        }
        parts.sort_by(|a, b| glyphs[a.start].y.total_cmp(&glyphs[b.start].y));
        // Alone, it stands above or below the line its neighbour is on.
        let near = |g: &&Glyph| g.page == page && g.size >= full * SMALL && g.c.is_alphanumeric();
        let line = glyphs[to..].iter().take(8).find(near);
        let line = line.or_else(|| glyphs[..from].iter().rev().take(8).find(near));
        let above = parts.len() == 2
            || line.is_some_and(|line| glyphs[parts[0].start].y < line.y - full * 0.3);
        let mut order: Vec<usize> = Vec::with_capacity(to - from);
        let mut parts = parts.into_iter();
        if above {
            order.extend(parts.next().into_iter().flatten());
        }
        order.extend(at..at + len);
        order.extend(parts.flatten());
        let moved: Vec<Glyph> = order.iter().map(|&k| glyphs[k].clone()).collect();
        glyphs[from..to].clone_from_slice(&moved);
        at = to;
    }
}

/// Signs TeX draws from two overlapping glyphs, as one: a long arrow, a hooked one, ≐.
fn join_pieces(printed: &[Printed]) -> Vec<Printed> {
    let mut out: Vec<Printed> = Vec::with_capacity(printed.len());
    for p in printed {
        if let Some(last) = out.last_mut() {
            let across = (p.x - last.x) / p.size;
            let up = (p.y - last.y).abs() / p.size;
            let level = up < 0.05;
            let whole = match (last.c, p.c) {
                // Side by side without overlapping, they are two signs.
                ('−' | '-', '→') | ('=', '⇒') if level && (0.4..0.72).contains(&across) => {
                    Some(p.c)
                }
                ('←', '−' | '-') | ('⇐', '=') if level && (0.6..0.95).contains(&across) => {
                    Some(last.c)
                }
                ('↪', '→') if level && (0.0..0.6).contains(&across) => Some('↪'),
                ('←', '↩') if level && (0.0..1.0).contains(&across) => Some('↩'),
                ('.' | '˙', '=') if (0.2..0.7).contains(&up) && (-0.7..0.0).contains(&across) => {
                    Some('≐')
                }
                ('=', '.' | '˙') if (0.2..0.7).contains(&up) && (0.0..0.7).contains(&across) => {
                    Some('≐')
                }
                _ => None,
            };
            if let Some(c) = whole {
                let (x, y) = if c == '≐' && p.c == '=' {
                    (p.x, p.y)
                } else {
                    (last.x, last.y)
                };
                *last = Printed { c, x, y, ..*last };
                continue;
            }
        }
        out.push(*p);
    }
    out
}

/// Marks printed equation numbers such as (4.17) and (B.13).
fn mark_numbers(glyphs: &mut [Glyph]) {
    for at in 0..glyphs.len() {
        if glyphs[at].c != '(' {
            continue;
        }
        let y = glyphs[at].y;
        let inner: String = glyphs[at + 1..]
            .iter()
            .take(8)
            .take_while(|g| g.c != ')' && (g.y - y).abs() < 0.5)
            .map(|g| g.c)
            .collect();
        let numbered = inner.split_once('.').is_some_and(|(chapter, number)| {
            let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
            let num_part = number
                .strip_suffix(|c: char| c.is_ascii_lowercase())
                .unwrap_or(number);
            digits(num_part)
                && (digits(chapter)
                    || chapter.len() == 1 && chapter.as_bytes()[0].is_ascii_uppercase())
        });
        let end = at + 1 + inner.len();
        if numbered && glyphs.get(end).is_some_and(|g| g.c == ')') {
            glyphs[at..=end].iter_mut().for_each(|g| g.number = true);
        }
    }
}

impl Glyphs {
    pub(super) fn build(pages: &[Vec<Printed>], sizes: Vec<(f32, f32)>) -> Self {
        let mut glyphs = Vec::with_capacity(pages.iter().map(Vec::len).sum());
        for (page, printed) in pages.iter().enumerate() {
            let printed = &join_pieces(&accents_first(&printed[..printed.len() - folio(printed)]));
            let mut bar: Option<Printed> = None;
            let mut piece: Option<Printed> = None;
            let mut over: Option<&Printed> = None;
            for p in printed {
                // So is a tall bracket, from pieces of its own.
                let mut whole = *p;
                if matches!(p.c, '⎪' | '⏐') {
                    continue;
                }
                // Some name the straight piece between them after the whole bracket.
                let joined = piece.filter(|b| b.c == p.c && b.x == p.x && b.y != p.y);
                if let Some(bracket) = tall(p.c).or(joined.map(|b| b.c)) {
                    let more = piece.is_some_and(|b| {
                        b.c == bracket && (b.x - p.x).abs() < p.size * 0.7 && b.y != p.y
                    });
                    whole.c = bracket;
                    piece = Some(whole);
                    if more {
                        continue;
                    }
                } else {
                    piece = None;
                }
                // And a long overline, from short ones side by side.
                if matches!(p.c, '‾' | '¯' | '\u{305}') {
                    let more = over.is_some_and(|b| {
                        b.c == p.c && b.y == p.y && (0.0..p.size).contains(&(p.x - b.x))
                    });
                    over = Some(p);
                    if more {
                        continue;
                    }
                } else {
                    over = None;
                }
                let p = &whole;
                // A tall bar is drawn as a stack of short ones.
                if matches!(p.c, '∣' | '∥' | '|' | '‖' | '❘' | '\u{20e6}' | '\u{20d2}') {
                    if bar.is_some_and(|b| b.c == p.c && (b.x - p.x).abs() < 0.5 && b.y != p.y) {
                        bar = Some(*p);
                        continue;
                    }
                    bar = Some(*p);
                } else {
                    bar = None;
                }
                let alphabet = match unicode_alphabet(p.c) {
                    MathAlphabet::Plain => p.alphabet,
                    explicit => explicit,
                };
                normal(p.c, |c| {
                    glyphs.push(Glyph {
                        x: p.x,
                        number: false,
                        c,
                        bold: p.bold || is_bold(p.c),
                        alphabet,
                        y: p.y,
                        size: p.size,
                        page: page as u32 + 1,
                    });
                });
            }
        }
        in_tex_order(&mut glyphs);
        mark_numbers(&mut glyphs);
        let mut grams: Vec<_> = glyphs
            .windows(GRAM)
            .enumerate()
            .map(|(at, w)| (gram(w.iter().map(|g| g.c)), at as u32))
            .collect();
        grams.sort_unstable();
        Self {
            glyphs,
            grams,
            sizes,
        }
    }

    fn positions(&self, key: u64) -> &[(u64, u32)] {
        let start = self.grams.partition_point(|g| g.0 < key);
        let len = self.grams[start..]
            .iter()
            .take(COMMON + 1)
            .take_while(|g| g.0 == key)
            .count();
        if len > COMMON {
            &[]
        } else {
            &self.grams[start..start + len]
        }
    }

    /// The part of a page these glyphs cover, as fractions of its width and height.
    fn region(&self, span: (usize, usize)) -> Value {
        let glyphs = &self.glyphs[span.0..span.1];
        let Some(&(width, height)) = glyphs
            .first()
            .and_then(|g| self.sizes.get((g.page as usize).checked_sub(1)?))
            .filter(|(w, h)| *w > 0.0 && *h > 0.0)
        else {
            return Value::Null;
        };
        let mut area = [f32::MAX, f32::MAX, 0.0, 0.0];
        for g in glyphs.iter().filter(|g| g.page == glyphs[0].page) {
            area[0] = area[0].min(g.x - g.size);
            area[1] = area[1].min(g.y - g.size * 1.6);
            area[2] = area[2].max(g.x + g.size * 1.5);
            area[3] = area[3].max(g.y + g.size);
        }
        let part =
            |v: f32, whole: f32| (f64::from((v / whole).clamp(0.0, 1.0)) * 1000.0).round() / 1000.0;
        json!([
            part(area[0], width),
            part(area[1], height),
            part(area[2], width),
            part(area[3], height)
        ])
    }

    /// Where note character `a` most likely stands, judged by the runs shared around it.
    fn locate(&self, atoms: &[Atom], a: usize, b: usize) -> Option<isize> {
        let lo = a.saturating_sub(REACH);
        let hi = (b + REACH).min(atoms.len());
        let mut votes: HashMap<isize, (f32, isize)> = HashMap::new();
        for at in lo..hi.saturating_sub(GRAM - 1) {
            let hits = self.positions(gram(atoms[at..at + GRAM].iter().map(|x| x.c)));
            for &(_, p) in hits {
                let shift = p as isize - at as isize;
                let vote = votes.entry(shift.div_euclid(24)).or_insert((0.0, shift));
                vote.0 += 1.0 / hits.len() as f32;
            }
        }
        votes
            .iter()
            .map(|(k, (n, shift))| {
                let side = |d: isize| votes.get(&(k + d)).map_or(0.0, |v| v.0);
                (n + side(1).max(side(-1)), *n, *shift)
            })
            .max_by(|x, y| {
                x.0.total_cmp(&y.0)
                    .then(x.1.total_cmp(&y.1))
                    .then(y.2.cmp(&x.2))
            })
            .filter(|best| best.0 >= 2.0)
            .map(|best| best.2)
    }

    /// Raised 1, lowered -1 or on the line 0, from the glyph's size and baseline, where
    /// `full` is the size of the letters on the line.
    /// `apart` when the note does not raise or lower it: then only the letter just before counts.
    fn script(&self, at: usize, full: f32, apart: bool) -> Option<i8> {
        let here = &self.glyphs[at];
        if here.size > full * 0.87 {
            return Some(0);
        }
        // Only letters and digits sit on the line; big delimiters and operators do not.
        // One further off belongs to the other half of a fraction.
        let base = |g: &&Glyph| {
            g.page == here.page
                && g.size > full * 0.87
                && (g.c.is_alphanumeric() || matches!(g.c, '∇' | '∂'))
        };
        let level = |g: &&Glyph| (g.y - here.y).abs() < full * 0.75;
        let before = self.glyphs[at.saturating_sub(14)..at]
            .iter()
            .rev()
            .find(base);
        // Its own letter too far off to tell, as before a tall bracket.
        if before.is_some_and(|g| !level(&g)) {
            return None;
        }
        let after = self.glyphs[at..]
            .iter()
            .take(14)
            .find(|g| base(g) && level(g));
        // It belongs to the letter just before it. After a bracket or an operator the lines
        // on both sides have to agree: one may be the axis of a fraction.
        let just = self.glyphs[..at]
            .iter()
            .rev()
            .find(|g| g.size > full * SMALL)
            .is_some_and(|g| before.is_some_and(|b| (b.y - g.y).abs() < full * 0.05));
        if apart && !just {
            return None;
        }
        let rise = match (before, after) {
            (Some(a), Some(b)) if !just => {
                let (a, b) = (a.y - here.y, b.y - here.y);
                if (a > 0.0) != (b > 0.0) {
                    return None;
                }
                if a.abs() <= b.abs() { a } else { b }
            }
            (a, b) => a.or(b)?.y - here.y,
        };
        if rise > full * 0.2 {
            Some(1)
        } else if rise < -full * 0.06 {
            Some(-1)
        } else {
            None
        }
    }
}

enum Step {
    Pair(usize, usize),
    NoteOnly(usize),
    PdfOnly(usize),
}

/// Aligns a stretch of the note with a stretch of the PDF, free to start and end anywhere
/// in the PDF.
fn align(note: &[Atom], pdf: &[Glyph]) -> Vec<Step> {
    let (n, m) = (note.len(), pdf.len());
    let width = m + 1;
    let mut score = vec![0i32; width];
    let mut from = vec![0u8; (n + 1) * width];
    for i in 1..=n {
        let gap = if note[i - 1].free { 0 } else { -2 };
        let mut diagonal = score[0];
        score[0] += gap;
        from[i * width] = 1;
        for j in 1..=m {
            let pair = diagonal
                + if pdf[j - 1].c == UNNAMED {
                    // It may stand for any symbol, though a named one is a better match.
                    if note[i - 1].script.is_some() || note[i - 1].at.1 > 0 {
                        1
                    } else {
                        -3
                    }
                } else if agrees(note[i - 1].c, pdf[j - 1].c)
                    && (!pdf[j - 1].number || note[i - 1].free || note[i - 1].script.is_none())
                {
                    4
                } else {
                    -3
                };
            diagonal = score[j];
            let skip_note = score[j] + gap;
            let skip_pdf = score[j - 1] - 2;
            let (best, step) = if pair >= skip_note && pair >= skip_pdf {
                (pair, 0)
            } else if skip_note >= skip_pdf {
                (skip_note, 1)
            } else {
                (skip_pdf, 2)
            };
            score[j] = best;
            from[i * width + j] = step;
        }
    }
    let mut j = (0..=m)
        .max_by_key(|&j| (score[j], std::cmp::Reverse(j)))
        .unwrap();
    let mut i = n;
    let mut steps = Vec::with_capacity(n + 16);
    while i > 0 {
        match from[i * width + j] {
            0 if j > 0 => {
                i -= 1;
                j -= 1;
                steps.push(Step::Pair(i, j));
            }
            2 if j > 0 => {
                j -= 1;
                steps.push(Step::PdfOnly(j));
            }
            _ => {
                i -= 1;
                steps.push(Step::NoteOnly(i));
            }
        }
    }
    steps.reverse();
    steps
}

/// Matched symbols whose weight differs: their place in the note's atoms and whether the
/// PDF prints them bold.
type Weights = Vec<(usize, bool)>;

#[derive(Debug)]
enum Verdict {
    Same,
    Differs(u32, Vec<String>, Weights),
    Unread(Option<u32>),
}

impl Default for Verdict {
    fn default() -> Self {
        Self::Unread(None)
    }
}

fn shown(c: char, bold: bool) -> String {
    if bold {
        format!("bold “{c}”")
    } else {
        format!("“{c}”")
    }
}

/// A change to one symbol that would make the note say what the PDF prints there.
enum Fix {
    Symbol(usize, char, bool),
    /// Takes a symbol the PDF does not print out of the note.
    Drop(usize),
    /// Adds one the PDF prints after another, raised 1, lowered -1 or beside it 0.
    Insert(usize, char, bool, i8),
    Script(usize, i8),
    Accent(usize, char),
    Prime(usize),
    Alphabet(usize, MathAlphabet),
}

#[derive(Default)]
struct Reading {
    verdict: Verdict,
    /// The glyphs the formula was read from, when its place is known.
    span: Option<(usize, usize)>,
    /// The prose on both sides, or nearly all of a long formula, agrees as well.
    sure: bool,
    /// So does nearly every character compared on one side.
    wide: bool,
    /// Most of the formula itself agrees.
    most: bool,
    fixes: Vec<Fix>,
}

fn compare(note: &Note, f: &Formula, pdf: &Glyphs) -> Reading {
    let mut reading = Reading::default();
    if let Some(shift) = pdf.locate(&note.atoms, f.from, f.to) {
        let pad = (40 + (f.to - f.from) / 4) as isize;
        let clamp = |at: isize| at.clamp(0, pdf.glyphs.len() as isize) as usize;
        let lo = f.from.saturating_sub(CONTEXT) as isize;
        let hi = (f.to + CONTEXT).min(note.atoms.len()) as isize;
        let range = (clamp(lo + shift - pad), clamp(hi + shift + pad));
        reading.verdict = compare_in(note, f, pdf, range, (CONTEXT, false), &mut reading);
    }
    reading
}

/// Compares a formula, with some of the text around it, with one stretch of the PDF.
/// `bounded` when formulas already matched on either side leave no other place for it.
fn compare_in(
    note: &Note,
    f: &Formula,
    pdf: &Glyphs,
    (start, end): (usize, usize),
    (context, bounded): (usize, bool),
    seen: &mut Reading,
) -> Verdict {
    let len = f.to - f.from;
    let lo = f.from.saturating_sub(context);
    let hi = (f.to + context).min(note.atoms.len());
    let atoms = &note.atoms[lo..hi];
    let glyphs = &pdf.glyphs[start..end];
    if glyphs.is_empty() {
        return Verdict::Unread(None);
    }
    let steps = align(atoms, glyphs);
    let inside = f.from - lo..f.to - lo;
    let same = |s: &Step| matches!(s, Step::Pair(i, j) if agrees(atoms[*i].c, glyphs[*j].c));
    let agreeing = |from: usize, to: usize| {
        steps
            .iter()
            .filter(|s| same(s) && matches!(s, Step::Pair(i, _) if (from..to).contains(i)))
            .count()
    };
    let left = agreeing(inside.start.saturating_sub(12), inside.start);
    let right = agreeing(inside.end, inside.end + 12);
    let own = agreeing(inside.start, inside.end);
    let page = steps.iter().find_map(|s| match s {
        Step::Pair(i, j) if inside.contains(i) => Some(glyphs[*j].page),
        _ => None,
    });
    let enough = own * 10 >= len * 6;
    let framed = left >= 9 && right >= 9;
    let placed = (framed && (enough || len <= 4))
        || (enough && len >= 6 && (left >= 9 || right >= 9))
        || (len >= 10 && own * 10 >= len * 8);
    let whole = own >= atoms[inside.clone()].iter().filter(|a| !a.free).count();
    // With prose on one side only, nothing small may follow that the note leaves out.
    let ends = steps.iter().rev().find_map(|s| match s {
        Step::Pair(i, j) if inside.contains(i) => Some(*j),
        _ => None,
    });
    let closed = ends.is_some_and(|j| {
        glyphs.get(j + 1).is_none_or(|g| {
            let paired = steps
                .iter()
                .any(|s| matches!(s, Step::Pair(i, n) if *n == j + 1 && atoms[*i].c == g.c));
            paired || g.c != '′' && g.size >= glyphs[j].size * SMALL
        })
    });
    let placed = placed
        || bounded && whole && (len >= 5 && left + right >= 4 || left + right >= 12)
        || whole && closed && (left == 12 || right == 12);
    if placed {
        let at = || {
            steps.iter().filter_map(|s| match s {
                Step::Pair(i, j) if inside.contains(i) => Some(start + j),
                _ => None,
            })
        };
        seen.span = at().min().zip(at().max().map(|j| j + 1));
        seen.sure = framed || own >= 20 && own * 10 >= len * 9;
        seen.most = own >= 10 && own * 10 >= len * 8;
        let far = [
            agreeing(inside.start.saturating_sub(context), inside.start),
            agreeing(inside.end, inside.end + context),
        ];
        seen.wide = context > 0 && far.iter().any(|&n| n + 2 >= context);
    }
    if !placed || !f.known {
        return Verdict::Unread(page);
    }

    // A heading or theorem set in bold says nothing about its symbols' weight.
    let mut prose = (0, 0);
    for s in &steps {
        if let Step::Pair(i, j) = s
            && !inside.contains(i)
            && glyphs[*j].c.is_alphabetic()
        {
            prose.0 += usize::from(glyphs[*j].bold);
            prose.1 += 1;
        }
    }
    let own_bold = |bold: bool| {
        steps
            .iter()
            .filter(|s| {
                matches!(s, Step::Pair(i, j) if inside.contains(i)
                    && glyphs[*j].c.is_alphabetic() && glyphs[*j].bold == bold)
            })
            .count()
    };
    let heavy = prose.0 * 2 > prose.1 && own_bold(true) >= own_bold(false);

    let first = steps
        .iter()
        .position(|s| matches!(s, Step::Pair(i, _) | Step::NoteOnly(i) if *i == inside.start));
    let last = steps
        .iter()
        .rposition(|s| matches!(s, Step::Pair(i, _) | Step::NoteOnly(i) if *i + 1 == inside.end));
    let (Some(first), Some(last)) = (first, last) else {
        return Verdict::Unread(page);
    };
    // The size of letters on the line: the formula's largest, or its neighbours' when the
    // formula is only a raised or lowered part.
    let own_size = steps[first..=last]
        .iter()
        .filter_map(|s| match s {
            Step::Pair(i, j) if atoms[*i].script == Some(0) && atoms[*i].c.is_alphanumeric() => {
                same(s).then_some(glyphs[*j].size)
            }
            _ => None,
        })
        .fold(0.0, f32::max);
    let around = steps[first.saturating_sub(3)..(last + 4).min(steps.len())]
        .iter()
        .filter_map(|s| match s {
            Step::Pair(_, j) if glyphs[*j].c.is_alphanumeric() => Some(glyphs[*j].size),
            _ => None,
        })
        .fold(0.0, f32::max);
    let full = if own_size > 0.0 { own_size } else { around };
    let mut found: Vec<(usize, String)> = Vec::new();
    let mut weights = Vec::new();
    // Letters in a row whose weight differs the same way, as one word.
    let mut heavier: Vec<(usize, usize, bool, String)> = Vec::new();
    let mut unnamed = false;
    let mut lost: Vec<(usize, char)> = Vec::new();
    // Printed symbols a correction already stands for.
    let mut used: Vec<usize> = Vec::new();
    let mut extra: Vec<(usize, char)> = Vec::new();
    for (k, step) in steps[first..=last].iter().enumerate() {
        match *step {
            Step::Pair(i, j) => {
                let (a, g) = (&atoms[i], &glyphs[j]);
                if g.c == UNNAMED {
                    // A bracket in pieces often has no name; its absence proves nothing.
                    unnamed |= !a.free;
                    continue;
                }
                if !agrees(a.c, g.c) {
                    if a.free {
                        extra.push((k, g.c));
                    } else {
                        // The symbol meant may be the one before, left over.
                        let kind =
                            |c: char| (c.is_numeric(), c.is_alphabetic(), ".,;:·".contains(c));
                        let before = match steps.get((first + k).wrapping_sub(1)) {
                            Some(Step::PdfOnly(p)) => Some(&glyphs[*p]),
                            _ => None,
                        };
                        let (c, bold) = match before {
                            Some(p) if p.c == '\u{338}' && g.c == '=' => ('≠', false),
                            Some(p) if p.c == '\u{338}' && g.c == '∈' => ('∉', false),
                            Some(p) if kind(g.c) != kind(a.c) && kind(p.c) == kind(a.c) => {
                                used.push(j - 1);
                                (p.c, p.bold)
                            }
                            _ => (g.c, g.bold),
                        };
                        let bold = if heavy { a.bold } else { bold };
                        // A small digit right after a formula is a footnote's number.
                        let footnote = c.is_numeric()
                            && lo + i + 1 == f.to
                            && a.depth == 0
                            && g.size <= full * 0.87;
                        if !footnote {
                            seen.fixes.push(Fix::Symbol(lo + i, c, bold));
                        }
                        found.push((
                            k,
                            format!(
                                "PDF prints {}, note has {}",
                                shown(g.c, g.bold),
                                shown(a.c, a.bold)
                            ),
                        ));
                    }
                    continue;
                }
                if a.c.is_alphabetic()
                    && a.c != 'ℓ'
                    && g.alphabet != MathAlphabet::Plain
                    && a.alphabet != g.alphabet
                {
                    if a.alphabet == MathAlphabet::Plain
                        && a.c.is_ascii_alphabetic()
                        && !a.bold
                        && !g.bold
                    {
                        seen.fixes.push(Fix::Alphabet(lo + i, g.alphabet));
                    }
                    found.push((
                        k,
                        format!(
                            "“{}” is {} in the PDF, {} in note",
                            a.c,
                            g.alphabet.label(),
                            a.alphabet.label()
                        ),
                    ));
                }
                if a.c.is_alphanumeric() && a.bold != g.bold && !heavy {
                    weights.push((lo + i, g.bold));
                    match heavier.last_mut() {
                        Some((_, end, bold, word)) if *end + 1 == k && *bold == g.bold => {
                            *end = k;
                            word.push(a.c);
                        }
                        _ => heavier.push((k, k, g.bold, a.c.to_string())),
                    }
                }
                // Its own base tells best; the letters on the line around it do otherwise.
                let scripts = || match beside_base(atoms, glyphs, &steps, (i, j)) {
                    Some(have) => Some((a.side, have)),
                    None => a
                        .script
                        .zip(pdf.script(start + j, full, a.script == Some(0))),
                };
                if a.c.is_alphanumeric()
                    && let Some((want, have)) = scripts()
                    && want != have
                {
                    seen.fixes.push(Fix::Script(lo + i, have));
                    let place = |s: i8| match s {
                        1 => "raised",
                        -1 => "lowered",
                        _ => "on the line",
                    };
                    found.push((
                        k,
                        format!(
                            "“{}” is {} in the PDF, {} in note",
                            a.c,
                            place(have),
                            place(want)
                        ),
                    ));
                }
            }
            Step::NoteOnly(i) if !atoms[i].free => extra.push((k, atoms[i].c)),
            Step::NoteOnly(_) => {}
            Step::PdfOnly(j) => {
                let g = &glyphs[j];
                // A long arrow is drawn as a short one and a dash.
                let shaft = |g: &&Glyph| matches!(g.c, '-' | '=');
                let arrow =
                    |g: Option<&Glyph>| g.is_some_and(|g| matches!(g.c, '←' | '→' | '⇐' | '⇒'));
                let dash = matches!(g.c, '-' | '=')
                    && (arrow(glyphs[..j].iter().rev().find(|g| !shaft(g)))
                        || arrow(glyphs[j..].iter().find(|g| !shaft(g))));
                // One stretched over a label may be drawn before it or after it.
                let stretched = arrow(Some(g))
                    && steps[first..=last].iter().any(
                        |s| matches!(s, Step::NoteOnly(i) if atoms[*i].free && atoms[*i].c == g.c),
                    );
                // A tall root is drawn in pieces, one above another.
                let piece = g.c == '√'
                    && (j.saturating_sub(4)..(j + 5).min(glyphs.len()))
                        .any(|n| n != j && glyphs[n].c == '√' && (glyphs[n].x - g.x).abs() < 1.0);
                // Three dots and the full stop after them.
                let dot = |n: &usize| matches!(glyphs[*n].c, '.' | '·');
                let dots = (0..j).rev().take_while(dot).count()
                    + (j..glyphs.len()).take_while(dot).count();
                let stop = dot(&j) && dots == 4;
                if g.number || dash || stretched || piece || stop || g.c == UNNAMED {
                    continue;
                }
                let next = steps[first + k + 1..]
                    .iter()
                    .find(|s| !matches!(s, Step::PdfOnly(_)));
                let line_ends = match next {
                    Some(Step::Pair(i, n)) => {
                        let n = &glyphs[*n];
                        (atoms[*i].free && atoms[*i].c == '(')
                            || n.page != g.page
                            || (n.y - g.y).abs() > full * 0.8
                    }
                    Some(Step::NoteOnly(i)) => atoms[*i].free,
                    _ => true,
                };
                // Cleanup drops the punctuation that closes a display's line.
                let line_ends = line_ends || glyphs.get(j + 1).is_some_and(|n| n.number);
                if line_ends && matches!(g.c, '.' | ',' | ';' | ':') {
                    continue;
                }
                // Page numbers and running heads stand between two pages.
                let previous = steps[..first + k].iter().rev().find_map(|s| match s {
                    Step::Pair(_, j) => Some(glyphs[*j].page),
                    _ => None,
                });
                if let Some(Step::Pair(_, n)) = next
                    && previous.is_some_and(|p| p != glyphs[*n].page)
                {
                    continue;
                }
                lost.push((k, g.c));
            }
        }
    }
    // A symbol printed right after the formula, before prose that lines up again.
    let tail: Vec<usize> = steps[last + 1..]
        .iter()
        .map_while(|s| match s {
            Step::PdfOnly(j) => Some(*j),
            _ => None,
        })
        .filter(|&j| glyphs[j].c != UNNAMED)
        .collect();
    // The number of a line of code below, say, stands at the start of a line of its own.
    let below = |j: usize| {
        matches!(steps[last], Step::Pair(_, k)
            if glyphs[j].y - glyphs[k].y > full * 0.8 && glyphs[j].x < glyphs[k].x)
    };
    if (1..=3).contains(&tail.len())
        && !below(tail[0])
        && same(&steps[last])
        && steps[last + 1..]
            .iter()
            .find(|s| !matches!(s, Step::PdfOnly(_)))
            .is_some_and(|s| {
                // A page number stands between two pages.
                same(s)
                    && matches!((s, &steps[last]), (Step::Pair(_, j), Step::Pair(_, k))
                    if glyphs[*j].page == glyphs[*k].page)
            })
        && !matches!(
            glyphs[tail[0]].c,
            '.' | ',' | ';' | ':' | '(' | ')' | '-' | '"' | '\''
        )
    {
        lost.extend(tail.iter().map(|&j| (last - first + 1, glyphs[j].c)));
    }
    for (k, _, bold, word) in heavier {
        found.push((
            k,
            if bold {
                format!("“{word}” is bold in the PDF, plain in note")
            } else {
                format!("“{word}” is bold in note, plain in the PDF")
            },
        ));
    }
    // An accent printed over the formula's first letter.
    if let Step::Pair(_, letter) = steps[first]
        && let Some(j) = letter.checked_sub(1)
        && matches!(glyphs[j].c, 'ˆ' | '˜' | '¯' | '⃗' | '˙')
        && same(&steps[first])
        && !steps
            .iter()
            .any(|s| same(s) && matches!(s, Step::Pair(_, n) if *n == j))
        && glyphs[j].page == glyphs[letter].page
        && (glyphs[j].x - glyphs[letter].x).abs() < glyphs[letter].size
        && (glyphs[j].y - glyphs[letter].y).abs() < glyphs[letter].size
    {
        lost.insert(0, (0, glyphs[j].c));
    }
    // A prime after its last one, where no prose follows that lines up.
    if let Step::Pair(_, j) = steps[last]
        && same(&steps[last])
        && lost.last().is_none_or(|(k, _)| *k <= last - first)
        && glyphs.get(j + 1).is_some_and(|g| g.c == '′')
        && !steps
            .iter()
            .any(|s| same(s) && matches!(s, Step::Pair(_, n) if *n == j + 1))
    {
        lost.push((last - first + 1, '′'));
    }
    // The same symbol lost in one place and extra in another was only drawn in another order.
    let mut sides: Vec<(usize, String)> = Vec::new();
    lost.retain(|(k, c)| match extra.iter().position(|(_, x)| x == c) {
        Some(at) => {
            let (from, _) = extra.remove(at);
            // Before the operator in one and after it in the other: on its other side.
            let side = match steps[first + from] {
                Step::NoteOnly(i) => atoms[i].limit,
                _ => 0,
            };
            let near = first + from.min(*k)..first + from.max(*k);
            let operator = steps[near].iter().any(|s| {
                matches!(s, Step::Pair(i, j) if atoms[*i].limit == 0 && atoms[*i].c == glyphs[*j].c)
            });
            let place = |up: bool| if up { "above" } else { "below" };
            // The operator itself may be what is out of order, past its own limits.
            if side == 0 && matches!(c, '∑' | '∏' | '⋃' | '⋂') {
                for s in &steps[first + from.min(*k)..first + from.max(*k)] {
                    if let Step::Pair(i, _) = s
                        && atoms[*i].limit != 0
                        && same(s)
                        && (atoms[*i].limit > 0) == (from > *k)
                    {
                        let up = atoms[*i].limit > 0;
                        seen.fixes
                            .push(Fix::Script(lo + i, if up { -1 } else { 1 }));
                        sides.push((
                            *k,
                            format!(
                                "“{}” stands {} the operator in the PDF, {} it in note",
                                atoms[*i].c,
                                place(!up),
                                place(up)
                            ),
                        ));
                    }
                }
            }
            if side != 0 && operator && c.is_alphanumeric() && (side > 0) == (from < *k) {
                if let Step::NoteOnly(i) = steps[first + from] {
                    seen.fixes.push(Fix::Script(lo + i, -side));
                }
                sides.push((
                    *k,
                    format!(
                        "“{c}” stands {} the operator in the PDF, {} it in note",
                        place(side < 0),
                        place(side > 0)
                    ),
                ));
            }
            false
        }
        None => true,
    });
    found.append(&mut sides);
    for &(k, c) in &lost {
        let beside = |s: Option<&Step>| match s {
            Some(Step::Pair(i, _)) if inside.contains(i) => Some(lo + i),
            _ => None,
        };
        match c {
            '′' => seen.fixes.extend(
                beside((first + k).checked_sub(1).and_then(|k| steps.get(k))).map(Fix::Prime),
            ),
            'ˆ' | '˜' | '¯' | '⃗' | '˙' => {
                let next = steps[first + k..]
                    .iter()
                    .find(|s| !matches!(s, Step::PdfOnly(_)));
                seen.fixes.extend(beside(next).map(|i| Fix::Accent(i, c)));
            }
            _ => {
                let Some(Step::PdfOnly(j)) = steps.get(first + k) else {
                    continue;
                };
                // A full stop after three dots looks like a fourth.
                let dots = |n: usize| glyphs.get(n).is_some_and(|g| matches!(g.c, '.' | '·'));
                let run = dots(*j) && (dots(j + 1) || j.checked_sub(1).is_some_and(dots));
                if used.contains(j) || run || glyphs[*j].c == '.' {
                    continue;
                }
                // Beside the last symbol both have, or as a small part of it.
                let before = steps[first..first + k].iter().rev().find_map(|s| match s {
                    Step::Pair(i, n) if same(s) => Some((*i, *n)),
                    _ => None,
                });
                if let Some((i, n)) = before {
                    let (g, base) = (&glyphs[*j], &glyphs[n]);
                    let rise = base.y - g.y;
                    let place = if g.size > base.size * SMALL {
                        0
                    } else if rise > base.size * 0.2 {
                        1
                    } else {
                        -1
                    };
                    // The other half of a fraction reads on without a break: only its height tells.
                    let next_to = g.page == base.page
                        && (g.x - base.x).abs() < base.size * 4.0
                        && (place != 0 || rise.abs() < base.size * 0.05);
                    if next_to {
                        seen.fixes
                            .push(Fix::Insert(lo + i, g.c, g.bold && !heavy, place));
                    }
                }
            }
        }
    }
    for &(k, _) in &extra {
        if let Step::NoteOnly(i) = steps[first + k]
            && !drawn_apart(&atoms[i], glyphs, &steps, first + k)
        {
            seen.fixes.push(Fix::Drop(lo + i));
        }
    }
    let runs = |items: Vec<(usize, char)>| {
        let mut runs: Vec<(usize, usize, String)> = Vec::new();
        for (k, c) in items {
            match runs.last_mut() {
                Some((_, end, text)) if *end + 1 == k || *end == k => {
                    *end = k;
                    text.push(c);
                }
                _ => runs.push((k, k, c.to_string())),
            }
        }
        runs
    };
    // Notes set in the margin are drawn wherever their line falls.
    let margin = |text: &str| {
        ["Appendix", "Problem", "Notebook", "Figure", "Table"]
            .iter()
            .any(|label| text.contains(label))
    };
    // So are page footers: a symbol of the formula's own stands beside another of it.
    let beside = |from: usize, to: usize| {
        let glyph = |s: &Step| match s {
            Step::PdfOnly(j) | Step::Pair(_, j) => Some(&glyphs[*j]),
            Step::NoteOnly(_) => None,
        };
        let near = |a: Option<&Glyph>, b: Option<&Glyph>| {
            a.zip(b).is_none_or(|(a, b)| {
                let size = a.size.max(b.size);
                a.page == b.page && (a.x - b.x).abs() < size * 6.0 && (a.y - b.y).abs() < size * 3.0
            })
        };
        let paired = |s: &&Step| matches!(s, Step::Pair(..));
        let (from, to) = (first + from, first + to);
        if to >= steps.len() {
            return true;
        }
        let before = steps[..from].iter().rev().find(paired).and_then(glyph);
        let after = steps[to + 1..].iter().find(paired).and_then(glyph);
        near(before, glyph(&steps[from])) || near(glyph(&steps[to]), after)
    };
    for (k, _, text) in runs(lost)
        .into_iter()
        .filter(|r| !margin(&r.2) && beside(r.0, r.1))
    {
        found.push((k, format!("PDF prints “{text}”, missing in note")));
    }
    for (k, _, text) in runs(extra) {
        found.push((k, format!("note adds “{text}”, not in PDF")));
    }
    if found.is_empty() {
        return if unnamed {
            Verdict::Unread(page)
        } else {
            Verdict::Same
        };
    }
    // Many differences mean another passage or a layout this reading cannot follow.
    if len > 8 && found.len() * 3 > len {
        return Verdict::Unread(page);
    }
    found.sort_by_key(|f| f.0);
    let near = |k: usize| -> String {
        let text: Vec<char> = steps[first..first + k]
            .iter()
            .filter_map(|s| match s {
                Step::Pair(_, j) | Step::PdfOnly(j) => Some(glyphs[*j].c),
                Step::NoteOnly(_) => None,
            })
            .collect();
        text[text.len().saturating_sub(8)..].iter().collect()
    };
    let mut said: Vec<String> = Vec::new();
    for (k, message) in found {
        if said.iter().any(|s| s.starts_with(&message)) {
            continue;
        }
        let before = near(k);
        said.push(if before.is_empty() {
            message
        } else {
            format!("{message} (after “{before}”)")
        });
    }
    Verdict::Differs(page.unwrap_or(0), said, weights)
}

fn read(note: &Note, pdf: &Glyphs) -> Vec<Reading> {
    let all: Vec<usize> = (0..note.formulas.len()).collect();
    let mut readings = each(&all, |k| compare(note, &note.formulas[k], pdf));
    // One found nowhere by its surroundings is looked for between its neighbours.
    let unread: Vec<_> = all
        .iter()
        .filter(|&&k| matches!(readings[k].verdict, Verdict::Unread(_)) && note.formulas[k].known)
        .filter_map(|&k| Some((k, between(&readings, k)?)))
        .collect();
    let again = each(&unread, |(k, range)| {
        let mut reading = Reading::default();
        let f = &note.formulas[k];
        reading.verdict = compare_in(note, f, pdf, range, (CONTEXT, true), &mut reading);
        if f.to - f.from >= 10 && matches!(reading.verdict, Verdict::Unread(_)) {
            // Its text may be drawn elsewhere on the page, as notes in the margin are.
            let mut alone = Reading::default();
            alone.verdict = compare_in(note, f, pdf, range, (0, true), &mut alone);
            if matches!(alone.verdict, Verdict::Same) {
                return alone;
            }
        }
        reading
    });
    for ((k, _), reading) in unread.into_iter().zip(again) {
        if matches!(reading.verdict, Verdict::Same) || readings[k].span.is_none() {
            readings[k] = reading;
        }
    }
    // Text drawn between its lines, a footnote say, leaves a symbol unmatched that is there.
    let doubted: Vec<usize> = all
        .iter()
        .copied()
        .filter(|&k| {
            let f = &note.formulas[k];
            f.to - f.from >= 10 && matches!(readings[k].verdict, Verdict::Differs(..))
        })
        .collect();
    let again = each(&doubted, |k| {
        let f = &note.formulas[k];
        let span = readings[k].span?;
        let pad = 40 + f.to - f.from;
        let range = (
            span.0.saturating_sub(pad),
            (span.1 + pad).min(pdf.glyphs.len()),
        );
        let mut alone = Reading::default();
        alone.verdict = compare_in(note, f, pdf, range, (0, true), &mut alone);
        let found = alone.span?;
        let shared = span.1.min(found.1).saturating_sub(span.0.max(found.0));
        let here = shared * 2 >= found.1 - found.0;
        (here && matches!(alone.verdict, Verdict::Same)).then_some(alone)
    });
    for (k, reading) in doubted.into_iter().zip(again) {
        if let Some(reading) = reading {
            readings[k] = reading;
        }
    }
    readings
}

/// Whether a symbol the note has stands unmatched on the same lines of the PDF, drawn in
/// another order.
fn drawn_apart(atom: &Atom, glyphs: &[Glyph], steps: &[Step], k: usize) -> bool {
    let paired = |s: &Step| match s {
        Step::Pair(_, j) => Some(*j),
        _ => None,
    };
    let beside = steps[..k].iter().rev().find_map(paired);
    let Some(at) = beside.or_else(|| steps[k..].iter().find_map(paired)) else {
        return true;
    };
    let here = &glyphs[at];
    let c = atom.c;
    let (mut from, mut to) = (at.saturating_sub(60), (at + 60).min(glyphs.len()));
    if atom.depth > 0 || !c.is_alphanumeric() {
        // The prose further off has marks and small letters of its own.
        from = steps.iter().find_map(paired).unwrap_or(at);
        to = steps.iter().rev().find_map(paired).unwrap_or(at) + 1;
    }
    glyphs[from..to].iter().enumerate().any(|(n, g)| {
        agrees(c, g.c)
            && g.page == here.page
            && (g.y - here.y).abs() < here.size * 3.0
            && !steps.iter().any(|s| paired(s) == Some(from + n))
    })
}

/// Whether a raised or lowered symbol stands above 1 or below -1 the symbol it belongs to,
/// where both are matched and their sizes and heights tell.
fn beside_base(
    atoms: &[Atom],
    glyphs: &[Glyph],
    steps: &[Step],
    (i, j): (usize, usize),
) -> Option<i8> {
    let own = &atoms[i];
    if own.side == 0 {
        return None;
    }
    let base = atoms[..i].iter().rposition(|a| a.depth < own.depth)?;
    let at = steps.iter().find_map(|s| match s {
        Step::Pair(b, at) if *b == base => Some(*at),
        _ => None,
    })?;
    let (base, here, there) = (&atoms[base], &glyphs[j], &glyphs[at]);
    let size = there.size;
    let near = there.page == here.page && at < j && j - at < 14;
    let plain = base.c == there.c && base.c.is_alphanumeric() && base.depth + 1 == own.depth;
    if !near || !plain || here.size > size * SMALL || (there.y - here.y).abs() > size * 0.75 {
        return None;
    }
    let rise = there.y - here.y;
    if rise > size * 0.2 {
        Some(1)
    } else if rise < -size * 0.06 {
        Some(-1)
    } else {
        None
    }
}

/// The stretch of the PDF between the matched formulas nearest to formula `k`, with some of
/// the text around it. None when they are far apart or not in the PDF's order.
fn between(readings: &[Reading], k: usize) -> Option<(usize, usize)> {
    const NEAR: usize = 12;
    const FAR: usize = 2400;
    const MARGIN: usize = 60;
    let matched = |r: &Reading| {
        r.span
            .filter(|_| r.sure && matches!(r.verdict, Verdict::Same))
    };
    let from = readings[..k].iter().rev().take(NEAR).find_map(matched)?.1;
    let to = readings[k + 1..].iter().take(NEAR).find_map(matched)?.0;
    (from <= to && to - from < FAR).then_some((from.saturating_sub(MARGIN), to + MARGIN))
}

/// `job` for each item, on several threads.
fn each<T: Copy + Sync, R: Send>(items: &[T], job: impl Fn(T) -> R + Sync) -> Vec<R> {
    let workers = std::thread::available_parallelism()
        .map_or(1, |n| n.get())
        .min(8);
    let size = items.len().div_ceil(workers).max(1);
    let job = &job;
    std::thread::scope(|s| {
        let jobs: Vec<_> = items
            .chunks(size)
            .map(|chunk| s.spawn(move || chunk.iter().map(|&item| job(item)).collect::<Vec<_>>()))
            .collect();
        jobs.into_iter()
            .flat_map(|job| job.join().unwrap())
            .collect()
    })
}

/// Gives each symbol the weight its own printed glyph has, adding or removing bold.
pub(super) fn repair_weight(text: &str, pdf: &Glyphs) -> (String, Vec<Value>) {
    if pdf.glyphs.is_empty() || !text.contains('$') {
        return (text.to_owned(), Vec::new());
    }
    let note = Note::parse(text);
    let mut edits: Vec<Edit> = Vec::new();
    let mut evidence: Vec<Value> = Vec::new();
    let verdicts = read(&note, pdf);
    if scattered(&verdicts) {
        return (text.to_owned(), Vec::new());
    }
    for (f, reading) in note.formulas.iter().zip(verdicts) {
        let Verdict::Differs(page, _, weights) = reading.verdict else {
            continue;
        };
        let from = edits.len();
        let mut unwrapped: Vec<Wrap> = Vec::new();
        for &(i, bold) in &weights {
            let atom = &note.atoms[i];
            if !bold {
                // Bold goes only when the PDF prints everything inside the command plain.
                if let Some(wrap) = atom.wrap
                    && !unwrapped.contains(&wrap)
                    && (f.from..f.to)
                        .filter(|&k| note.atoms[k].wrap == Some(wrap))
                        .all(|k| weights.contains(&(k, false)))
                {
                    unwrapped.push(wrap);
                    let inner = text[wrap.inner.0..wrap.inner.1].trim();
                    let next = text[wrap.whole.1..].chars().next();
                    let glued = follows_command(&text[..wrap.whole.0])
                        || inner.contains('\\') && next.is_some_and(|c| c.is_alphabetic());
                    let single = inner.chars().count() == 1 || inner.starts_with('\\');
                    edits.push((
                        wrap.whole,
                        if inner.len() > 1 && inner.bytes().all(|b| b.is_ascii_lowercase()) {
                            format!("\\operatorname{{{inner}}}")
                        } else if glued || !single {
                            format!("{{{inner}}}")
                        } else {
                            inner.to_owned()
                        },
                    ));
                }
                continue;
            }
            if atom.at.1 == 0 {
                continue;
            }
            // Neighbouring letters share one command.
            if let Some((range, _)) = edits[from..].last_mut()
                && range.1 == atom.at.0
                && !text[range.0..atom.at.1].contains('\\')
            {
                range.1 = atom.at.1;
                continue;
            }
            edits.push((atom.at, String::new()));
        }
        for (range, replacement) in &mut edits[from..] {
            if replacement.is_empty() {
                let plain = &text[range.0..range.1];
                let small_greek = plain
                    .strip_prefix('\\')
                    .is_some_and(|name| name.starts_with(|c: char| c.is_ascii_lowercase()));
                let command = if small_greek { "boldsymbol" } else { "mathbf" };
                *replacement = if follows_command(&text[..range.0]) {
                    format!("{{\\{command}{{{plain}}}}}")
                } else {
                    format!("\\{command}{{{plain}}}")
                };
            }
            evidence.push(json!({
                "confidence": "source-confirmed", "reason": "Weight of the aligned PDF glyph",
                "page": page, "line": f.line, "before": &text[range.0..range.1],
                "after": replacement, "symbol": &text[range.0..range.1],
                "formula": super::truncate_snippet(&f.source, 160),
            }));
        }
    }
    (splice(text, edits), evidence)
}

/// A range of the note and what replaces it.
type Edit = ((usize, usize), String);

fn splice(text: &str, mut edits: Vec<Edit>) -> String {
    edits.sort_by_key(|(range, _)| range.0);
    let mut out = String::with_capacity(text.len() + edits.len() * 12);
    let mut end = 0;
    for ((from, to), replacement) in edits {
        if from < end {
            continue;
        }
        out.push_str(&text[end..from]);
        out.push_str(&replacement);
        end = to;
    }
    out.push_str(&text[end..]);
    out
}

/// Writes each kind of symbol with one command throughout: \boldsymbol for bold lowercase
/// Greek, \mathbf for bold capitals of either alphabet, letters and digits, and
/// \operatorname for a function the note already names that way. A book whose bold Latin
/// letters are mostly \boldsymbol, which slants them, keeps that.
pub(super) fn consistent(text: &str) -> (String, usize) {
    use regex::Regex;
    use std::sync::LazyLock;
    static BOLD: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"\\(mathbf|boldsymbol|bm)\{\s*(\\[A-Za-z]+|[A-Za-z0-9]+)\s*\}").unwrap()
    });
    static NAMED: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\\operatorname\{([A-Za-z]{2,})\}").unwrap());
    static WORD: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"\\(?:text|mathrm)\{([A-Za-z]{2,})\}(\s*(?:\\left\s*)?[\[(_^])").unwrap()
    });
    if !text.contains('$') {
        return (text.to_owned(), 0);
    }
    let note = Note::parse(text);
    let latin = |s: &str| s.bytes().all(|b| b.is_ascii_alphabetic());
    let (mut upright, mut slanted) = (0, 0);
    let mut functions = std::collections::HashSet::new();
    for f in &note.formulas {
        let body = &text[f.at.0..f.at.1];
        for c in BOLD.captures_iter(body).filter(|c| latin(&c[2])) {
            if &c[1] == "mathbf" {
                upright += 1;
            } else {
                slanted += 1;
            }
        }
        functions.extend(
            NAMED
                .captures_iter(body)
                .map(|c| c.get(1).unwrap().as_str()),
        );
    }
    let mut out = String::with_capacity(text.len());
    let (mut end, mut changed) = (0, 0);
    for f in &note.formulas {
        out.push_str(&text[end..f.at.0]);
        end = f.at.1;
        let body = BOLD.replace_all(&text[f.at.0..f.at.1], |c: &regex::Captures| {
            let symbol = &c[2];
            let small_greek = symbol
                .strip_prefix('\\')
                .is_some_and(|name| name.starts_with(|c: char| c.is_ascii_lowercase()));
            let command = if small_greek || latin(symbol) && slanted > upright {
                "boldsymbol"
            } else {
                "mathbf"
            };
            if command == &c[1] {
                return c[0].to_owned();
            }
            changed += 1;
            format!("\\{command}{{{symbol}}}")
        });
        let body = WORD.replace_all(&body, |c: &regex::Captures| {
            if !functions.contains(&c[1]) {
                return c[0].to_owned();
            }
            changed += 1;
            format!("\\operatorname{{{}}}{}", &c[1], &c[2])
        });
        out.push_str(&body);
    }
    out.push_str(&text[end..]);
    (out, changed)
}

/// Whether what comes next would be read as the argument of a command or a script.
fn follows_command(before: &str) -> bool {
    let before = before.trim_end();
    let letters = before.trim_end_matches(|c: char| c.is_ascii_alphabetic());
    before.ends_with(['_', '^']) || letters.len() < before.len() && letters.ends_with('\\')
}

/// Whether the PDF draws its formulas in an order that cannot be followed, as web pages with
/// KaTeX do: nearly every formula then seems wrong in several places at once.
fn scattered(readings: &[Reading]) -> bool {
    let wrong = readings
        .iter()
        .filter(|r| matches!(&r.verdict, Verdict::Differs(_, found, _) if found.len() >= 3))
        .count();
    let same = readings
        .iter()
        .filter(|r| matches!(r.verdict, Verdict::Same))
        .count();
    wrong >= 10 && wrong > same
}

/// Compares every formula in the note with the PDF.
pub(super) fn check(text: &str, pdf: &Glyphs) -> Value {
    // A scan has pages but no glyphs of its own: every formula is left to the reader.
    if pdf.glyphs.is_empty() && pdf.sizes.is_empty() || !text.contains('$') {
        return Value::Null;
    }
    let note = Note::parse(text);
    let verdicts = read(&note, pdf);
    let (mut same, mut differences, mut unread, mut inline_unread) =
        (0, Vec::new(), Vec::new(), Vec::new());
    let scattered = scattered(&verdicts);
    for (f, reading) in note.formulas.iter().zip(verdicts) {
        // Where to look on the page, for a formula someone has to compare by eye.
        let crop = reading.span.map_or(Value::Null, |span| pdf.region(span));
        match reading.verdict {
            Verdict::Same => same += 1,
            Verdict::Differs(page, ..) if scattered && f.display => {
                unread.push(json!({"line": f.line, "page": page}));
            }
            Verdict::Differs(..) if scattered => inline_unread.push(f.line),
            Verdict::Differs(page, found, _) => differences.push(json!({
                "line": f.line, "page": page, "crop": crop, "message": format!("Maths: {}", found.join("; ")),
                "formula": super::truncate_snippet(&f.source, 160),
            })),
            Verdict::Unread(page) if f.display => {
                unread.push(json!({"line": f.line, "page": page, "crop": crop}));
            }
            Verdict::Unread(_) => inline_unread.push(f.line),
        }
    }
    json!({
        "total": note.formulas.len(),
        "matching": same,
        "differences": differences,
        "unread": unread,
        "inlineUnread": inline_unread,
        "scattered": scattered,
        "inconsistentCommands": consistent(text).1,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Prints a line of text: ^ raises and _ lowers the next letter, * makes it bold.
    fn page(text: &str) -> Vec<Printed> {
        let mut glyphs = Vec::new();
        let (mut rise, mut size, mut bold) = (0.0, 10.0, false);
        for (i, c) in text.chars().enumerate() {
            match c {
                '^' => (rise, size) = (-4.0, 7.0),
                '_' => (rise, size) = (2.0, 7.0),
                '*' => bold = true,
                _ => {
                    glyphs.push(Printed {
                        c,
                        bold,
                        mono: false,
                        alphabet: MathAlphabet::Plain,
                        x: i as f32 * 5.0,
                        y: 100.0 + rise,
                        size,
                    });
                    (rise, size, bold) = (0.0, 10.0, false);
                }
            }
        }
        glyphs
    }

    const BEFORE: &str = "The parameters of the model are given by ";
    const AFTER: &str = " which is then minimised over every training example.";

    fn book(formula: &str) -> Glyphs {
        Glyphs::build(&[page(&format!("{BEFORE}{formula}{AFTER}"))], Vec::new())
    }

    fn messages(note: &str, pdf: &str) -> Vec<String> {
        let report = check(&format!("{BEFORE}${note}${AFTER}"), &book(pdf));
        assert_eq!(report["inlineUnread"], json!([]), "{note}");
        report["differences"]
            .as_array()
            .unwrap()
            .iter()
            .map(|d| d["message"].as_str().unwrap().to_owned())
            .collect()
    }

    #[test]
    fn a_faithful_formula_is_quiet() {
        for (note, pdf) in [
            (r"\mathbf{y} = \beta_0 + x_i^2", "*y=β_0+x^2_i"),
            (r"\boldsymbol{\phi} \leq \hat{\theta}", "*ϕ≤ˆθ"),
            (r"f'(x) \neq \frac{a}{b}", "f′(x)̸=ab"),
            (r"x_1, \dots, x_n", "x_1,...,x_n"),
            (r"\ell(x) = a", "ℓ(x)=a"),
            (r"\square", ""),
        ] {
            assert_eq!(messages(note, pdf), Vec::<String>::new(), "{note}");
        }
    }

    #[test]
    fn other_typesetters_print_the_same_formula_their_own_way() {
        for (note, pdf) in [
            // Letters with codes of their own, bold ones among them.
            (r"\mathbf{x} \in \mathbb{R}^n", "𝐱∈ℝ^𝑛"),
            (r"a \cdot b \leq \boldsymbol{\phi}", "𝑎⋅𝑏⩽𝝓"),
            (r"f : \mathcal{X} \to Y", "𝑓∶𝒳→𝑌"),
            (r"\overline{z} = a - bi", "¯z=a-bi"),
            // Vector-drawn overline has no macron glyph, so \overline does not false-alarm.
            (r"\overline{z} = a - bi", "z=a-bi"),
            (
                r"x \coloneqq \limsup_{n \to \infty} a_n",
                "x:=limsup_n→∞a_n",
            ),
            // A relation struck out in one piece, and an arrow drawn in several.
            (r"a \neq b + c", "a≠b+c"),
            (r"a \xrightarrow{k} b + c", "a^k−−−→b+c"),
        ] {
            assert_eq!(messages(note, pdf), Vec::<String>::new(), "{note}");
        }
    }

    #[test]
    fn a_glyph_without_a_name_is_not_passed_as_read() {
        let report = check(
            &format!(r"{BEFORE}$\mathcal{{N}}(a, b) + c${AFTER}"),
            &book("\u{e23a}(a,b)+c"),
        );
        assert_eq!(report["matching"], 0);
        assert_eq!(report["differences"], json!([]));
        assert_eq!(report["inlineUnread"], json!([1]));
    }

    /// Glyphs placed one by one: character, x, y and size.
    fn placed(glyphs: &[(char, f32, f32, f32)]) -> Vec<Printed> {
        let mut out = page(BEFORE);
        out.extend(glyphs.iter().map(|&(c, x, y, size)| Printed {
            c,
            bold: false,
            mono: false,
            alphabet: MathAlphabet::Plain,
            x: 300.0 + x,
            y: 100.0 + y,
            size,
        }));
        let after = page(AFTER).into_iter().map(|p| Printed {
            x: p.x + 400.0,
            ..p
        });
        out.extend(after);
        out
    }

    #[test]
    fn scripts_and_limits_are_read_in_any_drawing_order() {
        // Below the sum, the sum, above it; then the lowered letter before the raised one.
        let browser = placed(&[
            ('i', 0.0, 12.0, 7.0),
            ('∑', 0.0, 0.0, 10.0),
            ('n', 0.0, -12.0, 7.0),
            ('x', 12.0, 0.0, 10.0),
            ('i', 17.0, 2.0, 7.0),
            ('2', 17.0, -5.0, 7.0),
            ('+', 25.0, 0.0, 10.0),
            ('c', 32.0, 0.0, 10.0),
        ]);
        let found = |formula: &str| {
            let note = format!("{BEFORE}\n\n$${formula}$$\n\n{AFTER}");
            let report = check(
                &note,
                &Glyphs::build(std::slice::from_ref(&browser), Vec::new()),
            );
            assert_eq!(report["unread"], json!([]), "{formula}");
            report["differences"].to_string()
        };
        assert_eq!(found(r"\sum_i^n x_i^2 + c"), "[]");
        assert_ne!(found(r"\sum_n^i x_i^2 + c"), "[]");
        assert!(found(r"\sum_i^n x_i^3 + c").contains("note has “3”"));
    }

    #[test]
    fn tall_brackets_and_page_numbers_are_not_symbols() {
        let mut printed = placed(&[
            ('⎧', 0.0, -8.0, 10.0),
            ('⎪', 0.0, -5.0, 10.0),
            ('⎨', 0.0, 0.0, 10.0),
            ('⎩', 0.0, 8.0, 10.0),
            ('a', 5.0, -4.0, 10.0),
            ('b', 5.0, 4.0, 10.0),
        ]);
        printed.extend(page("7").into_iter().map(|p| Printed { y: 700.0, ..p }));
        let glyphs = Glyphs::build(&[printed], Vec::new());
        assert_ne!(glyphs.glyphs.last().unwrap().c, '7');
        let note = format!(r"{BEFORE}$\begin{{cases}} a \\ b \end{{cases}}${AFTER}");
        assert_eq!(check(&note, &glyphs)["matching"], 1);
    }

    #[test]
    fn each_kind_of_error_is_reported() {
        for (note, pdf, want) in [
            (
                r"\mathbf{y} = a + b",
                "y=a+b",
                "bold in note, plain in the PDF",
            ),
            (
                r"x \in R^n",
                "x∈ℝ^n",
                "blackboard in the PDF, plain in note",
            ),
            (
                r"f \in L(X)",
                "f∈ℒ(X)",
                "calligraphic in the PDF, plain in note",
            ),
            (r"x \in g", "x∈𝔤", "fraktur in the PDF, plain in note"),
            (r"z = a - bi", "¯z=a-bi", "PDF prints “¯”, missing in note"),
            (r"y = a + \phi", "y=a+*ϕ", "bold in the PDF, plain in note"),
            (r"y = a - b", "y=a+b", "PDF prints “+”, note has “-”"),
            (r"y = x^3 + b", "y=x^2+b", "PDF prints “2”, note has “3”"),
            (
                r"y = x_2 + b",
                "y=x^2+b",
                "raised in the PDF, lowered in note",
            ),
            (r"y = a + b", "y=α+b", "PDF prints “α”, note has “a”"),
            (r"y = x + b", "y=ˆx+b", "PDF prints “ˆ”, missing in note"),
            (r"y < b", "y≤b", "PDF prints “≤”, note has “<”"),
        ] {
            let found = messages(note, pdf);
            assert!(
                found.len() == 1 && found[0].contains(want),
                "{note}: {found:?}"
            );
        }
    }

    #[test]
    fn a_dollar_sign_in_code_is_no_formula() {
        let note = format!("{BEFORE}`$x` or `$y`{AFTER}");
        assert_eq!(check(&note, &book("$x or $y"))["total"], 0);
    }

    #[test]
    fn a_formula_found_nowhere_is_unread() {
        let report = check("Nothing here is printed: $a = b$ at all.", &book("y=x"));
        assert_eq!(report["matching"], 0);
        assert_eq!(report["inlineUnread"], json!([1]));
    }

    #[test]
    fn weight_follows_the_printed_glyph_and_settles() {
        let note = format!(r"{BEFORE}$\cdot \mathbf{{f}} = L_\phi + \Omega x${AFTER}");
        let pdf = book("·f=L_*ϕ+*Ωx");
        let (fixed, evidence) = repair_weight(&note, &pdf);
        assert!(
            fixed.contains(r"$\cdot {f} = L_{\boldsymbol{\phi}} + \mathbf{\Omega} x$"),
            "{fixed}"
        );
        assert_eq!(evidence.len(), 3);
        assert_eq!(repair_weight(&fixed, &pdf).0, fixed);
    }

    #[test]
    fn what_the_pdf_settles_is_corrected_and_settles() {
        for (note, pdf, want) in [
            (r"y = a - b", "y=a+b", r"y = a + b"),
            (r"y = x^3 + b", "y=x^2+b", r"y = x^2 + b"),
            (r"y = x_{2} + b", "y=x^2+b", r"y = x^{2} + b"),
            (r"y = ax + b", "y=αx+b", r"y = \alpha x + b"),
            (
                r"y = \mathbf{x} + b",
                "y=ˆ*x+b",
                r"y = \hat{\mathbf{x}} + b",
            ),
            (r"y = f(x) + b", "y=f′(x)+b", r"y = f'(x) + b"),
            (r"y < ab + c", "y≠ab+c", r"y \neq ab + c"),
            (
                r"y = \text{Sa}[x] + b",
                "y=*S*a[x]+b",
                r"y = \mathbf{Sa}[x] + b",
            ),
            (r"y = g(h) + b", "y=g(h_i)+b", r"y = g(h_{i}) + b"),
            (r"y = g(h_i) + b", "y=g(h)+b", r"y = g(h) + b"),
        ] {
            let note = note.to_owned();
            let pdf = book(pdf);
            let (fixed, evidence, formulas) = repair(&format!("{BEFORE}${note}${AFTER}"), &pdf);
            assert_eq!(fixed, format!("{BEFORE}${want}${AFTER}"), "{note}");
            assert!(!evidence.is_empty() && formulas.len() == 1);
            assert_eq!(repair(&fixed, &pdf).0, fixed);
        }
    }

    #[test]
    fn what_the_pdf_leaves_open_is_not_corrected() {
        for (note, pdf) in [
            // Two differences, one of them inside a word.
            (r"y = a - b \text{ if } c", "y=a+bofc"),
            // A full stop after three dots is no fourth.
            (r"y = a + b + \dots", "y=a+b+···."),
            // The symbol a formula opens with is not dropped.
            (r"\sum^z x + b", "z∑x+b"),
            // The number of a footnote is no misread letter.
            (r"y = \hat{\phi}", "y=ˆθ^4"),
            // Another lowered part on the same letter would not be valid.
            (r"y = A_{22} + b", "y=A_2_2_2+b"),
        ] {
            let text = format!("{BEFORE}${note}${AFTER}");
            assert_eq!(repair(&text, &book(pdf)).0, text, "{note}");
        }
        // Nor is anything where the surrounding prose is not the book's.
        let text = r"Some other sentence altogether has $y = a - b$ in the middle of it.";
        assert_eq!(repair(text, &book("y=a+b")).0, text);
    }

    #[test]
    fn a_difference_says_where_on_the_page_to_look() {
        let pdf = Glyphs::build(
            &[page(&format!("{BEFORE}y=a+b{AFTER}"))],
            vec![(600.0, 800.0)],
        );
        let report = check(&format!("{BEFORE}$y = a - b${AFTER}"), &pdf);
        let crop: Vec<f64> = report["differences"][0]["crop"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_f64().unwrap())
            .collect();
        assert!(crop[0] < crop[2] && crop[1] < 0.125 && 0.125 < crop[3]);
    }

    #[test]
    fn a_script_in_a_script_is_placed_by_its_own_letter() {
        let printed = placed(&[
            ('y', 0.0, 0.0, 10.0),
            ('=', 6.0, 0.0, 10.0),
            ('B', 14.0, 2.0, 7.0),
            ('t', 19.0, 3.5, 5.0),
            ('+', 25.0, 0.0, 10.0),
            ('c', 32.0, 0.0, 10.0),
        ]);
        let pdf = Glyphs::build(&[printed], Vec::new());
        let found = |formula: &str| {
            check(&format!("{BEFORE}${formula}${AFTER}"), &pdf)["differences"].to_string()
        };
        assert_eq!(found("y =_{B_t} + c"), "[]");
        assert!(found("y =_{B^t} + c").contains("lowered in the PDF"));
    }

    #[test]
    fn a_formula_cut_short_is_read_to_its_end() {
        let pdf = book("X+Y");
        for formula in [
            r"\mathbf{XY",
            r"\mathbf{X+Y",
            r"\mathbf{",
            r"\mathbf",
            r"X \boldsymbol ",
            r"\frac{X}",
            r"\text{X",
            r"X_",
            r"\hat{\mathbf{X",
        ] {
            let text = format!("{BEFORE}${formula}${AFTER}");
            check(&text, &pdf);
            assert_eq!(repair(&text, &pdf).0, text, "{formula}");
            assert_eq!(consistent(&text), (text.clone(), 0), "{formula}");
        }
    }

    #[test]
    fn commands_are_written_one_way() {
        let note = r"$\mathbf{x} \boldsymbol{\Omega} \mathbf{\phi} \bm{y} \mathbf{z} \text{sig}[z] \operatorname{sig}[z] \text{if } x$ and `\bm{y}`";
        let (fixed, changed) = consistent(note);
        assert_eq!(
            fixed,
            r"$\mathbf{x} \mathbf{\Omega} \boldsymbol{\phi} \mathbf{y} \mathbf{z} \operatorname{sig}[z] \operatorname{sig}[z] \text{if } x$ and `\bm{y}`"
        );
        assert_eq!(changed, 4);
        assert_eq!(consistent(&fixed), (fixed.clone(), 0));
        // A book that slants its vectors keeps them so.
        let slanted = r"$\boldsymbol{x} + \boldsymbol{y}$ and $\mathbf{z}$";
        assert!(consistent(slanted).0.ends_with(r"$\boldsymbol{z}$"));
    }

    #[test]
    fn signs_drawn_from_two_glyphs_are_read_as_one() {
        let at = |c, x, y| Printed {
            c,
            bold: false,
            mono: false,
            alphabet: MathAlphabet::Plain,
            x,
            y,
            size: 10.0,
        };
        let read = |pieces: &[Printed]| join_pieces(pieces).iter().map(|p| p.c).collect::<String>();
        assert_eq!(read(&[at('⇐', 0.0, 0.0), at('=', 8.3, 0.0)]), "⇐");
        assert_eq!(read(&[at('=', 0.0, 0.0), at('⇒', 6.1, 0.0)]), "⇒");
        assert_eq!(read(&[at('↪', 0.0, 0.0), at('→', 1.1, 0.0)]), "↪");
        assert_eq!(read(&[at('.', 2.5, 5.0), at('=', 0.0, 0.0)]), "≐");
        assert_eq!(read(&[at('=', 0.0, 0.0), at('⇒', 10.5, 0.0)]), "=⇒");
        assert_eq!(read(&[at('.', 0.0, 0.0), at('=', 5.5, 0.0)]), ".=");
    }

    #[test]
    fn a_struck_out_sign_in_one_piece_is_the_sign_struck_out() {
        for (whole, sign) in [
            ('⊀', '≺'),
            ('≇', '≅'),
            ('⊬', '⊢'),
            ('↛', '→'),
            ('⇏', '⇒'),
            ('⊉', '⊇'),
        ] {
            let mut out = Vec::new();
            normal(whole, |c| out.push(c));
            assert_eq!(out, ['\u{338}', sign]);
        }
    }
}
