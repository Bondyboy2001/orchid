//! What a cell shows: kernel messages and Run file output, turned into the
//! few kinds of output the UI draws, under the same caps as Run file (2 MB,
//! 5,000 lines).

use std::collections::HashMap;

use jupyter_protocol::{JupyterMessageContent, Media, MediaType, Stdio};
use serde::{Deserialize, Serialize};

use crate::ansi::{AnsiPart, AnsiStream, collapse_overprinted_chunk, trimmed_parts};
use crate::run::{LINE_LIMIT, RunOutput, fit, line_starts};

/// One piece of a cell's output, in order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum CellOutput {
    /// The cell started running in `kernel` (a display name, or "Run fresh").
    Started { kernel: String },
    Stream {
        stderr: bool,
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[cfg_attr(feature = "ts", ts(optional))]
        lines: Option<Vec<Vec<AnsiPart>>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[cfg_attr(feature = "ts", ts(optional))]
        tail: Option<Vec<AnsiPart>>,
    },
    /// A value or display shown as text (the last expression, a repr).
    Value {
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[cfg_attr(feature = "ts", ts(optional))]
        parts: Option<Vec<AnsiPart>>,
    },
    /// Markdown, LaTeX or HTML to draw (`%%markdown`, `%%latex`, `%%html`),
    /// by its MIME type (`text/markdown`, `text/latex`, `text/html`).
    Markup { mime: String, text: String },
    /// A picture: base64 for PNG and JPEG, the source for SVG.
    Image { mime: String, data: String },
    /// A video or picture file a fresh run made (a manim scene), by
    /// absolute path.
    Media { path: String, mime: String },
    Error {
        name: String,
        message: String,
        traceback: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[cfg_attr(feature = "ts", ts(optional))]
        parts: Option<Vec<AnsiPart>>,
    },
    /// Orchid's own remark: ran fresh, how to install a kernel, a restart.
    Note { text: String },
    /// The packages the cell imports and its environment lacks are being
    /// installed, before it runs (not the cell's output).
    Installing { packages: Vec<String> },
    /// The install ended; `failed` names what didn't install, `log` is the
    /// installer's message if it failed.
    Installed { failed: Vec<String>, log: String },
    /// A display a later message can change in place (by `id`); an
    /// `update` replaces the one shown with that id.
    Display {
        id: String,
        update: bool,
        output: Box<CellOutput>,
    },
    /// The cell waits for a line typed under it (`input()`); the answer
    /// is shown as printed text once given.
    Input { prompt: String, password: bool },
    /// Forget what was shown so far (progress bars redraw this way).
    Clear,
    /// The output passed the limit; the rest is dropped.
    Truncated,
}

/// How a cell ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub enum CellStatus {
    Ok,
    Error,
    /// Stopped by the user.
    Stopped,
    /// The kernel process ended while the cell ran.
    Died,
    /// Set aside while it waited for typed input, so later cells could run;
    /// it runs again once answered.
    Asking,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct CellExit {
    /// The kernel's execution count; none for a fresh run.
    pub count: Option<u32>,
    pub millis: u32,
    pub status: CellStatus,
}

/// Complete output and exit for one cell resolved in a batched Rust run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct BatchCellResult {
    pub outputs: Vec<CellOutput>,
    pub exit: CellExit,
}

/// The output an iopub message carries, if it is one Orchid shows.
pub fn output_of(content: JupyterMessageContent) -> Option<CellOutput> {
    match content {
        JupyterMessageContent::StreamContent(s) => Some(CellOutput::Stream {
            stderr: matches!(s.name, Stdio::Stderr),
            text: s.text,
            lines: None,
            tail: None,
        }),
        JupyterMessageContent::ExecuteResult(r) => media(r.data),
        JupyterMessageContent::DisplayData(d) => {
            let output = media(d.data)?;
            Some(match d.transient.and_then(|t| t.display_id) {
                Some(id) => CellOutput::Display {
                    id,
                    update: false,
                    output: Box::new(output),
                },
                None => output,
            })
        }
        JupyterMessageContent::UpdateDisplayData(d) => {
            let output = media(d.data)?;
            Some(match d.transient.display_id {
                Some(id) => CellOutput::Display {
                    id,
                    update: true,
                    output: Box::new(output),
                },
                None => output,
            })
        }
        JupyterMessageContent::ErrorOutput(e) => Some(CellOutput::Error {
            name: e.ename,
            message: e.evalue,
            traceback: e.traceback,
            parts: None,
        }),
        JupyterMessageContent::ClearOutput(_) => Some(CellOutput::Clear),
        _ => None,
    }
}

pub(crate) fn is_ipython_placeholder(plain: &str) -> bool {
    plain.starts_with("<IPython.") && plain.ends_with(" object>") && !plain.contains(['\n', '\r'])
}

/// Select the richest displayable `CellOutput` from a MIME bundle:
/// bitmap images -> SVG -> Markdown/LaTeX -> HTML (if plain is missing or an
/// IPython object placeholder) -> plain text.
pub(crate) fn select_rich_output(
    mut get: impl FnMut(&str) -> Option<String>,
    trim_bitmap_ws: bool,
) -> Option<CellOutput> {
    for mime in ["image/png", "image/jpeg", "image/gif", "image/webp"] {
        if let Some(mut raw) = get(mime) {
            if trim_bitmap_ws && raw.bytes().any(|b| b.is_ascii_whitespace() || b >= 0x80) {
                raw.retain(|c| !c.is_whitespace());
            }
            return Some(CellOutput::Image {
                mime: mime.into(),
                data: raw,
            });
        }
    }
    if let Some(svg) = get("image/svg+xml") {
        return Some(CellOutput::Image {
            mime: "image/svg+xml".into(),
            data: svg,
        });
    }
    for mime in ["text/markdown", "text/latex"] {
        if let Some(text) = get(mime) {
            return Some(CellOutput::Markup {
                mime: mime.into(),
                text,
            });
        }
    }
    let plain = get("text/plain");
    if plain.as_deref().is_none_or(is_ipython_placeholder)
        && let Some(html) = get("text/html")
    {
        return Some(CellOutput::Markup {
            mime: "text/html".into(),
            text: html,
        });
    }
    plain.map(|text| CellOutput::Value { text, parts: None })
}

/// The best form Orchid can draw: PNG, JPEG, GIF, WebP, SVG, Markdown, LaTeX,
/// then plain text; HTML over text only when the text is a mere placeholder
/// (`<IPython.core.display.HTML object>`), so a DataFrame stays text.
fn media(mut data: Media) -> Option<CellOutput> {
    let mut take_of = |wanted: &str| {
        let idx = data.content.iter().position(|m| match (wanted, m) {
            ("image/png", MediaType::Png(_))
            | ("image/jpeg", MediaType::Jpeg(_))
            | ("image/svg+xml", MediaType::Svg(_))
            | ("text/markdown", MediaType::Markdown(_))
            | ("text/latex", MediaType::Latex(_))
            | ("text/html", MediaType::Html(_))
            | ("text/plain", MediaType::Plain(_)) => true,
            (mime, MediaType::Other((k, _))) if k == mime => true,
            _ => false,
        })?;
        match data.content.swap_remove(idx) {
            MediaType::Png(d)
            | MediaType::Jpeg(d)
            | MediaType::Svg(d)
            | MediaType::Markdown(d)
            | MediaType::Latex(d)
            | MediaType::Html(d)
            | MediaType::Plain(d) => Some(d),
            MediaType::Other((_, serde_json::Value::String(s))) => Some(s),
            _ => None,
        }
    };
    select_rich_output(&mut take_of, false)
}

/// Run file's output for a cell run fresh (the command line is left out).
pub fn from_run(o: RunOutput) -> Option<CellOutput> {
    match o {
        RunOutput::Command { .. } => None,
        RunOutput::Stdout { text } => Some(CellOutput::Stream {
            stderr: false,
            text,
            lines: None,
            tail: None,
        }),
        RunOutput::Stderr { text } => Some(CellOutput::Stream {
            stderr: true,
            text,
            lines: None,
            tail: None,
        }),
        RunOutput::Truncated => Some(CellOutput::Truncated),
        RunOutput::Media { path, mime } => Some(CellOutput::Media { path, mime }),
    }
}

/// Lets output through until `limit` bytes or `LINE_LIMIT` lines, then
/// sends one `Truncated`. Past the lines only text is dropped: an error or a
/// plot after a long print loop still shows.
pub struct Budget {
    limit: usize,
    left: usize,
    line_limit: usize,
    lines_left: usize,
    /// The last text shown ended mid-line, so the next text goes on with it.
    open_line: bool,
    /// `Truncated` has been sent.
    said: bool,
    /// The bytes and lines each display shows now: an update gives back
    /// what it replaces.
    displays: HashMap<String, (usize, usize)>,
}

impl Budget {
    pub fn new(limit: usize) -> Budget {
        Budget::with_lines(limit, LINE_LIMIT)
    }

    pub fn with_lines(limit: usize, lines: usize) -> Budget {
        Budget {
            limit,
            left: limit,
            line_limit: lines,
            lines_left: lines,
            open_line: false,
            said: false,
            displays: HashMap::new(),
        }
    }

    pub fn admit(&mut self, mut o: CellOutput) -> Vec<CellOutput> {
        // What was shown is gone (an animation's frames): the limit starts again.
        if matches!(o, CellOutput::Clear) {
            *self = Budget::with_lines(self.limit, self.line_limit);
        }
        // Past the cut, text is dropped without being looked at (a long
        // print loop sends a million more lines).
        let is_text = matches!(o, CellOutput::Stream { .. } | CellOutput::Value { .. });
        if is_text && self.said && (self.left == 0 || self.lines_left == 0) {
            return vec![];
        }
        // Collapse `\r`-overprinted progress bars before budgeting and IPC so
        // redrawn frames neither eat the byte cap nor make the webview re-scan them.
        if let CellOutput::Stream { text, .. } = &mut o
            && let std::borrow::Cow::Owned(collapsed) =
                collapse_overprinted_chunk(text, self.open_line)
        {
            *text = collapsed;
        }
        let (bytes, lines) = (size(&o), self.lines(&o));
        let replaced = match &o {
            CellOutput::Display {
                id, update: true, ..
            } => self.displays.get(id).copied().unwrap_or_default(),
            _ => (0, 0),
        };
        let (left, lines_left) = (
            self.left.saturating_add(replaced.0),
            self.lines_left.saturating_add(replaced.1),
        );
        if bytes <= left && lines <= lines_left {
            self.left = left - bytes;
            self.lines_left = lines_left - lines;
            match &o {
                CellOutput::Stream { text, .. } if !text.is_empty() => {
                    self.open_line = !text.ends_with('\n');
                }
                CellOutput::Stream { .. } | CellOutput::Clear => {}
                CellOutput::Display { id, .. } => {
                    self.displays.insert(id.clone(), (bytes, lines));
                    self.open_line = false;
                }
                _ => self.open_line = false,
            }
            attach_parts(&mut o);
            return vec![o];
        }
        let (over_bytes, over_lines) = (bytes > left, lines > lines_left);
        let cut = |mut text: String, open: bool| {
            text.truncate(fit(&text, left, lines_left, open).0);
            text
        };
        let mut kept = match o {
            CellOutput::Stream { stderr, text, .. } => Some(CellOutput::Stream {
                stderr,
                text: cut(text, self.open_line),
                lines: None,
                tail: None,
            }),
            CellOutput::Value { text, .. } => Some(CellOutput::Value {
                text: cut(text, false),
                parts: None,
            }),
            _ => None,
        }
        .filter(|o| size(o) > 0);
        if let Some(ref mut item) = kept {
            attach_parts(item);
        }
        let (kept_bytes, kept_lines) = kept.as_ref().map_or((0, 0), |o| (size(o), self.lines(o)));
        self.left = if over_bytes {
            0
        } else {
            self.left - kept_bytes
        };
        self.lines_left = if over_lines {
            0
        } else {
            self.lines_left - kept_lines
        };
        self.open_line = false;
        let mut out: Vec<_> = kept.into_iter().collect();
        if !std::mem::replace(&mut self.said, true) {
            out.push(CellOutput::Truncated);
        }
        out
    }

    /// The lines of text `o` starts (a progress bar redrawn with `\r` is
    /// one; text going on with an unfinished line starts none for it).
    fn lines(&self, o: &CellOutput) -> usize {
        match o {
            CellOutput::Stream { text, .. } => line_starts(text, self.open_line).count(),
            CellOutput::Value { text, .. } => line_starts(text, false).count(),
            CellOutput::Display { output, .. } => match &**output {
                CellOutput::Stream { text, .. } | CellOutput::Value { text, .. } => {
                    line_starts(text, false).count()
                }
                _ => 0,
            },
            _ => 0,
        }
    }
}

pub(super) fn error_summary(name: &str, message: &str) -> String {
    if message.is_empty() {
        return name.to_owned();
    }
    let mut detail = message;
    while let Some(rest) = detail.strip_prefix("Error: ").filter(|s| !s.is_empty()) {
        detail = rest;
    }
    if name.is_empty()
        || name == "Error"
        || detail == name
        || detail
            .strip_prefix(name)
            .is_some_and(|rest| rest.starts_with(':'))
    {
        detail.to_owned()
    } else {
        format!("{name}: {detail}")
    }
}

/// Pre-parse ANSI SGR spans in Rust so the webview can render without re-scanning.
fn attach_parts(o: &mut CellOutput) {
    match o {
        CellOutput::Value { text, parts } if parts.is_none() => {
            *parts = Some(trimmed_parts(text));
        }
        CellOutput::Error {
            name,
            message,
            traceback,
            parts,
        } if parts.is_none() => {
            let full = if traceback.is_empty() {
                error_summary(name, message)
            } else {
                traceback.join("\n")
            };
            *parts = Some(trimmed_parts(&full));
        }
        CellOutput::Display { output, .. } => attach_parts(output),
        _ => {}
    }
}

fn needs_backfill_hint(raw: &str) -> bool {
    raw.contains("\"stream\"") || raw.contains("\"value\"") || raw.contains("\"error\"")
}

/// Single-pass zero-allocation check: does a single output JSON object lack its
/// pre-parsed ANSI `lines` (for `stream`) or `parts` (for `value`/`error`)?
struct EntryNeedsBackfill(bool);

impl<'de> serde::Deserialize<'de> for EntryNeedsBackfill {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> serde::de::Visitor<'de> for V {
            type Value = EntryNeedsBackfill;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("an output JSON value")
            }
            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(EntryNeedsBackfill(false))
            }
            fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                Ok(EntryNeedsBackfill(false))
            }
            fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                Ok(EntryNeedsBackfill(false))
            }
            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok(EntryNeedsBackfill(false))
            }
            fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
                Ok(EntryNeedsBackfill(false))
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(EntryNeedsBackfill(false))
            }
            fn visit_seq<A: serde::de::SeqAccess<'de>>(
                self,
                mut seq: A,
            ) -> Result<Self::Value, A::Error> {
                while seq.next_element::<serde::de::IgnoredAny>()?.is_some() {}
                Ok(EntryNeedsBackfill(false))
            }
            fn visit_map<A: serde::de::MapAccess<'de>>(
                self,
                mut map: A,
            ) -> Result<Self::Value, A::Error> {
                let mut kind: Option<std::borrow::Cow<'de, str>> = None;
                let mut has_lines = false;
                let mut has_parts = false;
                let mut display_needs = false;
                while let Some(key) = map.next_key::<std::borrow::Cow<'de, str>>()? {
                    match key.as_ref() {
                        "type" => {
                            kind = map.next_value::<Option<std::borrow::Cow<'de, str>>>()?;
                        }
                        "lines" => {
                            has_lines = true;
                            let _ = map.next_value::<serde::de::IgnoredAny>()?;
                        }
                        "parts" => {
                            has_parts = true;
                            let _ = map.next_value::<serde::de::IgnoredAny>()?;
                        }
                        "output" => {
                            display_needs = map.next_value::<EntryNeedsBackfill>()?.0;
                        }
                        _ => {
                            let _ = map.next_value::<serde::de::IgnoredAny>()?;
                        }
                    }
                }
                let needs = match kind.as_deref().unwrap_or("") {
                    "stream" => !has_lines,
                    "value" | "error" => !has_parts,
                    "display" => display_needs,
                    _ => false,
                };
                Ok(EntryNeedsBackfill(needs))
            }
        }
        deserializer.deserialize_any(V)
    }
}

/// Single-pass zero-allocation check: does any output in a cell JSON object need backfill?
struct CellNeedsBackfill(bool);

impl<'de> serde::Deserialize<'de> for CellNeedsBackfill {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct OutputsSeq(bool);
        impl<'de> serde::Deserialize<'de> for OutputsSeq {
            fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
                struct SeqV;
                impl<'de> serde::de::Visitor<'de> for SeqV {
                    type Value = OutputsSeq;
                    fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                        f.write_str("an outputs array")
                    }
                    fn visit_seq<A: serde::de::SeqAccess<'de>>(
                        self,
                        mut seq: A,
                    ) -> Result<Self::Value, A::Error> {
                        let mut any = false;
                        while let Some(e) = seq.next_element::<EntryNeedsBackfill>()? {
                            any |= e.0;
                        }
                        Ok(OutputsSeq(any))
                    }
                }
                deserializer.deserialize_seq(SeqV)
            }
        }
        struct V;
        impl<'de> serde::de::Visitor<'de> for V {
            type Value = CellNeedsBackfill;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("a cell JSON object")
            }
            fn visit_map<A: serde::de::MapAccess<'de>>(
                self,
                mut map: A,
            ) -> Result<Self::Value, A::Error> {
                let mut needs = false;
                while let Some(key) = map.next_key::<std::borrow::Cow<'de, str>>()? {
                    if key.as_ref() == "outputs" {
                        needs = map.next_value::<OutputsSeq>().map(|o| o.0).unwrap_or(false);
                    } else {
                        let _ = map.next_value::<serde::de::IgnoredAny>()?;
                    }
                }
                Ok(CellNeedsBackfill(needs))
            }
        }
        deserializer.deserialize_map(V)
    }
}

fn write_json_key(out: &mut String, key: &str) -> bool {
    if let Ok(key_json) = serde_json::to_string(key) {
        out.push_str(&key_json);
        true
    } else {
        false
    }
}

fn raw_str_eq(raw: &str, expected: &str) -> bool {
    if raw.len() == expected.len() + 2
        && raw.as_bytes()[0] == b'"'
        && raw.as_bytes()[raw.len() - 1] == b'"'
        && &raw[1..raw.len() - 1] == expected
    {
        return true;
    }
    raw.contains('\\')
        && serde_json::from_str::<std::borrow::Cow<'_, str>>(raw)
            .is_ok_and(|s| s.as_ref() == expected)
}

fn parse_raw_type(raw: &str) -> Option<&'static str> {
    if raw_str_eq(raw, "stream") {
        Some("stream")
    } else if raw_str_eq(raw, "value") {
        Some("value")
    } else if raw_str_eq(raw, "error") {
        Some("error")
    } else if raw_str_eq(raw, "display") {
        Some("display")
    } else {
        None
    }
}

fn emit_sorted_object(
    mut entries: Vec<(std::borrow::Cow<'_, str>, std::borrow::Cow<'_, str>)>,
    hint_cap: usize,
) -> Option<String> {
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    let mut out = String::with_capacity(hint_cap);
    out.push('{');
    for (i, (k, v)) in entries.into_iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        if !write_json_key(&mut out, k.as_ref()) {
            return None;
        }
        out.push(':');
        out.push_str(&v);
    }
    out.push('}');
    Some(out)
}

fn backfill_entry_raw(raw: &str) -> Option<String> {
    if !serde_json::from_str::<EntryNeedsBackfill>(raw).is_ok_and(|e| e.0) {
        return None;
    }
    backfill_entry_known(raw)
}

/// Surgically backfill an output entry already known to lack `lines`/`parts`,
/// avoiding a `serde_json::Value` DOM allocation.
fn backfill_entry_known(raw: &str) -> Option<String> {
    let RawObject(fields) = serde_json::from_str::<RawObject<'_>>(raw).ok()?;
    let mut kind: Option<&'static str> = None;
    let mut has_lines = false;
    let mut has_parts = false;
    let mut text_raw: Option<&str> = None;
    let mut name_raw: Option<&str> = None;
    let mut message_raw: Option<&str> = None;
    let mut traceback_raw: Option<&str> = None;
    let mut output_idx: Option<usize> = None;
    for (idx, (k, v)) in fields.iter().enumerate() {
        match k.as_ref() {
            "type" => kind = parse_raw_type(v.get()),
            "lines" => has_lines = true,
            "parts" => has_parts = true,
            "text" => text_raw = Some(v.get()),
            "name" => name_raw = Some(v.get()),
            "message" => message_raw = Some(v.get()),
            "traceback" => traceback_raw = Some(v.get()),
            "output" => output_idx = Some(idx),
            _ => {}
        }
    }
    match kind? {
        "stream" if !has_lines => {
            let text: std::borrow::Cow<'_, str> = text_raw
                .and_then(|r| serde_json::from_str(r).ok())
                .unwrap_or_default();
            let mut stream = AnsiStream::new();
            let (lines, tail) = stream.add_delta(&text);
            let lines_json = serde_json::to_string(&lines).ok()?;
            let tail_json = serde_json::to_string(&tail).ok()?;
            let mut entries: Vec<(std::borrow::Cow<'_, str>, std::borrow::Cow<'_, str>)> =
                Vec::with_capacity(fields.len() + 2);
            for (k, v) in fields {
                entries.push((k, std::borrow::Cow::Borrowed(v.get())));
            }
            entries.push((
                std::borrow::Cow::Borrowed("lines"),
                std::borrow::Cow::Owned(lines_json),
            ));
            if let Some((_, slot)) = entries.iter_mut().find(|(k, _)| k.as_ref() == "tail") {
                *slot = std::borrow::Cow::Owned(tail_json);
            } else {
                entries.push((
                    std::borrow::Cow::Borrowed("tail"),
                    std::borrow::Cow::Owned(tail_json),
                ));
            }
            emit_sorted_object(entries, raw.len() + 128)
        }
        "value" if !has_parts => {
            let text: std::borrow::Cow<'_, str> = text_raw
                .and_then(|r| serde_json::from_str(r).ok())
                .unwrap_or_default();
            let parts_json = serde_json::to_string(&trimmed_parts(&text)).ok()?;
            let mut entries: Vec<(std::borrow::Cow<'_, str>, std::borrow::Cow<'_, str>)> =
                Vec::with_capacity(fields.len() + 1);
            for (k, v) in fields {
                entries.push((k, std::borrow::Cow::Borrowed(v.get())));
            }
            entries.push((
                std::borrow::Cow::Borrowed("parts"),
                std::borrow::Cow::Owned(parts_json),
            ));
            emit_sorted_object(entries, raw.len() + 64)
        }
        "error" if !has_parts => {
            let tb: Vec<std::borrow::Cow<'_, str>> = traceback_raw
                .and_then(|r| serde_json::from_str::<Vec<std::borrow::Cow<'_, str>>>(r).ok())
                .unwrap_or_default();
            let full = if tb.is_empty() {
                let name: std::borrow::Cow<'_, str> = name_raw
                    .and_then(|r| serde_json::from_str(r).ok())
                    .unwrap_or_default();
                let msg: std::borrow::Cow<'_, str> = message_raw
                    .and_then(|r| serde_json::from_str(r).ok())
                    .unwrap_or_default();
                error_summary(&name, &msg)
            } else {
                let mut joined = String::with_capacity(tb.iter().map(|s| s.len() + 1).sum());
                for (i, line) in tb.iter().enumerate() {
                    if i > 0 {
                        joined.push('\n');
                    }
                    joined.push_str(line);
                }
                joined
            };
            let parts_json = serde_json::to_string(&trimmed_parts(&full)).ok()?;
            let mut entries: Vec<(std::borrow::Cow<'_, str>, std::borrow::Cow<'_, str>)> =
                Vec::with_capacity(fields.len() + 1);
            for (k, v) in fields {
                entries.push((k, std::borrow::Cow::Borrowed(v.get())));
            }
            entries.push((
                std::borrow::Cow::Borrowed("parts"),
                std::borrow::Cow::Owned(parts_json),
            ));
            emit_sorted_object(entries, raw.len() + 64)
        }
        "display" => {
            let idx = output_idx?;
            let filled = backfill_entry_known(fields[idx].1.get())?;
            let mut entries: Vec<(std::borrow::Cow<'_, str>, std::borrow::Cow<'_, str>)> =
                Vec::with_capacity(fields.len());
            for (i, (k, v)) in fields.into_iter().enumerate() {
                if i == idx {
                    entries.push((k, std::borrow::Cow::Owned(filled.clone())));
                } else {
                    entries.push((k, std::borrow::Cow::Borrowed(v.get())));
                }
            }
            emit_sorted_object(entries, raw.len() + 64)
        }
        _ => None,
    }
}

struct RawObject<'a>(Vec<(std::borrow::Cow<'a, str>, &'a serde_json::value::RawValue)>);

impl<'de: 'a, 'a> serde::Deserialize<'de> for RawObject<'a> {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct MapVisitor;
        impl<'de> serde::de::Visitor<'de> for MapVisitor {
            type Value = RawObject<'de>;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("a JSON object")
            }
            fn visit_map<A: serde::de::MapAccess<'de>>(
                self,
                mut map: A,
            ) -> Result<Self::Value, A::Error> {
                let mut entries = Vec::with_capacity(map.size_hint().unwrap_or(8));
                while let Some((k, v)) = map
                    .next_entry::<std::borrow::Cow<'de, str>, &'de serde_json::value::RawValue>()?
                {
                    entries.push((k, v));
                }
                Ok(RawObject(entries))
            }
        }
        deserializer.deserialize_map(MapVisitor)
    }
}

/// Backfill pre-parsed ANSI `lines`/`tail`/`parts` in a single saved cell's JSON
/// without parsing untouched outputs (e.g. megabyte base64 plots).
pub fn backfill_cell_json(raw: &str) -> std::borrow::Cow<'_, str> {
    if !needs_backfill_hint(raw)
        || !serde_json::from_str::<CellNeedsBackfill>(raw).is_ok_and(|c| c.0)
    {
        return std::borrow::Cow::Borrowed(raw);
    }
    let Ok(RawObject(fields)) = serde_json::from_str::<RawObject<'_>>(raw) else {
        return std::borrow::Cow::Borrowed(raw);
    };
    let Some(outputs_idx) = fields.iter().position(|(k, _)| k == "outputs") else {
        return std::borrow::Cow::Borrowed(raw);
    };
    let outputs_raw = fields[outputs_idx].1.get();
    let Ok(outputs) = serde_json::from_str::<Vec<&serde_json::value::RawValue>>(outputs_raw) else {
        return std::borrow::Cow::Borrowed(raw);
    };
    let mut changed = false;
    let mut updated: Vec<std::borrow::Cow<'_, str>> = Vec::with_capacity(outputs.len());
    for entry in outputs {
        let slice = entry.get();
        if let Some(filled) = backfill_entry_raw(slice) {
            changed = true;
            updated.push(std::borrow::Cow::Owned(filled));
        } else {
            updated.push(std::borrow::Cow::Borrowed(slice));
        }
    }
    if !changed {
        return std::borrow::Cow::Borrowed(raw);
    }
    let mut out = String::with_capacity(raw.len() + 256);
    out.push('{');
    for (i, (k, v)) in fields.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        if let Ok(key_json) = serde_json::to_string(k.as_ref()) {
            out.push_str(&key_json);
        } else {
            return std::borrow::Cow::Borrowed(raw);
        }
        out.push(':');
        if i == outputs_idx {
            out.push('[');
            for (j, entry) in updated.iter().enumerate() {
                if j > 0 {
                    out.push(',');
                }
                out.push_str(entry);
            }
            out.push(']');
        } else {
            out.push_str(v.get());
        }
    }
    out.push('}');
    std::borrow::Cow::Owned(out)
}

/// The bytes of text or data `o` shows.
fn size(o: &CellOutput) -> usize {
    match o {
        CellOutput::Stream { text, .. } | CellOutput::Value { text, .. } => text.len(),
        CellOutput::Image { data, .. } | CellOutput::Markup { text: data, .. } => data.len(),
        CellOutput::Error {
            name,
            message,
            traceback,
            ..
        } => name.len() + message.len() + traceback.iter().map(String::len).sum::<usize>(),
        CellOutput::Display { output, .. } => size(output),
        _ => 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use jupyter_protocol::JupyterMessageContent;
    use serde_json::json;

    #[test]
    fn error_labels_appear_once() {
        assert_eq!(
            error_summary("Error", "Error: error[E0499]: borrow"),
            "error[E0499]: borrow"
        );
        assert_eq!(
            error_summary("Error", "SyntaxError: invalid"),
            "SyntaxError: invalid"
        );
        assert_eq!(
            error_summary("TypeError", "TypeError: invalid"),
            "TypeError: invalid"
        );
        assert_eq!(error_summary("TypeError", "invalid"), "TypeError: invalid");
        assert_eq!(error_summary("Error", ""), "Error");
    }

    fn msg(kind: &str, content: serde_json::Value) -> JupyterMessageContent {
        JupyterMessageContent::from_type_and_content(kind, content).unwrap()
    }

    #[test]
    fn a_display_with_an_id_can_be_updated_in_place() {
        let value = |text: &str| {
            Box::new(CellOutput::Value {
                text: text.into(),
                parts: None,
            })
        };
        let shown = msg(
            "display_data",
            json!({"data": {"text/plain": "'a'"}, "metadata": {}, "transient": {"display_id": "d1"}}),
        );
        assert_eq!(
            output_of(shown.clone()),
            Some(CellOutput::Display {
                id: "d1".into(),
                update: false,
                output: value("'a'")
            })
        );
        let update = msg(
            "update_display_data",
            json!({"data": {"text/plain": "'b'"}, "metadata": {}, "transient": {"display_id": "d1"}}),
        );
        assert_eq!(
            output_of(update),
            Some(CellOutput::Display {
                id: "d1".into(),
                update: true,
                output: value("'b'")
            })
        );
        // Over the limit, as what it shows would be.
        let mut b = Budget::new(2);
        assert_eq!(
            b.admit(output_of(shown.clone()).unwrap()),
            vec![CellOutput::Truncated]
        );
    }

    #[test]
    fn streams_values_images_and_errors_map_to_outputs() {
        let s = msg("stream", json!({"name": "stderr", "text": "warn\n"}));
        assert_eq!(
            output_of(s),
            Some(CellOutput::Stream {
                stderr: true,
                text: "warn\n".into(),
                lines: None,
                tail: None,
            })
        );

        let r = msg(
            "execute_result",
            json!({"execution_count": 3, "data": {"text/plain": "42"}, "metadata": {}}),
        );
        assert_eq!(
            output_of(r),
            Some(CellOutput::Value {
                text: "42".into(),
                parts: None,
            })
        );

        let png = msg(
            "display_data",
            json!({"data": {"text/plain": "<Figure>", "image/png": "iVBOR"}, "metadata": {}}),
        );
        assert_eq!(
            output_of(png),
            Some(CellOutput::Image {
                mime: "image/png".into(),
                data: "iVBOR".into()
            })
        );

        let svg = msg(
            "display_data",
            json!({"data": {"text/plain": "plot", "image/svg+xml": "<svg/>"}, "metadata": {}}),
        );
        assert_eq!(
            output_of(svg),
            Some(CellOutput::Image {
                mime: "image/svg+xml".into(),
                data: "<svg/>".into()
            })
        );

        let e = msg(
            "error",
            json!({"ename": "NameError", "evalue": "x", "traceback": ["\u{1b}[31mNameError\u{1b}[0m"]}),
        );
        assert_eq!(
            output_of(e),
            Some(CellOutput::Error {
                name: "NameError".into(),
                message: "x".into(),
                traceback: vec!["\u{1b}[31mNameError\u{1b}[0m".into()],
                parts: None,
            })
        );

        assert_eq!(
            output_of(msg("clear_output", json!({"wait": false}))),
            Some(CellOutput::Clear)
        );
        assert_eq!(
            output_of(msg("status", json!({"execution_state": "busy"}))),
            None
        );
    }

    #[test]
    fn markup_shows_but_html_only_over_a_placeholder() {
        let shown = |data: serde_json::Value| {
            output_of(msg("display_data", json!({"data": data, "metadata": {}})))
        };
        let markup = |mime: &str, text: &str| {
            Some(CellOutput::Markup {
                mime: mime.into(),
                text: text.into(),
            })
        };
        assert_eq!(
            shown(json!({"text/html": "<b>x</b>"})),
            markup("text/html", "<b>x</b>")
        );
        assert_eq!(
            shown(
                json!({"text/plain": "<IPython.core.display.HTML object>", "text/html": "<b>x</b>"})
            ),
            markup("text/html", "<b>x</b>")
        );
        // A DataFrame's table stays its text.
        assert_eq!(
            shown(json!({"text/plain": "   a\n0  1", "text/html": "<table/>"})),
            Some(CellOutput::Value {
                text: "   a\n0  1".into(),
                parts: None,
            })
        );
        assert_eq!(
            shown(
                json!({"text/plain": "<IPython.core.display.Markdown object>", "text/markdown": "# Hi"})
            ),
            markup("text/markdown", "# Hi")
        );
        assert_eq!(
            shown(
                json!({"text/plain": "<IPython.core.display.Latex object>", "text/latex": "$x^2$"})
            ),
            markup("text/latex", "$x^2$")
        );
    }

    #[test]
    fn budget_cuts_text_at_the_limit_then_drops_the_rest() {
        let mut b = Budget::new(5);
        assert_eq!(
            b.admit(CellOutput::Stream {
                stderr: false,
                text: "abc".into(),
                lines: None,
                tail: None,
            })
            .len(),
            1
        );
        let cut = b.admit(CellOutput::Stream {
            stderr: false,
            text: "défg".into(),
            lines: None,
            tail: None,
        });
        assert_eq!(cut.len(), 2);
        assert!(matches!(&cut[0], CellOutput::Stream { stderr: false, text, .. } if text == "d"));
        assert_eq!(cut[1], CellOutput::Truncated);
        assert!(
            b.admit(CellOutput::Value {
                text: "more".into(),
                parts: None,
            })
            .is_empty()
        );
        // Outputs with no size still pass (a clear, a note).
        assert_eq!(b.admit(CellOutput::Clear), vec![CellOutput::Clear]);
    }

    #[test]
    fn budget_cuts_text_after_the_line_limit() {
        let mut b = Budget::with_lines(100, 3);
        let out = |text: &str| CellOutput::Stream {
            stderr: false,
            text: text.into(),
            lines: None,
            tail: None,
        };
        assert_eq!(b.admit(out("1\n2\n")), vec![out("1\n2\n")]);
        assert_eq!(
            b.admit(out("3\n4\n5\n")),
            vec![out("3\n"), CellOutput::Truncated]
        );
        assert!(b.admit(out("6\n")).is_empty());
    }

    #[test]
    fn past_the_line_limit_errors_and_plots_still_show() {
        let mut b = Budget::with_lines(1000, 2);
        let out = |text: &str| CellOutput::Stream {
            stderr: false,
            text: text.into(),
            lines: None,
            tail: None,
        };
        let first = b.admit(out("1\n2\n3\n"));
        assert_eq!(first.len(), 2);
        assert!(
            matches!(&first[0], CellOutput::Stream { stderr: false, text, .. } if text == "1\n2\n")
        );
        assert_eq!(first[1], CellOutput::Truncated);
        let error = CellOutput::Error {
            name: "ValueError".into(),
            message: "bad".into(),
            traceback: vec!["line 1".into()],
            parts: None,
        };
        let mut expected_error = error.clone();
        attach_parts(&mut expected_error);
        assert_eq!(b.admit(error), vec![expected_error]);
        let plot = CellOutput::Image {
            mime: "image/png".into(),
            data: "abc".into(),
        };
        assert_eq!(b.admit(plot.clone()), vec![plot]);
        assert!(b.admit(out("4\n")).is_empty());
    }

    #[test]
    fn text_going_on_with_a_line_isnt_a_new_line() {
        let mut b = Budget::with_lines(1000, 2);
        let out = |text: &str| CellOutput::Stream {
            stderr: false,
            text: text.into(),
            lines: None,
            tail: None,
        };
        assert_eq!(b.admit(out("1\n2")), vec![out("1\n2")]);
        assert_eq!(
            b.admit(out("\n3\n")),
            vec![out("\n"), CellOutput::Truncated]
        );
        // Not even part of a line past the limit.
        assert!(b.admit(out("4")).is_empty());
    }

    #[test]
    fn a_display_update_replaces_the_lines_it_counted() {
        let mut b = Budget::with_lines(1000, 5);
        let table = |update| CellOutput::Display {
            id: "d1".into(),
            update,
            output: Box::new(CellOutput::Value {
                text: "a\nb\nc\nd".into(),
                parts: None,
            }),
        };
        let expected = |update| {
            let mut t = table(update);
            attach_parts(&mut t);
            t
        };
        assert_eq!(b.admit(table(false)), vec![expected(false)]);
        for _ in 0..100 {
            assert_eq!(b.admit(table(true)), vec![expected(true)]);
        }
    }

    #[test]
    fn a_clear_starts_the_limit_again() {
        let mut b = Budget::new(10);
        let frame = || CellOutput::Image {
            mime: "image/png".into(),
            data: "123456".into(),
        };
        assert_eq!(b.admit(frame()), vec![frame()]);
        assert_eq!(b.admit(CellOutput::Clear), vec![CellOutput::Clear]);
        assert_eq!(b.admit(frame()), vec![frame()]);
    }

    #[test]
    fn an_image_over_the_limit_is_dropped_whole() {
        let mut b = Budget::new(4);
        assert_eq!(
            b.admit(CellOutput::Image {
                mime: "image/png".into(),
                data: "123456".into()
            }),
            vec![CellOutput::Truncated]
        );
    }

    #[test]
    fn run_file_output_maps_to_cell_output() {
        use crate::run::RunOutput;
        assert_eq!(
            from_run(RunOutput::Command {
                line: "python3 cell.py".into()
            }),
            None
        );
        assert_eq!(
            from_run(RunOutput::Stdout { text: "hi".into() }),
            Some(CellOutput::Stream {
                stderr: false,
                text: "hi".into(),
                lines: None,
                tail: None,
            })
        );
        assert_eq!(from_run(RunOutput::Truncated), Some(CellOutput::Truncated));
    }

    #[test]
    fn serialises_the_way_the_ui_reads_it() {
        assert_eq!(
            serde_json::to_value(CellOutput::Started {
                kernel: "Python 3.14".into()
            })
            .unwrap(),
            json!({"type": "started", "kernel": "Python 3.14"})
        );
        assert_eq!(
            serde_json::to_value(CellStatus::Died).unwrap(),
            json!("died")
        );
    }

    #[test]
    fn budget_collapses_overprinted_progress_bars_and_attaches_value_ansi_parts() {
        // 500 redrawn progress frames (~25 KB) collapse to ~10 bytes before budgeting.
        let mut bar = String::new();
        for p in 0..500 {
            bar.push_str(&format!("\u{1b}[34m{p}% |####################|\u{1b}[0m\r"));
        }
        bar.push_str("\u{1b}[32m100% done\u{1b}[0m\n");
        let mut b = Budget::new(128);
        let admitted = b.admit(CellOutput::Stream {
            stderr: false,
            text: bar,
            lines: None,
            tail: None,
        });
        assert_eq!(
            admitted,
            vec![CellOutput::Stream {
                stderr: false,
                text: "\u{1b}[32m100% done\u{1b}[0m\n".into(),
                lines: None,
                tail: None,
            }]
        );

        let val = b.admit(CellOutput::Value {
            text: "\u{1b}[31merr\u{1b}[0m".into(),
            parts: None,
        });
        assert_eq!(
            val,
            vec![CellOutput::Value {
                text: "\u{1b}[31merr\u{1b}[0m".into(),
                parts: Some(vec![AnsiPart {
                    text: "err".into(),
                    cls: Some("ansi-red".into()),
                }]),
            }]
        );
    }
}
