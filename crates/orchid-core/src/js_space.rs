/// Whitespace as JavaScript's `\s` and `trim` have it: BOM is, NEXT LINE isn't.
/// `orchid-text-wasm` builds this file too.
pub fn js_space(c: char) -> bool {
    c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')
}
