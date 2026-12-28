//! Rust/WASM source-code outline scanner for `app/src/lib/state/codeOutline.ts`.
//! Covers every language supported by `codeOutline.ts` with zero regex overhead.

use crate::util::{is_ascii_ws, utf16_len};

#[repr(u32)]
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum CodeLang {
    Python = 1,
    Rust = 2,
    Go = 3,
    Shell = 4,
    Fish = 5,
    R = 6,
    Zig = 7,
    Script = 8,
    Julia = 9,
    C = 10,
    Java = 11,
    Fun = 12,
    Ruby = 13,
    Php = 14,
    Lua = 15,
    Matlab = 16,
    Sql = 17,
    Lean = 18,
}

impl CodeLang {
    pub fn from_u32(v: u32) -> Option<Self> {
        match v {
            1 => Some(Self::Python),
            2 => Some(Self::Rust),
            3 => Some(Self::Go),
            4 => Some(Self::Shell),
            5 => Some(Self::Fish),
            6 => Some(Self::R),
            7 => Some(Self::Zig),
            8 => Some(Self::Script),
            9 => Some(Self::Julia),
            10 => Some(Self::C),
            11 => Some(Self::Java),
            12 => Some(Self::Fun),
            13 => Some(Self::Ruby),
            14 => Some(Self::Php),
            15 => Some(Self::Lua),
            16 => Some(Self::Matlab),
            17 => Some(Self::Sql),
            18 => Some(Self::Lean),
            _ => None,
        }
    }
}

/// Scans `input` and writes `[level, line, text_start, text_len]` tuples to
/// `out_u32` and UTF-8 names to `out_bytes`.
pub fn scan_code_outline(
    lang: CodeLang,
    input: &[u8],
    out_u32: &mut Vec<u32>,
    out_bytes: &mut Vec<u8>,
) {
    out_u32.clear();
    out_bytes.clear();
    if memchr::memchr(0, input).is_some() {
        return;
    }

    let opens: &[&[u8]] = match lang {
        CodeLang::Python => &[b"\"\"\"", b"'''"],
        CodeLang::Rust
        | CodeLang::Go
        | CodeLang::Zig
        | CodeLang::Script
        | CodeLang::C
        | CodeLang::Java
        | CodeLang::Fun
        | CodeLang::Php
        | CodeLang::Sql => &[b"/*"],
        CodeLang::Shell
        | CodeLang::Fish
        | CodeLang::R
        | CodeLang::Julia
        | CodeLang::Ruby
        | CodeLang::Lua
        | CodeLang::Matlab
        | CodeLang::Lean => &[],
    };

    let mut open_indents: Vec<usize> = Vec::new();
    let mut closing: Option<&[u8]> = None;

    let mut line_idx = 0u32;
    let mut start = 0usize;
    let mut i = 0usize;
    while i <= input.len() {
        let is_end = i == input.len();
        let is_lf = !is_end && input[i] == b'\n';
        let is_cr = !is_end && input[i] == b'\r';
        if is_end || is_lf || is_cr {
            let line = &input[start..i];
            if let Some(close) = closing {
                if find_subslice(line, close).is_some() {
                    closing = None;
                }
            } else {
                let within_len = line.len() <= 500 || utf16_len(line) <= 500;
                if within_len && let Some((name, is_call)) = match_line(lang, line) {
                    let indent = indent_width(line);
                    while open_indents.last().is_some_and(|&top| top >= indent) {
                        open_indents.pop();
                    }
                    open_indents.push(indent);
                    let level = open_indents.len().min(6) as u32;
                    if !out_u32.is_empty() {
                        out_bytes.push(0);
                    }
                    out_bytes.extend_from_slice(name);
                    if is_call {
                        out_bytes.extend_from_slice(b"()");
                    }
                    out_u32.extend_from_slice(&[level, line_idx]);
                }
                if !opens.is_empty() {
                    closing = left_open(line, opens);
                }
            }
            line_idx += 1;
            if is_cr && input.get(i + 1) == Some(&b'\n') {
                i += 1;
            }
            start = i + 1;
        }
        i += 1;
    }
}

#[inline]
fn indent_width(line: &[u8]) -> usize {
    let mut col = 0;
    for &b in line {
        match b {
            b' ' => col += 1,
            b'\t' => col += 4,
            b if is_ascii_ws(b) => col += 1,
            _ => return col,
        }
    }
    col
}

#[inline]
fn skip_ws(s: &[u8]) -> &[u8] {
    let mut i = 0;
    while i < s.len() && is_ascii_ws(s[i]) {
        i += 1;
    }
    &s[i..]
}

#[inline]
fn trim_end_ws(s: &[u8]) -> &[u8] {
    let mut end = s.len();
    while end > 0 && is_ascii_ws(s[end - 1]) {
        end -= 1;
    }
    &s[..end]
}

#[inline]
fn is_word(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

#[inline]
fn is_js_word(b: u8) -> bool {
    is_word(b) || b == b'$'
}

#[inline]
fn take_while(s: &[u8], pred: impl Fn(u8) -> bool) -> Option<(&[u8], &[u8])> {
    let mut i = 0;
    while i < s.len() && pred(s[i]) {
        i += 1;
    }
    if i > 0 {
        Some((&s[..i], &s[i..]))
    } else {
        None
    }
}

#[inline]
fn take_word(s: &[u8]) -> Option<(&[u8], &[u8])> {
    take_while(s, is_word)
}

#[inline]
fn strip_kw<'a>(s: &'a [u8], kw: &[u8]) -> Option<&'a [u8]> {
    let rest = s.strip_prefix(kw)?;
    if rest.first().is_some_and(|&b| is_ascii_ws(b)) {
        Some(skip_ws(rest))
    } else {
        None
    }
}

#[inline]
fn strip_kw_ci<'a>(s: &'a [u8], kw: &[u8]) -> Option<&'a [u8]> {
    if s.len() <= kw.len() || !s[..kw.len()].eq_ignore_ascii_case(kw) {
        return None;
    }
    if is_ascii_ws(s[kw.len()]) {
        Some(skip_ws(&s[kw.len()..]))
    } else {
        None
    }
}

#[inline]
fn is_not_call(s: &[u8]) -> bool {
    const FORBIDDEN: &[&[u8]] = &[
        b"if",
        b"for",
        b"while",
        b"switch",
        b"catch",
        b"return",
        b"else",
        b"do",
        b"with",
        b"function",
        b"new",
        b"throw",
        b"await",
        b"typeof",
        b"sizeof",
        b"defer",
        b"go",
        b"using",
        b"lock",
        b"foreach",
        b"when",
        b"guard",
        b"super",
        b"this",
    ];
    for &kw in FORBIDDEN {
        if let Some(rest) = s.strip_prefix(kw)
            && rest.first().is_none_or(|&b| !is_word(b))
        {
            return true;
        }
    }
    if let Some(rest) = s.strip_prefix(b"constructor")
        && skip_ws(rest).first() == Some(&b';')
    {
        return true;
    }
    false
}

fn match_line(lang: CodeLang, line: &[u8]) -> Option<(&[u8], bool)> {
    match lang {
        CodeLang::Python => match_python(line),
        CodeLang::Rust => match_rust(line),
        CodeLang::Go => match_go(line),
        CodeLang::Shell => match_shell(line),
        CodeLang::Fish => match_fish(line),
        CodeLang::R => match_r(line),
        CodeLang::Zig => match_zig(line),
        CodeLang::Script => match_script(line),
        CodeLang::Julia => match_julia(line),
        CodeLang::C => match_c(line),
        CodeLang::Java => match_java(line),
        CodeLang::Fun => match_fun(line),
        CodeLang::Ruby => match_ruby(line),
        CodeLang::Php => match_php(line),
        CodeLang::Lua => match_lua(line),
        CodeLang::Matlab => match_matlab(line),
        CodeLang::Sql => match_sql(line),
        CodeLang::Lean => match_lean(line),
    }
}

fn match_python(line: &[u8]) -> Option<(&[u8], bool)> {
    let s = skip_ws(line);
    let after_async = strip_kw(s, b"async").unwrap_or(s);
    if let Some(rest) = strip_kw(after_async, b"def") {
        let (name, _) = take_word(rest)?;
        return Some((name, true));
    }
    if let Some(rest) = strip_kw(s, b"class") {
        let (name, tail) = take_word(rest)?;
        let tail = skip_ws(tail);
        if matches!(tail.first(), Some(b'(' | b'[' | b':')) {
            return Some((name, false));
        }
    }
    None
}

fn match_rust(line: &[u8]) -> Option<(&[u8], bool)> {
    let mut s = skip_ws(line);
    if let Some(rest) = s.strip_prefix(b"macro_rules!") {
        let (name, _) = take_word(skip_ws(rest))?;
        return Some((name, false));
    }
    // Check `impl` (with optional `unsafe `).
    let impl_s = strip_kw(s, b"unsafe").unwrap_or(s);
    if impl_s.starts_with(b"impl") && impl_s.get(4).is_none_or(|&b| !is_word(b)) {
        // Trim trailing whitespace, optional `}`, optional `{`, optional `where ...`.
        let mut end = impl_s.len();
        while end > 0 && is_ascii_ws(impl_s[end - 1]) {
            end -= 1;
        }
        if end > 0 && impl_s[end - 1] == b'}' {
            end -= 1;
            while end > 0 && is_ascii_ws(impl_s[end - 1]) {
                end -= 1;
            }
        }
        if end > 0 && impl_s[end - 1] == b'{' {
            end -= 1;
            while end > 0 && is_ascii_ws(impl_s[end - 1]) {
                end -= 1;
            }
        }
        let body = &impl_s[..end];
        let trimmed = strip_rust_where(body);
        return Some((trimmed, false));
    }

    // Optional `pub` or `pub(...)`
    if let Some(rest) = s.strip_prefix(b"pub") {
        if rest.first() == Some(&b'(') {
            if let Some(close) = memchr::memchr(b')', rest)
                && rest.get(close + 1).is_some_and(|&b| is_ascii_ws(b))
            {
                s = skip_ws(&rest[close + 1..]);
            }
        } else if rest.first().is_some_and(|&b| is_ascii_ws(b)) {
            s = skip_ws(rest);
        }
    }
    // `struct|enum|union|trait|mod` (only optional `unsafe`)
    let s_item = strip_kw(s, b"unsafe").unwrap_or(s);
    for kw in [b"struct".as_slice(), b"enum", b"union", b"trait", b"mod"] {
        if let Some(rest) = strip_kw(s_item, kw) {
            let (name, _) = take_word(rest)?;
            return Some((name, false));
        }
    }
    // `fn` with optional `default`, `const`, `async`, `unsafe`, `extern ("...")?`
    for kw in [b"default".as_slice(), b"const", b"async", b"unsafe"] {
        if let Some(rest) = strip_kw(s, kw) {
            s = rest;
        }
    }
    if let Some(rest) = strip_kw(s, b"extern") {
        s = rest;
        if s.first() == Some(&b'"')
            && let Some(end_q) = memchr::memchr(b'"', &s[1..])
        {
            let after_q = &s[end_q + 2..];
            if after_q.first().is_some_and(|&b| is_ascii_ws(b)) {
                s = skip_ws(after_q);
            }
        }
    }
    if let Some(rest) = strip_kw(s, b"fn") {
        let (name, _) = take_word(rest)?;
        return Some((name, true));
    }
    None
}

fn strip_rust_where(s: &[u8]) -> &[u8] {
    let mut pos = 0;
    while let Some(rel) = find_subslice(&s[pos..], b"where") {
        let at = pos + rel;
        let left_ok = at == 0 || !is_word(s[at - 1]);
        let right_ok = s.get(at + 5).is_none_or(|&b| !is_word(b));
        if left_ok && right_ok {
            let mut end = at;
            while end > 0 && is_ascii_ws(s[end - 1]) {
                end -= 1;
            }
            return &s[..end];
        }
        pos = at + 5;
    }
    s
}

fn match_go(line: &[u8]) -> Option<(&[u8], bool)> {
    if let Some(rest) = strip_kw(line, b"func") {
        let s = if rest.first() == Some(&b'(') {
            let close = memchr::memchr(b')', rest)?;
            skip_ws(&rest[close + 1..])
        } else {
            rest
        };
        let (name, _) = take_word(s)?;
        return Some((name, true));
    }
    if let Some(rest) = strip_kw(line, b"type") {
        let (name, _) = take_word(rest)?;
        return Some((name, false));
    }
    None
}

fn match_shell(line: &[u8]) -> Option<(&[u8], bool)> {
    let s = skip_ws(line);
    if let Some(rest) = strip_kw(s, b"function") {
        let end = take_shell_ident(rest)?;
        return Some((&rest[..end], true));
    }
    let end = take_shell_ident(s)?;
    let tail = skip_ws(&s[end..]);
    let after_parens = tail.strip_prefix(b"()")?;
    let after_ws = skip_ws(after_parens);
    if after_ws.is_empty() || after_ws.first() == Some(&b'{') {
        return Some((&s[..end], true));
    }
    None
}

#[inline]
fn take_shell_ident(s: &[u8]) -> Option<usize> {
    let mut i = 0;
    while i < s.len() && (is_word(s[i]) || matches!(s[i], b':' | b'-')) {
        i += 1;
    }
    if i > 0 { Some(i) } else { None }
}

fn match_fish(line: &[u8]) -> Option<(&[u8], bool)> {
    let rest = strip_kw(skip_ws(line), b"function")?;
    let mut i = 0;
    while i < rest.len() && (is_word(rest[i]) || rest[i] == b'-') {
        i += 1;
    }
    if i > 0 {
        Some((&rest[..i], true))
    } else {
        None
    }
}

fn match_r(line: &[u8]) -> Option<(&[u8], bool)> {
    let s = skip_ws(line);
    let mut i = 0;
    while i < s.len() && (is_word(s[i]) || s[i] == b'.') {
        i += 1;
    }
    if i == 0 {
        return None;
    }
    let name = &s[..i];
    let tail = skip_ws(&s[i..]);
    let rhs = tail
        .strip_prefix(b"<-")
        .or_else(|| tail.strip_prefix(b"="))?;
    let rhs = skip_ws(rhs);
    if rhs.starts_with(b"\\(") {
        return Some((name, true));
    }
    if let Some(after_fn) = rhs.strip_prefix(b"function")
        && skip_ws(after_fn).first() == Some(&b'(')
    {
        return Some((name, true));
    }
    None
}

fn match_zig(line: &[u8]) -> Option<(&[u8], bool)> {
    let mut s = skip_ws(line);
    let after_pub = strip_kw(s, b"pub").unwrap_or(s);
    if let Some(rest) = strip_kw(after_pub, b"const") {
        let (name, tail) = take_word(rest)?;
        let tail = skip_ws(tail).strip_prefix(b"=")?;
        let mut rhs = skip_ws(tail);
        for kw in [b"packed".as_slice(), b"extern"] {
            if let Some(r) = strip_kw(rhs, kw) {
                rhs = r;
                break;
            }
        }
        for kw in [b"struct".as_slice(), b"enum", b"union"] {
            if rhs.starts_with(kw) && rhs.get(kw.len()).is_none_or(|&b| !is_word(b)) {
                return Some((name, false));
            }
        }
    }
    s = after_pub;
    for kw in [b"export".as_slice(), b"inline"] {
        if let Some(rest) = strip_kw(s, kw) {
            s = rest;
        }
    }
    if let Some(rest) = strip_kw(s, b"fn") {
        let (name, _) = take_word(rest)?;
        return Some((name, true));
    }
    None
}

fn match_script(line: &[u8]) -> Option<(&[u8], bool)> {
    let s0 = skip_ws(line);
    let s_exp = strip_kw(s0, b"export").unwrap_or(s0);
    let s_def = strip_kw(s_exp, b"default").unwrap_or(s_exp);

    // 1. `(export )?(default )?(async )?function\s*\*?\s*([\w$]+)`
    let s_fn = strip_kw(s_def, b"async").unwrap_or(s_def);
    if let Some(rest) = s_fn.strip_prefix(b"function") {
        let mut r = skip_ws(rest);
        if let Some(after_star) = r.strip_prefix(b"*") {
            r = skip_ws(after_star);
        }
        if let Some((name, _)) = take_while(r, is_js_word) {
            return Some((name, true));
        }
    }

    // 2. `(export )?(default )?(declare )?(abstract )?(class|interface|enum|namespace)\s+([\w$]+)`
    let s_decl = strip_kw(s_def, b"declare").unwrap_or(s_def);
    let s_abs = strip_kw(s_decl, b"abstract").unwrap_or(s_decl);
    for kw in [b"class".as_slice(), b"interface", b"enum", b"namespace"] {
        if let Some(rest) = strip_kw(s_abs, kw)
            && let Some((name, _)) = take_while(rest, is_js_word)
        {
            return Some((name, false));
        }
    }

    // 3. `(export )?(declare )?type\s+([\w$]+)[^=]*=`
    let s_type_base = strip_kw(s_exp, b"declare").unwrap_or(s_exp);
    if let Some(rest) = strip_kw(s_type_base, b"type")
        && let Some((name, tail)) = take_while(rest, is_js_word)
        && memchr::memchr(b'=', tail).is_some()
    {
        return Some((name, false));
    }

    // 4. `(export )?(const|let|var)\s+([\w$]+)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:function\b|(?:\([^)]*\)|[\w$]+)\s*(?::\s*[^=]+)?=>|\($)`
    for kw in [b"const".as_slice(), b"let", b"var"] {
        if let Some(rest) = strip_kw(s_exp, kw)
            && let Some((name, tail)) = take_while(rest, is_js_word)
            && let Some(after_eq) = script_after_assign_eq(skip_ws(tail))
        {
            let rhs = skip_ws(after_eq);
            let rhs = strip_kw(rhs, b"async").unwrap_or(rhs);
            if script_is_fn_rhs(rhs) {
                return Some((name, true));
            }
        }
    }

    // 5. Indented class/object method:
    // `^\s+(?:(?:public|private|protected|static|readonly|override|async|get|set)\s+)*\*?\s*NOT_CALLS(#?[\w$]+)\s*(?:<[^>]*>)?\([^;]*\)\s*(?::[^=;]+)?\{\s*$`
    if line.first().is_some_and(|&b| is_ascii_ws(b)) {
        return match_script_method(s0);
    }
    None
}

fn script_after_assign_eq(tail: &[u8]) -> Option<&[u8]> {
    if let Some(rest) = tail.strip_prefix(b"=") {
        return Some(rest);
    }
    let after_colon = tail.strip_prefix(b":")?;
    let eq = memchr::memchr(b'=', after_colon)?;
    if eq == 0 {
        return None;
    }
    Some(&after_colon[eq + 1..])
}

fn script_is_fn_rhs(rhs: &[u8]) -> bool {
    if rhs == b"(" {
        return true;
    }
    if let Some(rest) = rhs.strip_prefix(b"function")
        && rest.first().is_none_or(|&b| !is_word(b))
    {
        return true;
    }
    let after_params = if let Some(rest) = rhs.strip_prefix(b"(") {
        let Some(close) = memchr::memchr(b')', rest) else {
            return false;
        };
        &rest[close + 1..]
    } else if let Some((_, rest)) = take_while(rhs, is_js_word) {
        rest
    } else {
        return false;
    };
    let after_params = skip_ws(after_params);
    if after_params.starts_with(b"=>") {
        return true;
    }
    if let Some(after_colon) = after_params.strip_prefix(b":") {
        let after_colon = skip_ws(after_colon);
        if let Some(eq) = memchr::memchr(b'=', after_colon)
            && eq > 0
            && after_colon.get(eq + 1) == Some(&b'>')
        {
            return true;
        }
    }
    false
}

fn match_script_method(s: &[u8]) -> Option<(&[u8], bool)> {
    const MODS: &[&[u8]] = &[
        b"public",
        b"private",
        b"protected",
        b"static",
        b"readonly",
        b"override",
        b"async",
        b"get",
        b"set",
    ];
    // Collect checkpoints so greedy modifier stripping can backtrack (e.g. `get () {`).
    let mut starts: [&[u8]; 16] = [b""; 16];
    let mut n = 0usize;
    let mut cur = s;
    starts[n] = cur;
    n += 1;
    while n < starts.len() {
        let mut next = None;
        for &m in MODS {
            if let Some(rest) = strip_kw(cur, m) {
                next = Some(rest);
                break;
            }
        }
        let Some(rest) = next else { break };
        cur = rest;
        starts[n] = cur;
        n += 1;
    }
    for &cand in starts[..n].iter().rev() {
        if let Some(name) = match_script_method_tail(cand) {
            return Some((name, true));
        }
    }
    None
}

fn match_script_method_tail(s: &[u8]) -> Option<&[u8]> {
    let mut r = s;
    if let Some(after_star) = r.strip_prefix(b"*") {
        r = skip_ws(after_star);
    }
    if is_not_call(r) {
        return None;
    }
    let name_start = r;
    let mut name_len = 0usize;
    if r.first() == Some(&b'#') {
        name_len = 1;
        r = &r[1..];
    }
    let (ident, mut rest) = take_while(r, is_js_word)?;
    name_len += ident.len();
    let name = &name_start[..name_len];

    rest = skip_ws(rest);
    if let Some(after_lt) = rest.strip_prefix(b"<") {
        let gt = memchr::memchr(b'>', after_lt)?;
        rest = &after_lt[gt + 1..];
    }
    let after_open = rest.strip_prefix(b"(")?;
    let trimmed = trim_end_ws(after_open);
    let before_brace = trimmed.strip_suffix(b"{")?;
    // Find `)` such that `after_open[..close]` has no `;` and `after_open[close+1..before_brace.len()]`
    // matches `\s*(?::[^=;]+)?`.
    let limit = before_brace.len();
    let search = &after_open[..limit];
    let semi_limit = memchr::memchr(b';', search).unwrap_or(limit);
    let mut pos = semi_limit;
    while let Some(close) = memchr::memrchr(b')', &search[..pos]) {
        let between = skip_ws(&search[close + 1..]);
        if between.is_empty() {
            return Some(name);
        }
        if let Some(after_colon) = between.strip_prefix(b":")
            && !after_colon.is_empty()
            && memchr::memchr2(b'=', b';', after_colon).is_none()
        {
            return Some(name);
        }
        pos = close;
    }
    None
}

fn match_c_like(line: &[u8]) -> Option<(&[u8], bool)> {
    const MODS: &[&[u8]] = &[
        b"public",
        b"private",
        b"protected",
        b"internal",
        b"static",
        b"final",
        b"abstract",
        b"sealed",
        b"partial",
        b"data",
        b"open",
        b"inline",
        b"export",
        b"typedef",
    ];
    const KINDS: &[&[u8]] = &[
        b"class",
        b"struct",
        b"union",
        b"interface",
        b"namespace",
        b"record",
        b"object",
        b"trait",
        b"protocol",
        b"extension",
    ];
    let mut s = skip_ws(line);
    loop {
        if let Some(after_tpl) = s.strip_prefix(b"template") {
            let after_ws = skip_ws(after_tpl);
            if let Some(after_lt) = after_ws.strip_prefix(b"<")
                && let Some(gt) = memchr::memchr(b'>', after_lt)
                && after_lt.get(gt + 1).is_some_and(|&b| is_ascii_ws(b))
            {
                s = skip_ws(&after_lt[gt + 1..]);
                continue;
            }
        }
        let mut matched_mod = false;
        for &m in MODS {
            if let Some(rest) = strip_kw(s, m) {
                s = rest;
                matched_mod = true;
                break;
            }
        }
        if !matched_mod {
            break;
        }
    }
    let after_kind = if let Some(rest) = strip_kw(s, b"enum") {
        strip_kw(rest, b"class").unwrap_or(rest)
    } else {
        let mut found = None;
        for &k in KINDS {
            if let Some(rest) = strip_kw(s, k) {
                found = Some(rest);
                break;
            }
        }
        found?
    };
    let (name, tail) = take_word(after_kind)?;
    let tail = trim_end_ws(tail);
    let tail = tail.strip_suffix(b"{").unwrap_or(tail);
    if memchr::memchr3(b';', b'(', b')', tail).is_some() {
        return None;
    }
    Some((name, false))
}

#[inline]
fn is_c_prefix_byte(b: u8) -> bool {
    is_word(b)
        || is_ascii_ws(b)
        || matches!(
            b,
            b':' | b'<' | b'>' | b',' | b'*' | b'&' | b'[' | b']' | b'~'
        )
}

#[inline]
fn is_c_return_end(b: u8) -> bool {
    is_word(b) || matches!(b, b'>' | b'*' | b'&' | b']')
}

fn match_c(line: &[u8]) -> Option<(&[u8], bool)> {
    if let Some(hit) = match_c_like(line) {
        return Some(hit);
    }
    let s0 = skip_ws(line);
    if s0.starts_with(b"#") || s0.starts_with(b"//") {
        return None;
    }
    for kw in [b"return".as_slice(), b"else", b"typedef"] {
        if let Some(rest) = s0.strip_prefix(kw)
            && rest.first().is_none_or(|&b| !is_word(b))
        {
            return None;
        }
    }
    let paren = memchr::memchr(b'(', line)?;
    if memchr::memchr(b';', &line[paren + 1..]).is_some() {
        return None;
    }
    let before = trim_end_ws(&line[..paren]);
    if !before.iter().all(|&b| is_c_prefix_byte(b)) {
        return None;
    }
    // Find maximal `[\w:~]+` at the end of `before`.
    let mut name_start = before.len();
    while name_start > 0
        && (is_word(before[name_start - 1]) || matches!(before[name_start - 1], b':' | b'~'))
    {
        name_start -= 1;
    }
    if name_start == before.len() {
        return None;
    }
    let name = &before[name_start..];
    if is_not_call(name) {
        return None;
    }
    // Preceding `[*&]*`, then `\s+`, then `[\w>*&\]]`.
    let mut p = name_start;
    while p > 0 && matches!(before[p - 1], b'*' | b'&') {
        p -= 1;
    }
    let ws_end = p;
    while p > 0 && is_ascii_ws(before[p - 1]) {
        p -= 1;
    }
    if p == ws_end || p == 0 || !is_c_return_end(before[p - 1]) {
        return None;
    }
    Some((name, true))
}

fn match_java(line: &[u8]) -> Option<(&[u8], bool)> {
    if let Some(hit) = match_c_like(line) {
        return Some(hit);
    }
    const MODS: &[&[u8]] = &[
        b"public",
        b"private",
        b"protected",
        b"internal",
        b"static",
        b"final",
        b"abstract",
        b"virtual",
        b"override",
        b"async",
        b"synchronized",
        b"sealed",
        b"unsafe",
        b"extern",
    ];
    let mut s = skip_ws(line);
    // `(?:@\w+\s+)*`
    while let Some(after_at) = s.strip_prefix(b"@") {
        let Some((_, rest)) = take_word(after_at) else {
            break;
        };
        if !rest.first().is_some_and(|&b| is_ascii_ws(b)) {
            break;
        }
        s = skip_ws(rest);
    }
    // At least one modifier.
    let mut mod_count = 0usize;
    loop {
        let mut matched = false;
        for &m in MODS {
            if let Some(rest) = strip_kw(s, m) {
                s = rest;
                mod_count += 1;
                matched = true;
                break;
            }
        }
        if !matched {
            break;
        }
    }
    if mod_count == 0 {
        return None;
    }
    // Optional `<[^>]*>\s*`
    if let Some(after_lt) = s.strip_prefix(b"<")
        && let Some(gt) = memchr::memchr(b'>', after_lt)
    {
        s = skip_ws(&after_lt[gt + 1..]);
    }
    // Try direct `NOT_CALLS(\w+)\s*\([^;=]*$` (constructor) or return-type + `\s+` + name.
    if let Some(name) = java_method_tail(s) {
        return Some((name, true));
    }
    let (_, after_ret) = take_while(s, |b| {
        is_word(b) || matches!(b, b'<' | b'>' | b'[' | b']' | b',' | b'.' | b'?')
    })?;
    if !after_ret.first().is_some_and(|&b| is_ascii_ws(b)) {
        return None;
    }
    let name = java_method_tail(skip_ws(after_ret))?;
    Some((name, true))
}

fn java_method_tail(s: &[u8]) -> Option<&[u8]> {
    if is_not_call(s) {
        return None;
    }
    let (name, rest) = take_word(s)?;
    let rest = skip_ws(rest);
    let after_open = rest.strip_prefix(b"(")?;
    if memchr::memchr2(b';', b'=', after_open).is_some() {
        return None;
    }
    Some(name)
}

fn match_fun(line: &[u8]) -> Option<(&[u8], bool)> {
    if let Some(hit) = match_c_like(line) {
        return Some(hit);
    }
    // `^\s*(?:(?:@\w+|\w+(?:\([^)]*\))?)\s+)*(?:fun|func|def)\s+(?:<[^>]*>\s*)?([\w.]+)`
    let mut s = skip_ws(line);
    let mut best: Option<&[u8]> = None;
    loop {
        for kw in [b"fun".as_slice(), b"func", b"def"] {
            if let Some(mut rest) = strip_kw(s, kw) {
                if let Some(after_lt) = rest.strip_prefix(b"<")
                    && let Some(gt) = memchr::memchr(b'>', after_lt)
                {
                    rest = skip_ws(&after_lt[gt + 1..]);
                }
                if let Some((name, _)) = take_while(rest, |b| is_word(b) || b == b'.') {
                    best = Some(name);
                }
            }
        }
        // Try advancing past one prefix token (`@\w+` or `\w+(?:\([^)]*\))?`) + `\s+`.
        let after_tok = if let Some(after_at) = s.strip_prefix(b"@") {
            let Some((_, rest)) = take_word(after_at) else {
                break;
            };
            rest
        } else if let Some((_, mut rest)) = take_word(s) {
            if let Some(after_open) = rest.strip_prefix(b"(") {
                let Some(close) = memchr::memchr(b')', after_open) else {
                    break;
                };
                rest = &after_open[close + 1..];
            }
            rest
        } else {
            break;
        };
        if !after_tok.first().is_some_and(|&b| is_ascii_ws(b)) {
            break;
        }
        s = skip_ws(after_tok);
    }
    best.map(|name| (name, true))
}

fn strip_julia_macros(mut s: &[u8]) -> &[u8] {
    while let Some(after_at) = s.strip_prefix(b"@") {
        let Some((_, rest)) = take_word(after_at) else {
            break;
        };
        if !rest.first().is_some_and(|&b| is_ascii_ws(b)) {
            break;
        }
        s = skip_ws(rest);
    }
    s
}

fn match_julia(line: &[u8]) -> Option<(&[u8], bool)> {
    let s = strip_julia_macros(skip_ws(line));
    if let Some(rest) = strip_kw(s, b"function")
        && let Some((name, _)) = take_while(rest, |b| is_word(b) || matches!(b, b'.' | b'!'))
    {
        return Some((name, true));
    }
    if let Some(rest) = strip_kw(s, b"macro")
        && let Some((name, _)) = take_word(rest)
    {
        return Some((name, true));
    }
    if let Some(rest) = strip_kw(s, b"mutable")
        && let Some(rest) = strip_kw(rest, b"struct")
        && let Some((name, _)) = take_word(rest)
    {
        return Some((name, false));
    }
    for (first, second) in [
        (b"abstract".as_slice(), b"type".as_slice()),
        (b"primitive", b"type"),
    ] {
        if let Some(rest) = strip_kw(s, first)
            && let Some(rest) = strip_kw(rest, second)
            && let Some((name, _)) = take_word(rest)
        {
            return Some((name, false));
        }
    }
    for kw in [b"struct".as_slice(), b"module", b"baremodule"] {
        if let Some(rest) = strip_kw(s, kw)
            && let Some((name, _)) = take_word(rest)
        {
            return Some((name, false));
        }
    }
    // 4. `^(?:@\w+\s+)*([\w.!]+)\([^=]*\)\s*(?:::\s*\S+\s*)?(?:where\s+[^=]+)?=(?!=)`
    let s0 = strip_julia_macros(line);
    let (name, rest) = take_while(s0, |b| is_word(b) || matches!(b, b'.' | b'!'))?;
    let after_open = rest.strip_prefix(b"(")?;
    let eq = memchr::memchr(b'=', after_open)?;
    if after_open.get(eq + 1) == Some(&b'=') {
        return None;
    }
    // Everything before `=` must end with `)\s*(::\s*\S+\s*)?(where\s+[^=]+)?`.
    let before_eq = &after_open[..eq];
    // Try each `)` in `before_eq` from right to left (greedy `[^=]*`).
    let mut pos = before_eq.len();
    while let Some(close) = memchr::memrchr(b')', &before_eq[..pos]) {
        let mut after_close = skip_ws(&before_eq[close + 1..]);
        if let Some(after_colons) = after_close.strip_prefix(b"::") {
            let after_colons = skip_ws(after_colons);
            let mut i = 0;
            while i < after_colons.len() && !is_ascii_ws(after_colons[i]) {
                i += 1;
            }
            if i > 0 {
                after_close = skip_ws(&after_colons[i..]);
            }
        }
        if after_close.is_empty() {
            return Some((name, true));
        }
        if let Some(after_where) = strip_kw(after_close, b"where")
            && !after_where.is_empty()
        {
            return Some((name, true));
        }
        pos = close;
    }
    None
}

fn match_ruby(line: &[u8]) -> Option<(&[u8], bool)> {
    let s = skip_ws(line);
    if let Some(rest) = strip_kw(s, b"def")
        && let Some((name, _)) = take_while(rest, |b| is_word(b) || matches!(b, b'.' | b'?' | b'!'))
    {
        return Some((name, true));
    }
    for kw in [b"class".as_slice(), b"module"] {
        if let Some(rest) = strip_kw(s, kw)
            && let Some((name, _)) = take_while(rest, |b| is_word(b) || b == b':')
        {
            return Some((name, false));
        }
    }
    None
}

fn match_php(line: &[u8]) -> Option<(&[u8], bool)> {
    const FN_MODS: &[&[u8]] = &[
        b"public",
        b"private",
        b"protected",
        b"static",
        b"final",
        b"abstract",
    ];
    let s0 = skip_ws(line);
    let mut s = s0;
    loop {
        let mut matched = false;
        for &m in FN_MODS {
            if let Some(rest) = strip_kw(s, m) {
                s = rest;
                matched = true;
                break;
            }
        }
        if !matched {
            break;
        }
    }
    if let Some(mut rest) = strip_kw(s, b"function") {
        if let Some(after_amp) = rest.strip_prefix(b"&") {
            rest = after_amp;
        }
        if let Some((name, _)) = take_word(rest) {
            return Some((name, true));
        }
    }
    let mut s2 = s0;
    while let Some(rest) = strip_kw(s2, b"final").or_else(|| strip_kw(s2, b"abstract")) {
        s2 = rest;
    }
    for kw in [b"class".as_slice(), b"interface", b"trait", b"enum"] {
        if let Some(rest) = strip_kw(s2, kw)
            && let Some((name, _)) = take_word(rest)
        {
            return Some((name, false));
        }
    }
    None
}

fn match_lua(line: &[u8]) -> Option<(&[u8], bool)> {
    let s = skip_ws(line);
    let s = strip_kw(s, b"local").unwrap_or(s);
    if let Some(rest) = strip_kw(s, b"function")
        && let Some((name, _)) = take_while(rest, |b| is_word(b) || matches!(b, b'.' | b':'))
    {
        return Some((name, true));
    }
    let (name, tail) = take_while(s, |b| is_word(b) || b == b'.')?;
    let tail = skip_ws(tail).strip_prefix(b"=")?;
    let rhs = skip_ws(tail);
    if let Some(rest) = rhs.strip_prefix(b"function")
        && rest.first().is_none_or(|&b| !is_word(b))
    {
        return Some((name, true));
    }
    None
}

fn match_matlab(line: &[u8]) -> Option<(&[u8], bool)> {
    let s = skip_ws(line);
    if let Some(rest) = strip_kw(s, b"function") {
        let target = if let Some(eq) = memchr::memchr(b'=', rest)
            && memchr::memchr(b'(', &rest[..eq]).is_none()
        {
            skip_ws(&rest[eq + 1..])
        } else {
            rest
        };
        if let Some((name, _)) = take_word(target) {
            return Some((name, true));
        }
    }
    if let Some(rest) = strip_kw(s, b"classdef")
        && let Some((name, _)) = take_word(rest)
    {
        return Some((name, false));
    }
    None
}

fn match_sql(line: &[u8]) -> Option<(&[u8], bool)> {
    let mut s = strip_kw_ci(skip_ws(line), b"create")?;
    if let Some(after_or) = strip_kw_ci(s, b"or")
        && let Some(after_rep) = strip_kw_ci(after_or, b"replace")
    {
        s = after_rep;
    }
    if let Some(after_temp) = strip_kw_ci(s, b"temporary").or_else(|| strip_kw_ci(s, b"temp")) {
        s = after_temp;
    }
    if let Some(after_uniq) = strip_kw_ci(s, b"unique") {
        s = after_uniq;
    }
    let mut after_kind = None;
    if let Some(after_mat) = strip_kw_ci(s, b"materialized")
        && let Some(after_view) = strip_kw_ci(after_mat, b"view")
    {
        after_kind = Some(after_view);
    }
    if after_kind.is_none() {
        for kw in [
            b"table".as_slice(),
            b"view",
            b"function",
            b"procedure",
            b"index",
            b"trigger",
            b"macro",
        ] {
            if let Some(rest) = strip_kw_ci(s, kw) {
                after_kind = Some(rest);
                break;
            }
        }
    }
    let mut rest = after_kind?;
    if let Some(a) = strip_kw_ci(rest, b"if")
        && let Some(b) = strip_kw_ci(a, b"not")
        && let Some(c) = strip_kw_ci(b, b"exists")
    {
        rest = c;
    }
    if matches!(rest.first(), Some(b'"' | b'`' | b'[')) {
        rest = &rest[1..];
    }
    let (name, _) = take_while(rest, |b| is_word(b) || b == b'.')?;
    Some((name, false))
}

fn match_lean(line: &[u8]) -> Option<(&[u8], bool)> {
    const MODS: &[&[u8]] = &[
        b"private",
        b"protected",
        b"noncomputable",
        b"partial",
        b"unsafe",
    ];
    const KINDS: &[&[u8]] = &[
        b"theorem",
        b"lemma",
        b"def",
        b"abbrev",
        b"structure",
        b"inductive",
        b"class",
        b"instance",
        b"axiom",
        b"namespace",
    ];
    let mut s = skip_ws(line);
    // `(?:@\[[^\]]*\]\s*)*`
    while let Some(after_attr) = s.strip_prefix(b"@[") {
        let Some(close) = memchr::memchr(b']', after_attr) else {
            break;
        };
        s = skip_ws(&after_attr[close + 1..]);
    }
    loop {
        let mut matched = false;
        for &m in MODS {
            if let Some(rest) = strip_kw(s, m) {
                s = rest;
                matched = true;
                break;
            }
        }
        if !matched {
            break;
        }
    }
    let mut rest = None;
    for &k in KINDS {
        if let Some(r) = strip_kw(s, k) {
            rest = Some(r);
            break;
        }
    }
    let rest = rest?;
    // `([\w.'«»]+)` where `«` = [0xC2, 0xAB] and `»` = [0xC2, 0xBB]
    let mut i = 0;
    while i < rest.len() {
        let b = rest[i];
        if is_word(b) || b == b'.' || b == b'\'' {
            i += 1;
        } else if b == 0xC2 && matches!(rest.get(i + 1), Some(0xAB | 0xBB)) {
            i += 2;
        } else {
            break;
        }
    }
    if i > 0 {
        Some((&rest[..i], false))
    } else {
        None
    }
}

#[inline]
fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    let first = needle[0];
    let mut pos = 0;
    while let Some(rel) = memchr::memchr(first, &haystack[pos..]) {
        let at = pos + rel;
        if haystack.get(at..at + needle.len()) == Some(needle) {
            return Some(at);
        }
        pos = at + 1;
    }
    None
}

fn left_open<'a>(line: &[u8], opens: &[&'a [u8]]) -> Option<&'a [u8]> {
    let mut at = 0;
    while at < line.len() {
        let mut best: Option<(usize, &[u8])> = None;
        for &o in opens {
            if let Some(rel) = find_subslice(&line[at..], o) {
                let found = at + rel;
                if best.is_none_or(|(prev, _)| found < prev) {
                    best = Some((found, o));
                }
            }
        }
        let (next, mark) = best?;
        let before = &line[..next];
        if mark == b"/*" {
            if find_subslice(before, b"//").is_some()
                || memchr::memchr3(b'"', b'\'', b'`', before).is_some()
            {
                return None;
            }
        } else if memchr::memchr(b'#', before).is_some() {
            return None;
        }
        let close: &[u8] = if mark == b"/*" { b"*/" } else { mark };
        let after = next + mark.len();
        let Some(rel_end) = find_subslice(&line[after..], close) else {
            return Some(close);
        };
        at = after + rel_end + close.len();
    }
    None
}
