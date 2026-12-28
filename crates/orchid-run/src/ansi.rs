//! Terminal ANSI SGR and carriage-return handling for cell and run outputs.
//! Collapses `\r`-overprinted progress bars before budgeting/IPC and pre-parses
//! styled `AnsiPart`s in Rust.

use std::borrow::Cow;

use serde::{Deserialize, Serialize};

const COLOURS: [Option<&str>; 8] = [
    None, // 30 / 90: black uses the theme text colour
    Some("red"),
    Some("green"),
    Some("yellow"),
    Some("blue"),
    Some("magenta"),
    Some("cyan"),
    None, // 37 / 97: white uses the theme text colour
];

/// A stretch of text with the CSS class for its ANSI SGR colour/weight, if any.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct AnsiPart {
    pub text: String,
    pub cls: Option<String>,
}

struct Part {
    text: String,
    cls: Option<&'static str>,
}

impl From<Part> for AnsiPart {
    fn from(p: Part) -> Self {
        AnsiPart {
            text: p.text,
            cls: p.cls.map(str::to_string),
        }
    }
}

fn cls_of(colour: Option<&'static str>, bold: bool) -> Option<&'static str> {
    match (colour, bold) {
        (Some("red"), false) => Some("ansi-red"),
        (Some("green"), false) => Some("ansi-green"),
        (Some("yellow"), false) => Some("ansi-yellow"),
        (Some("blue"), false) => Some("ansi-blue"),
        (Some("magenta"), false) => Some("ansi-magenta"),
        (Some("cyan"), false) => Some("ansi-cyan"),
        (Some("red"), true) => Some("ansi-red ansi-bold"),
        (Some("green"), true) => Some("ansi-green ansi-bold"),
        (Some("yellow"), true) => Some("ansi-yellow ansi-bold"),
        (Some("blue"), true) => Some("ansi-blue ansi-bold"),
        (Some("magenta"), true) => Some("ansi-magenta ansi-bold"),
        (Some("cyan"), true) => Some("ansi-cyan ansi-bold"),
        (Some(_), _) => None,
        (None, true) => Some("ansi-bold"),
        (None, false) => None,
    }
}

/// JavaScript's `\s`: Unicode White_Space plus U+FEFF.
fn is_js_space(c: char) -> bool {
    c.is_whitespace() || c == '\u{feff}'
}

fn any_non_space(s: &str) -> bool {
    s.chars().any(|c| !is_js_space(c))
}

/// Next CSI escape: ESC `[`, parameter bytes `0x30..=0x3F`, intermediate bytes
/// `0x20..=0x2F`, one final byte `0x40..=0x7E`.
fn next_escape(text: &str, from: usize) -> Option<(usize, usize, &str, u8)> {
    let bytes = text.as_bytes();
    let mut i = from;
    while i + 1 < bytes.len() {
        let rel = bytes[i..bytes.len() - 1].iter().position(|&b| b == 0x1b)?;
        i += rel;
        if bytes[i + 1] == b'[' {
            let mut j = i + 2;
            while j < bytes.len() && (0x30..=0x3f).contains(&bytes[j]) {
                j += 1;
            }
            let params_end = j;
            while j < bytes.len() && (0x20..=0x2f).contains(&bytes[j]) {
                j += 1;
            }
            if j < bytes.len() && (0x40..=0x7e).contains(&bytes[j]) {
                return Some((i, j + 1, &text[i + 2..params_end], bytes[j]));
            }
        }
        i += 1;
    }
    None
}

fn has_ink(s: &str, from: usize, to: usize) -> bool {
    let bytes = s.as_bytes();
    let mut i = from;
    while i < to {
        let ch = bytes[i];
        if ch > 32 && ch < 127 {
            return true;
        }
        if ch >= 127 {
            return any_non_space(&s[i..to]);
        }
        if ch != 32 && !(9..=13).contains(&ch) {
            return true;
        }
        i += 1;
    }
    false
}

/// Whether `line` would show anything, without allocating a stripped copy.
fn visible(line: &str) -> bool {
    if !line.contains('\u{1b}') {
        return any_non_space(line);
    }
    let mut at = 0;
    while let Some((m_start, m_end, _, _)) = next_escape(line, at) {
        if m_start > at && has_ink(line, at, m_start) {
            return true;
        }
        at = m_end;
    }
    at < line.len() && has_ink(line, at, line.len())
}

/// Byte offset of the first visible line in `text` (or `text.len()` if none).
fn first_visible_line_offset(text: &str) -> usize {
    let bytes = text.as_bytes();
    let mut from = 0;
    while from < bytes.len() {
        let end = bytes[from..]
            .iter()
            .position(|&b| b == b'\n')
            .map_or(bytes.len(), |nl| from + nl + 1);
        if visible(&text[from..end]) {
            return from;
        }
        from = end;
    }
    bytes.len()
}

fn rfind_byte(bytes: &[u8], from_index: usize, needle: u8) -> Option<usize> {
    let end = (from_index + 1).min(bytes.len());
    bytes[..end].iter().rposition(|&b| b == needle)
}

/// What a terminal shows of `text`: each line keeps only what was written
/// after its last carriage return (progress bars redraw a line this way).
pub fn overprinted(text: &str) -> Cow<'_, str> {
    if !text.contains('\r') {
        return Cow::Borrowed(text);
    }
    let mut out = String::with_capacity(text.len());
    let mut first = true;
    for line in text.split('\n') {
        if !first {
            out.push('\n');
        }
        first = false;
        let shown = line.trim_end_matches('\r');
        out.push_str(match shown.rfind('\r') {
            Some(i) => &shown[i + 1..],
            None => shown,
        });
    }
    Cow::Owned(out)
}

/// Collapses `\r`-overprinted frames inside one streamed chunk while remaining
/// exact across arbitrary chunk boundaries.
///
/// `open_line` is true when the previous chunk did not end with `\n`: if the
/// first line of `text` contains `\r`, a single leading `\r` is preserved so
/// downstream `AnsiStream` still overwrites the previous chunk's unfinished tail.
pub fn collapse_overprinted_chunk(text: &str, open_line: bool) -> Cow<'_, str> {
    if !text.contains('\r') {
        return Cow::Borrowed(text);
    }
    let cut = text.rfind('\n').map(|i| i + 1).unwrap_or(0);
    let mut out = String::with_capacity(text.len().min(4096));

    if cut > 0 {
        for (idx, line) in text[..cut].split_inclusive('\n').enumerate() {
            let body = &line[..line.len() - 1];
            let shown = body.trim_end_matches('\r');
            if let Some(i) = shown.rfind('\r') {
                if idx == 0 && open_line {
                    out.push('\r');
                }
                out.push_str(&shown[i + 1..]);
            } else {
                out.push_str(shown);
            }
            out.push('\n');
        }
    }

    let tail = &text[cut..];
    if !tail.is_empty() {
        if !tail.contains('\r') {
            out.push_str(tail);
        } else {
            let trimmed = tail.trim_end_matches('\r');
            if trimmed.is_empty() {
                out.push('\r');
            } else if let Some(r) = trimmed.rfind('\r') {
                // Keep the `\r` before the last redrawn frame (and any trailing `\r`s
                // collapsed to one) so it still overwrites an earlier chunk's tail.
                let after = &tail[r..];
                let core = after.trim_end_matches('\r');
                out.push_str(core);
                if after.len() > core.len() {
                    out.push('\r');
                }
            } else {
                // Trailing `\r`(s) only: keep the content plus one trailing `\r`.
                out.push_str(trimmed);
                out.push('\r');
            }
        }
    }

    Cow::Owned(out)
}

#[derive(Clone, Default)]
pub struct AnsiStyle {
    colour: Option<&'static str>,
    bold: bool,
    cls: Option<&'static str>,
}

impl AnsiStyle {
    pub fn new() -> Self {
        Self::default()
    }

    fn parts_internal(&mut self, text: &str) -> Vec<Part> {
        if text.is_empty() {
            return Vec::new();
        }
        if !text.contains('\u{1b}') {
            return vec![Part {
                text: text.to_string(),
                cls: self.cls,
            }];
        }
        let mut parts: Vec<Part> = Vec::new();
        macro_rules! push {
            ($t:expr) => {{
                let t: &str = $t;
                if !t.is_empty() {
                    match parts.last_mut() {
                        Some(last) if last.cls == self.cls => last.text.push_str(t),
                        _ => parts.push(Part {
                            text: t.to_string(),
                            cls: self.cls,
                        }),
                    }
                }
            }};
        }
        let mut at = 0;
        while let Some((m_start, m_end, params, final_byte)) = next_escape(text, at) {
            push!(&text[at..m_start]);
            at = m_end;
            if final_byte != b'm' {
                continue;
            }
            if !params.bytes().all(|ch| ch == b';' || ch.is_ascii_digit()) {
                continue;
            }
            if params.is_empty() {
                self.colour = None;
                self.bold = false;
                self.cls = None;
                continue;
            }
            let pb = params.as_bytes();
            let mut pos = 0;
            let mut more = true;
            macro_rules! next_code {
                () => {{
                    let mut n: u64 = 0;
                    let mut ended_on_separator = false;
                    while pos < pb.len() {
                        let ch = pb[pos];
                        pos += 1;
                        if ch == b';' {
                            ended_on_separator = true;
                            break;
                        }
                        n = n.saturating_mul(10).saturating_add((ch - b'0') as u64);
                    }
                    more = ended_on_separator;
                    n
                }};
            }
            while more {
                let code = next_code!();
                if code == 38 || code == 48 {
                    if more {
                        let next = next_code!();
                        let mut skip = if next == 5 {
                            1
                        } else if next == 2 {
                            3
                        } else {
                            0
                        };
                        while skip > 0 && more {
                            next_code!();
                            skip -= 1;
                        }
                    }
                } else if code == 0 {
                    self.colour = None;
                    self.bold = false;
                } else if code == 1 {
                    self.bold = true;
                } else if code == 22 {
                    self.bold = false;
                } else if code == 39 {
                    self.colour = None;
                } else if (30..=37).contains(&code) {
                    self.colour = COLOURS[(code - 30) as usize];
                } else if (90..=97).contains(&code) {
                    self.colour = COLOURS[(code - 90) as usize];
                }
            }
            self.cls = cls_of(self.colour, self.bold);
        }
        push!(&text[at..]);
        parts
    }

    #[cfg(test)]
    fn parts(&mut self, text: &str) -> Vec<AnsiPart> {
        self.parts_internal(text)
            .into_iter()
            .map(AnsiPart::from)
            .collect()
    }
}

/// `text` as styled parts, starting from unstyled text.
#[cfg(test)]
fn ansi_parts(text: &str) -> Vec<AnsiPart> {
    AnsiStyle::new().parts(text)
}

#[derive(Default)]
pub struct AnsiStream {
    done: Vec<Vec<Part>>,
    has_done: bool,
    tail: Vec<Part>,
    style: AnsiStyle,
    rest: String,
    held: String,
}

impl AnsiStream {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn add(&mut self, text: &str) {
        if self.rest.is_empty() {
            let cut = text.rfind('\n').map(|i| i + 1).unwrap_or(0);
            if cut > 0 {
                let finished = overprinted(&text[..cut]);
                self.finish(&finished);
            }
            let mut rest = &text[cut..];
            let mut shown = rest;
            if rest.contains('\r') {
                let trimmed = rest.trim_end_matches('\r');
                if let Some(r) = trimmed.rfind('\r') {
                    rest = &rest[r + 1..];
                    shown = &trimmed[r + 1..];
                } else {
                    shown = trimmed;
                }
            }
            if !rest.is_empty() {
                self.rest.push_str(rest);
            }
            let seen = !shown.is_empty() && visible(shown);
            if seen {
                self.reveal("");
            }
            self.tail = if seen {
                self.style.clone().parts_internal(shown)
            } else {
                Vec::new()
            };
            return;
        }

        let mut buf = std::mem::take(&mut self.rest);
        let prev_len = buf.len();
        buf.push_str(text);
        // `self.rest` never contains '\n', so any '\n' must lie in `text`.
        let cut = text.rfind('\n').map(|i| prev_len + i + 1).unwrap_or(0);
        if cut > 0 {
            let finished = overprinted(&buf[..cut]);
            self.finish(&finished);
        }
        let mut rest_start = cut;
        let mut shown_end = buf.len();
        if buf[rest_start..].contains('\r') {
            while shown_end > rest_start && buf.as_bytes()[shown_end - 1] == b'\r' {
                shown_end -= 1;
            }
            if let Some(r) = buf[rest_start..shown_end].rfind('\r') {
                rest_start += r + 1;
            }
        }
        let shown = &buf[rest_start..shown_end];
        let seen = !shown.is_empty() && visible(shown);
        if seen {
            self.reveal("");
        }
        self.tail = if seen {
            self.style.clone().parts_internal(shown)
        } else {
            Vec::new()
        };
        if rest_start == buf.len() {
            buf.clear();
        } else if rest_start > 0 {
            buf.drain(..rest_start);
        }
        self.rest = buf;
    }

    fn finish(&mut self, text: &str) {
        let bytes = text.as_bytes();
        let mut split_at = text.len();
        while split_at > 0 {
            let prev = if split_at <= 1 {
                0
            } else {
                rfind_byte(bytes, split_at - 2, b'\n')
                    .map(|i| i + 1)
                    .unwrap_or(0)
            };
            if visible(&text[prev..split_at]) {
                break;
            }
            split_at = prev;
        }
        if split_at > 0 {
            let s = if split_at == text.len() {
                text
            } else {
                &text[..split_at]
            };
            self.reveal(s);
        }
        if split_at < text.len() {
            self.held.push_str(if split_at == 0 {
                text
            } else {
                &text[split_at..]
            });
        }
    }

    fn reveal(&mut self, text: &str) {
        let all_owned;
        let mut all: &str = if self.held.is_empty() {
            text
        } else {
            all_owned = format!("{}{}", self.held, text);
            &all_owned
        };
        self.held.clear();
        if !self.has_done && !all.is_empty() {
            let cut = first_visible_line_offset(all);
            if cut > 0 {
                self.style.parts_internal(&all[..cut]);
                all = &all[cut..];
            }
        }
        if !all.is_empty() {
            self.done.push(self.style.parts_internal(all));
            self.has_done = true;
        }
    }

    pub fn add_delta(&mut self, text: &str) -> (Vec<Vec<AnsiPart>>, Vec<AnsiPart>) {
        self.add(text);
        let lines = self
            .done
            .drain(..)
            .map(|run| run.into_iter().map(AnsiPart::from).collect())
            .collect();
        let tail = self
            .tail
            .iter()
            .map(|p| AnsiPart {
                text: p.text.clone(),
                cls: p.cls.map(str::to_string),
            })
            .collect();
        (lines, tail)
    }

    pub fn into_parts(self) -> Vec<AnsiPart> {
        let total = self.done.iter().map(Vec::len).sum::<usize>() + self.tail.len();
        let mut out = Vec::with_capacity(total);
        for run in self.done {
            for part in run {
                out.push(AnsiPart::from(part));
            }
        }
        for part in self.tail {
            out.push(AnsiPart::from(part));
        }
        out
    }
}

/// Finished text as styled parts, without blank lines at its start or end.
pub fn trimmed_parts(text: &str) -> Vec<AnsiPart> {
    let mut stream = AnsiStream::new();
    stream.add(text);
    stream.into_parts()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn part(text: &str, cls: Option<&str>) -> AnsiPart {
        AnsiPart {
            text: text.to_string(),
            cls: cls.map(str::to_string),
        }
    }

    #[test]
    fn parses_sgr_colours_bold_and_extended_skips() {
        assert_eq!(
            ansi_parts("\u{1b}[1;31merr\u{1b}[22m plain\u{1b}[0m ok"),
            vec![
                part("err", Some("ansi-red ansi-bold")),
                part(" plain", Some("ansi-red")),
                part(" ok", None),
            ]
        );
        // 256-colour and truecolour foreground/background are skipped cleanly
        assert_eq!(
            ansi_parts("\u{1b}[38;5;196;1mhi\u{1b}[48;2;1;2;3;32mgo\u{1b}[m"),
            vec![
                part("hi", Some("ansi-bold")),
                part("go", Some("ansi-green ansi-bold")),
            ]
        );
        assert_eq!(
            ansi_parts("\u{1b}[38;5;241mx\u{1b}[0m"),
            vec![part("x", None)]
        );
        assert_eq!(ansi_parts("\u{1b}[38;5;0mx"), vec![part("x", None)]);
        assert_eq!(ansi_parts("\u{1b}[38;5;34mx"), vec![part("x", None)]);
        assert_eq!(
            ansi_parts("\u{1b}[1;38;2;10;20;30my"),
            vec![part("y", Some("ansi-bold"))]
        );
        assert_eq!(
            ansi_parts("\u{1b}[31;48;5;1;1mx"),
            vec![part("x", Some("ansi-red ansi-bold"))]
        );
        // Bright colours map to their base class; unknown codes do nothing
        assert_eq!(ansi_parts("\u{1b}[91mz"), vec![part("z", Some("ansi-red"))]);
        assert_eq!(ansi_parts("\u{1b}[61mz"), vec![part("z", None)]);
        // Private-mode CSI and erase sequences are dropped; bare ESC[m resets
        assert_eq!(ansi_parts("\u{1b}[?25lq"), vec![part("q", None)]);
        assert_eq!(
            ansi_parts("a\u{1b}[?1049h\u{1b}[2Jb"),
            vec![part("ab", None)]
        );
        assert_eq!(
            ansi_parts("\u{1b}[1;32mok\u{1b}[39m!\u{1b}[2K"),
            vec![
                part("ok", Some("ansi-green ansi-bold")),
                part("!", Some("ansi-bold")),
            ]
        );
        assert_eq!(
            ansi_parts("\u{1b}[1;31ma\u{1b}[mb"),
            vec![part("a", Some("ansi-red ansi-bold")), part("b", None)]
        );
    }

    #[test]
    fn overprinted_keeps_last_frame_per_line() {
        assert_eq!(overprinted("plain\nline"), "plain\nline");
        assert_eq!(overprinted("10%\r50%\r100%\ndone\n"), "100%\ndone\n");
        assert_eq!(overprinted("still going 50%\r"), "still going 50%");
        assert_eq!(overprinted("windows\r\nline"), "windows\nline");
        assert_eq!(overprinted("done\r\r\n"), "done\n");
    }

    #[test]
    fn trimmed_parts_drops_leading_and_trailing_blank_lines_preserving_style() {
        assert_eq!(
            trimmed_parts("\u{1b}[31m\n  \nhello\n\n  \n"),
            vec![part("hello\n", Some("ansi-red"))]
        );
        assert_eq!(
            trimmed_parts("\u{1b}[31m\nred\n\n"),
            vec![part("red\n", Some("ansi-red"))]
        );
    }

    #[test]
    fn stream_add_delta_tracks_blank_lines_and_progress_bars() {
        let mut bar = AnsiStream::new();
        for i in 0..=100 {
            let (lines, tail) = bar.add_delta(&format!("{i}%\r"));
            assert!(lines.is_empty());
            assert_eq!(tail, vec![part(&format!("{i}%"), None)]);
        }

        let mut held = AnsiStream::new();
        let (l1, t1) = held.add_delta("a\n\n");
        assert_eq!(l1, vec![vec![part("a\n", None)]]);
        assert!(t1.is_empty());
        let (l2, t2) = held.add_delta("b");
        assert_eq!(l2, vec![vec![part("\n", None)]]);
        assert_eq!(t2, vec![part("b", None)]);

        let mut split = AnsiStream::new();
        let (s1, st1) = split.add_delta("\u{1b}[31mone\ntw");
        assert_eq!(s1, vec![vec![part("one\n", Some("ansi-red"))]]);
        assert_eq!(st1, vec![part("tw", Some("ansi-red"))]);
        let (s2, st2) = split.add_delta("o\u{1b}[0m\nthr");
        assert_eq!(
            s2,
            vec![vec![part("two", Some("ansi-red")), part("\n", None)]]
        );
        assert_eq!(st2, vec![part("thr", None)]);
    }

    #[test]
    fn collapse_overprinted_chunk_matches_raw_stream_for_every_split() {
        let samples = [
            "0%\r50%\r100%\n",
            "hello\rworld\r\nnext\r\rline",
            "\u{1b}[34m0%\r\u{1b}[34m50%\r\u{1b}[32m100%\u{1b}[0m\n\n",
            "a\rb\rc\rd",
            "first\r\r\rsecond\nthird\r",
        ];
        for sample in samples {
            let expected = trimmed_parts(sample);
            // Try every single 2-chunk and 3-chunk split at char boundaries.
            let bounds: Vec<usize> = sample
                .char_indices()
                .map(|(i, _)| i)
                .chain(std::iter::once(sample.len()))
                .collect();
            for &i in &bounds {
                let chunks = [&sample[..i], &sample[i..]];
                let mut stream = AnsiStream::new();
                let mut open_line = false;
                for c in chunks {
                    let collapsed = collapse_overprinted_chunk(c, open_line);
                    if !collapsed.is_empty() {
                        open_line = !collapsed.ends_with('\n');
                    }
                    stream.add(&collapsed);
                }
                assert_eq!(
                    stream.into_parts(),
                    expected,
                    "mismatch on sample={sample:?} split={i}"
                );
            }
        }
    }
}
