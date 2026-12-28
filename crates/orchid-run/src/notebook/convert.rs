//! Jupyter (`.ipynb`) and Pluto.jl (`.jl`) notebook converters.
//! Mirrors `app/src/lib/notebook/jupyter.ts` and `app/src/lib/notebook/pluto.ts` in Rust so large
//! notebooks import, render, and export off the WebView thread without loading
//! JS converters into the main app bundle.

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::de::{self, Deserializer, IgnoredAny, MapAccess, SeqAccess, Visitor};
use serde::ser::{SerializeMap, SerializeSeq, Serializer};
use serde::{Deserialize, Serialize};
#[cfg(test)]
use serde_json::{Value, json};

use super::output::{CellOutput, select_rich_output};

#[allow(dead_code)]
#[path = "../../../orchid-core/src/parse/frontmatter.rs"]
mod frontmatter;

const PLUTO_HEADER: &str = "### A Pluto.jl notebook ###";
const PLUTO_CELL: &str = "# ╔═╡ ";
const PLUTO_ORDER: &str = "# ╔═╡ Cell order:";
const PLUTO_BIND_MACRO: &str = "# This Pluto notebook uses @bind for interactivity. When running this notebook outside of Pluto, the following 'mock version' of @bind gives bound variables a default value (instead of an error).
macro bind(def, element)
    #! format: off
    quote
        local iv = try Base.loaded_modules[Base.PkgId(Base.UUID(\"6e696c72-6542-2067-7265-42206c756150\"), \"AbstractPlutoDingetjes\")].Bonds.initial_value catch; b -> missing; end
        local el = $(esc(element))
        global $(esc(def)) = Core.applicable(Base.get, el) ? Base.get(el) : iv(el)
        el
    end
    #! format: on
end

";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "lowercase")]
pub enum JupyterCellKind {
    Markdown,
    Code,
    Raw,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct JupyterCell {
    pub kind: JupyterCellKind,
    pub source: String,
    pub outputs: Vec<CellOutput>,
    pub count: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct JupyterNotebook {
    pub language: String,
    pub cells: Vec<JupyterCell>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SavedOutputs {
    pub code: String,
    pub language: String,
    pub status: String,
    pub count: Option<u32>,
    pub millis: Option<u32>,
    pub outputs: Vec<CellOutput>,
    pub error: Option<String>,
    pub at: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct OrchidNotebook {
    pub text: String,
    pub outputs: Vec<SavedOutputs>,
}

impl OrchidNotebook {
    pub fn outputs_json(&self) -> serde_json::Result<String> {
        #[derive(Serialize)]
        struct Cache<'a> {
            version: u8,
            cells: &'a [SavedOutputs],
        }
        serde_json::to_string(&Cache {
            version: 1,
            cells: &self.outputs,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct ExportedOutputs {
    pub code: String,
    pub count: Option<u32>,
    pub outputs: Vec<CellOutput>,
}

static ID_COUNTER: AtomicU64 = AtomicU64::new(1);

fn next_random_u128() -> u128 {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos());
    let seq = u128::from(ID_COUNTER.fetch_add(1, Ordering::Relaxed));
    // SplitMix64-style mixing so successive IDs within the same nanosecond are distinct.
    let mut x = (nanos ^ (seq.wrapping_mul(0x9e37_79b9_7f4a_7c15))) as u64;
    x = (x ^ (x >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    x = (x ^ (x >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
    x ^= x >> 31;
    let hi = u128::from(x);
    let mut y = seq.wrapping_add(nanos.rotate_left(17)) as u64;
    y = (y ^ (y >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    y = (y ^ (y >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
    y ^= y >> 31;
    (hi << 64) | u128::from(y)
}

fn next_cell_id() -> String {
    let val = (next_random_u128() as u32) | 0x1000_0000;
    format!("{val:08x}")
}

fn next_uuid() -> String {
    let mut bytes = next_random_u128().to_be_bytes();
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        bytes[0],
        bytes[1],
        bytes[2],
        bytes[3],
        bytes[4],
        bytes[5],
        bytes[6],
        bytes[7],
        bytes[8],
        bytes[9],
        bytes[10],
        bytes[11],
        bytes[12],
        bytes[13],
        bytes[14],
        bytes[15]
    )
}

/// A kernel's language as the fence Orchid's notebooks write for it.
pub fn fence_of(language: &str) -> String {
    crate::languages::canonical(language).unwrap_or_else(|| "python".to_string())
}

/// A fence long enough for `code` (one more backtick than its longest run).
pub fn fence_for(code: &str) -> String {
    let mut longest = 0usize;
    let mut run = 0usize;
    for b in code.bytes() {
        if b == b'`' {
            run += 1;
            if run >= 3 && run > longest {
                longest = run;
            }
        } else {
            run = 0;
        }
    }
    "`".repeat((longest + 1).max(3))
}

/// In a visitor, the JSON kinds that aren't what it reads: skipped, for
/// `$value`. (A derived impl would fail on them, or on a key given twice.)
macro_rules! otherwise {
    ($value:expr; $($kind:ident)*) => { $(otherwise!(@$kind $value);)* };
    (@unit $value:expr) => {
        fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> { Ok($value) }
    };
    (@none $value:expr) => {
        fn visit_none<E: de::Error>(self) -> Result<Self::Value, E> { Ok($value) }
    };
    (@bool $value:expr) => {
        fn visit_bool<E: de::Error>(self, _: bool) -> Result<Self::Value, E> { Ok($value) }
    };
    (@i64 $value:expr) => {
        fn visit_i64<E: de::Error>(self, _: i64) -> Result<Self::Value, E> { Ok($value) }
    };
    (@u64 $value:expr) => {
        fn visit_u64<E: de::Error>(self, _: u64) -> Result<Self::Value, E> { Ok($value) }
    };
    (@f64 $value:expr) => {
        fn visit_f64<E: de::Error>(self, _: f64) -> Result<Self::Value, E> { Ok($value) }
    };
    (@str $value:expr) => {
        fn visit_str<E: de::Error>(self, _: &str) -> Result<Self::Value, E> { Ok($value) }
    };
    (@seq $value:expr) => {
        fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
            while seq.next_element::<IgnoredAny>()?.is_some() {}
            Ok($value)
        }
    };
    (@map $value:expr) => {
        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
            while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
            Ok($value)
        }
    };
}

/// Deserializes a Jupyter string-or-array-of-strings field without building a `Value` DOM.
enum RawTextField {
    String(String),
    Array(String),
    Other,
}

impl RawTextField {
    fn into_joined(self) -> Option<String> {
        match self {
            RawTextField::String(s) | RawTextField::Array(s) => Some(s),
            RawTextField::Other => None,
        }
    }

    fn into_truthy_media(self) -> Option<String> {
        match self {
            RawTextField::String(s) if s.is_empty() => None,
            RawTextField::String(s) | RawTextField::Array(s) => Some(s),
            RawTextField::Other => None,
        }
    }
}

impl<'de> Deserialize<'de> for RawTextField {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct TextFieldVisitor;

        impl<'de> Visitor<'de> for TextFieldVisitor {
            type Value = RawTextField;

            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("a string, an array of strings, or an ignored JSON value")
            }

            fn visit_str<E: de::Error>(self, v: &str) -> Result<Self::Value, E> {
                Ok(RawTextField::String(v.to_owned()))
            }

            fn visit_string<E: de::Error>(self, v: String) -> Result<Self::Value, E> {
                Ok(RawTextField::String(v))
            }

            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                let mut out = String::new();
                while let Some(item) = seq.next_element::<OptString>()? {
                    if let Some(s) = item.0 {
                        out.push_str(&s);
                    }
                }
                Ok(RawTextField::Array(out))
            }

            otherwise!(RawTextField::Other; unit none bool i64 u64 f64 map);
        }

        deserializer.deserialize_any(TextFieldVisitor)
    }
}

/// Deserializes a JSON string or ignores any non-string value without failing.
#[derive(Default)]
struct OptString(Option<String>);

impl<'de> Deserialize<'de> for OptString {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct OptStrVisitor;

        impl<'de> Visitor<'de> for OptStrVisitor {
            type Value = OptString;

            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("a string or an ignored value")
            }

            fn visit_str<E: de::Error>(self, v: &str) -> Result<Self::Value, E> {
                Ok(OptString(Some(v.to_owned())))
            }

            fn visit_string<E: de::Error>(self, v: String) -> Result<Self::Value, E> {
                Ok(OptString(Some(v)))
            }

            otherwise!(OptString(None); unit none bool i64 u64 f64 seq map);
        }

        deserializer.deserialize_any(OptStrVisitor)
    }
}

/// Deserializes a JSON non-negative `u32` or ignores any other JSON value.
#[derive(Default)]
struct OptU32(Option<u32>);

impl<'de> Deserialize<'de> for OptU32 {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct OptU32Visitor;

        impl<'de> Visitor<'de> for OptU32Visitor {
            type Value = OptU32;

            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("a u32 or an ignored value")
            }

            fn visit_u64<E: de::Error>(self, v: u64) -> Result<Self::Value, E> {
                Ok(OptU32(u32::try_from(v).ok()))
            }

            fn visit_i64<E: de::Error>(self, v: i64) -> Result<Self::Value, E> {
                Ok(OptU32(u32::try_from(v).ok()))
            }

            otherwise!(OptU32(None); unit none bool f64 str seq map);
        }

        deserializer.deserialize_any(OptU32Visitor)
    }
}

/// The MIME types `select_rich_output` looks at.
const MIMES: [&str; 9] = [
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
    "image/svg+xml",
    "text/markdown",
    "text/latex",
    "text/html",
    "text/plain",
];

/// An output's `MIMES`; its others are skipped without allocating.
#[derive(Default)]
struct RawMimeData(HashMap<&'static str, RawTextField>);

impl<'de> Deserialize<'de> for RawMimeData {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct MimeMapVisitor;

        impl<'de> Visitor<'de> for MimeMapVisitor {
            type Value = RawMimeData;

            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("a MIME bundle object or an ignored value")
            }

            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut data = RawMimeData::default();
                while let Some(key) = map.next_key::<std::borrow::Cow<'de, str>>()? {
                    if let Some(mime) = MIMES.iter().find(|mime| **mime == key) {
                        data.0.insert(mime, map.next_value()?);
                    } else {
                        let _: IgnoredAny = map.next_value()?;
                    }
                }
                Ok(data)
            }

            otherwise!(RawMimeData::default(); unit none bool i64 u64 f64 str seq);
        }

        deserializer.deserialize_any(MimeMapVisitor)
    }
}

#[derive(Default)]
struct RawOutput {
    output_type: Option<String>,
    name: Option<String>,
    text: Option<RawTextField>,
    ename: Option<String>,
    evalue: Option<String>,
    traceback: Vec<String>,
    data: RawMimeData,
}

impl<'de> Deserialize<'de> for RawOutput {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct OutputVisitor;

        impl<'de> Visitor<'de> for OutputVisitor {
            type Value = RawOutput;

            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("a Jupyter output object")
            }

            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut out = RawOutput::default();
                while let Some(key) = map.next_key::<std::borrow::Cow<'de, str>>()? {
                    match key.as_ref() {
                        "output_type" => out.output_type = map.next_value::<OptString>()?.0,
                        "name" => out.name = map.next_value::<OptString>()?.0,
                        "text" => out.text = Some(map.next_value()?),
                        "ename" => out.ename = map.next_value::<OptString>()?.0,
                        "evalue" => out.evalue = map.next_value::<OptString>()?.0,
                        "traceback" => {
                            let lines = map.next_value::<LenientVec<OptString>>()?.0;
                            out.traceback = lines.into_iter().filter_map(|line| line.0).collect();
                        }
                        "data" => out.data = map.next_value()?,
                        _ => {
                            let _: IgnoredAny = map.next_value()?;
                        }
                    }
                }
                Ok(out)
            }

            otherwise!(RawOutput::default(); unit none bool i64 u64 f64 str seq);
        }

        deserializer.deserialize_any(OutputVisitor)
    }
}

/// Deserializes a JSON array, or anything else as an empty one.
struct LenientVec<T>(Vec<T>);

impl<'de, T: Deserialize<'de>> Deserialize<'de> for LenientVec<T> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct VecVisitor<T>(std::marker::PhantomData<T>);

        impl<'de, T: Deserialize<'de>> Visitor<'de> for VecVisitor<T> {
            type Value = LenientVec<T>;

            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("an array or an ignored value")
            }

            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                let mut out = Vec::with_capacity(seq.size_hint().unwrap_or(0));
                while let Some(item) = seq.next_element()? {
                    out.push(item);
                }
                Ok(LenientVec(out))
            }

            otherwise!(LenientVec(Vec::new()); unit none bool i64 u64 f64 str map);
        }

        deserializer.deserialize_any(VecVisitor(std::marker::PhantomData))
    }
}

#[derive(Default)]
struct RawCell {
    cell_type: Option<String>,
    source: Option<RawTextField>,
    outputs: Vec<RawOutput>,
    execution_count: Option<u32>,
}

impl<'de> Deserialize<'de> for RawCell {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct CellVisitor;

        impl<'de> Visitor<'de> for CellVisitor {
            type Value = RawCell;

            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("a Jupyter cell object")
            }

            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut cell = RawCell::default();
                while let Some(key) = map.next_key::<std::borrow::Cow<'de, str>>()? {
                    match key.as_ref() {
                        "cell_type" => cell.cell_type = map.next_value::<OptString>()?.0,
                        "source" => cell.source = Some(map.next_value()?),
                        "outputs" => cell.outputs = map.next_value::<LenientVec<RawOutput>>()?.0,
                        "execution_count" => cell.execution_count = map.next_value::<OptU32>()?.0,
                        _ => {
                            let _: IgnoredAny = map.next_value()?;
                        }
                    }
                }
                Ok(cell)
            }

            otherwise!(RawCell::default(); unit none bool i64 u64 f64 str seq);
        }

        deserializer.deserialize_any(CellVisitor)
    }
}

/// A notebook's `kernelspec` or `language_info`.
#[derive(Default)]
struct RawLanguage {
    language: Option<String>,
    name: Option<String>,
}

impl<'de> Deserialize<'de> for RawLanguage {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct VisitorImpl;

        impl<'de> Visitor<'de> for VisitorImpl {
            type Value = RawLanguage;

            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("a kernelspec or language_info object")
            }

            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut spec = RawLanguage::default();
                while let Some(key) = map.next_key::<std::borrow::Cow<'de, str>>()? {
                    match key.as_ref() {
                        "language" => spec.language = map.next_value::<OptString>()?.0,
                        "name" => spec.name = map.next_value::<OptString>()?.0,
                        _ => {
                            let _: IgnoredAny = map.next_value()?;
                        }
                    }
                }
                Ok(spec)
            }

            otherwise!(RawLanguage::default(); unit none bool i64 u64 f64 str seq);
        }

        deserializer.deserialize_any(VisitorImpl)
    }
}

#[derive(Default)]
struct RawMetadata {
    language_info: RawLanguage,
    kernelspec: RawLanguage,
}

impl<'de> Deserialize<'de> for RawMetadata {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct VisitorImpl;

        impl<'de> Visitor<'de> for VisitorImpl {
            type Value = RawMetadata;

            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("metadata object")
            }

            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut meta = RawMetadata::default();
                while let Some(key) = map.next_key::<std::borrow::Cow<'de, str>>()? {
                    match key.as_ref() {
                        "language_info" => meta.language_info = map.next_value()?,
                        "kernelspec" => meta.kernelspec = map.next_value()?,
                        _ => {
                            let _: IgnoredAny = map.next_value()?;
                        }
                    }
                }
                Ok(meta)
            }

            otherwise!(RawMetadata::default(); unit none bool i64 u64 f64 str seq);
        }

        deserializer.deserialize_any(VisitorImpl)
    }
}

#[derive(Default)]
struct RawNotebook {
    metadata: RawMetadata,
    cells: Vec<RawCell>,
}

impl<'de> Deserialize<'de> for RawNotebook {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct VisitorImpl;

        impl<'de> Visitor<'de> for VisitorImpl {
            type Value = RawNotebook;

            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("a Jupyter notebook JSON value")
            }

            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut nb = RawNotebook::default();
                while let Some(key) = map.next_key::<std::borrow::Cow<'de, str>>()? {
                    match key.as_ref() {
                        "metadata" => nb.metadata = map.next_value()?,
                        "cells" => nb.cells = map.next_value::<LenientVec<RawCell>>()?.0,
                        _ => {
                            let _: IgnoredAny = map.next_value()?;
                        }
                    }
                }
                Ok(nb)
            }

            otherwise!(RawNotebook::default(); unit none bool i64 u64 f64 str seq);
        }

        deserializer.deserialize_any(VisitorImpl)
    }
}

fn display_output(mut data: RawMimeData) -> Option<CellOutput> {
    select_rich_output(
        |mime| {
            let field = data.0.remove(mime)?;
            if mime.starts_with("image/") {
                field.into_truthy_media()
            } else {
                field.into_joined()
            }
        },
        true,
    )
}

fn output_of(raw: RawOutput) -> Option<CellOutput> {
    let output_type = raw.output_type?;
    match output_type.as_str() {
        "stream" => {
            let stderr = raw.name.as_deref() == Some("stderr");
            let text = raw
                .text
                .and_then(RawTextField::into_joined)
                .unwrap_or_default();
            Some(CellOutput::Stream {
                stderr,
                text,
                lines: None,
                tail: None,
            })
        }
        "error" => {
            let name = raw.ename.unwrap_or_else(|| "Error".to_string());
            let message = raw.evalue.unwrap_or_default();
            Some(CellOutput::Error {
                name,
                message,
                traceback: raw.traceback,
                parts: None,
            })
        }
        "execute_result" | "display_data" => display_output(raw.data),
        _ => None,
    }
}

fn normalize_newlines_and_trim_end(mut source: String) -> String {
    if source.contains("\r\n") {
        source = source.replace("\r\n", "\n");
    }
    let trimmed_len = source.trim_end_matches('\n').len();
    source.truncate(trimmed_len);
    source
}

pub fn parse_jupyter(json: &str) -> Result<JupyterNotebook, String> {
    let nb: RawNotebook =
        serde_json::from_str(json).map_err(|e| format!("Invalid notebook JSON: {e}"))?;
    let kernel = nb
        .metadata
        .language_info
        .name
        .as_deref()
        .or(nb.metadata.kernelspec.language.as_deref())
        .or(nb.metadata.kernelspec.name.as_deref())
        .unwrap_or("python");
    let language = fence_of(kernel);

    let mut cells = Vec::with_capacity(nb.cells.len());
    for raw in nb.cells {
        let kind = match raw.cell_type.as_deref() {
            Some("code") => JupyterCellKind::Code,
            Some("markdown") => JupyterCellKind::Markdown,
            _ => JupyterCellKind::Raw,
        };
        let source = raw
            .source
            .and_then(RawTextField::into_joined)
            .map(normalize_newlines_and_trim_end)
            .unwrap_or_default();
        let outputs = raw.outputs.into_iter().filter_map(output_of).collect();
        cells.push(JupyterCell {
            kind,
            source,
            outputs,
            count: raw.execution_count,
        });
    }

    Ok(JupyterNotebook { language, cells })
}

/// The notebook as an Orchid notebook's text, and its code cells' outputs
/// saved as a run of it would have left them.
pub fn to_orchid_notebook(nb: &JupyterNotebook) -> OrchidNotebook {
    let mut text = String::new();
    let mut utf16_len = 0;
    let mut outputs = Vec::new();
    for cell in &nb.cells {
        if !text.is_empty() {
            text.push('\n');
            utf16_len += 1;
        }
        if cell.kind != JupyterCellKind::Code {
            if !cell.source.is_empty() {
                text.push_str(&cell.source);
                text.push('\n');
                utf16_len += cell.source.encode_utf16().count() + 1;
            }
            continue;
        }
        let fence = fence_for(&cell.source);
        let at = utf16_len;
        let header_nl = if cell.source.is_empty() { "" } else { "\n" };
        let chunk = format!(
            "{fence}{}\n{}{}{fence}\n",
            nb.language, cell.source, header_nl
        );
        utf16_len += chunk.encode_utf16().count();
        text.push_str(&chunk);
        if cell.outputs.is_empty() {
            continue;
        }
        let failed = cell
            .outputs
            .iter()
            .any(|o| matches!(o, CellOutput::Error { .. }));
        outputs.push(SavedOutputs {
            code: cell.source.clone(),
            language: nb.language.clone(),
            status: if failed {
                "error".to_string()
            } else {
                "ok".to_string()
            },
            count: cell.count,
            millis: None,
            outputs: cell.outputs.clone(),
            error: None,
            at,
        });
    }
    OrchidNotebook { text, outputs }
}

/// Streams `text.split_inclusive('\n')` (or `[""]` when empty) directly as a
/// JSON array without allocating a `Vec<String>` or `Vec<Value>`.
struct SplitLines<'a>(&'a str);

impl Serialize for SplitLines<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut seq = serializer.serialize_seq(None)?;
        if self.0.is_empty() {
            seq.serialize_element("")?;
        } else {
            for line in self.0.split_inclusive('\n') {
                seq.serialize_element(line)?;
            }
        }
        seq.end()
    }
}

struct EmptyMap;

impl Serialize for EmptyMap {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_map(Some(0))?.end()
    }
}

struct SingleEntryMap<'a, V>(&'a str, V);

impl<V: Serialize> Serialize for SingleEntryMap<'_, V> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(Some(1))?;
        map.serialize_entry(self.0, &self.1)?;
        map.end()
    }
}

enum ExportData<'a> {
    Lines(&'a str),
    Raw(&'a str),
}

impl Serialize for ExportData<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match *self {
            ExportData::Lines(s) => SplitLines(s).serialize(serializer),
            ExportData::Raw(s) => serializer.serialize_str(s),
        }
    }
}

enum ExportedJupyterOutput<'a> {
    Stream {
        name: &'static str,
        text: std::borrow::Cow<'a, str>,
    },
    ExecuteResult {
        count: Option<u32>,
        text: &'a str,
    },
    Display {
        mime: &'a str,
        data: ExportData<'a>,
    },
    Error {
        name: &'a str,
        message: &'a str,
        traceback: &'a [String],
    },
}

impl Serialize for ExportedJupyterOutput<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        // Keys are serialized in alphabetical order to match `serde_json::Value`'s BTreeMap output.
        match self {
            ExportedJupyterOutput::Stream { name, text } => {
                let mut map = serializer.serialize_map(Some(3))?;
                map.serialize_entry("name", name)?;
                map.serialize_entry("output_type", "stream")?;
                map.serialize_entry("text", &SplitLines(text))?;
                map.end()
            }
            ExportedJupyterOutput::ExecuteResult { count, text } => {
                let mut map = serializer.serialize_map(Some(4))?;
                map.serialize_entry("data", &SingleEntryMap("text/plain", SplitLines(text)))?;
                map.serialize_entry("execution_count", count)?;
                map.serialize_entry("metadata", &EmptyMap)?;
                map.serialize_entry("output_type", "execute_result")?;
                map.end()
            }
            ExportedJupyterOutput::Display { mime, data } => {
                let mut map = serializer.serialize_map(Some(3))?;
                map.serialize_entry("data", &SingleEntryMap(mime, data))?;
                map.serialize_entry("metadata", &EmptyMap)?;
                map.serialize_entry("output_type", "display_data")?;
                map.end()
            }
            ExportedJupyterOutput::Error {
                name,
                message,
                traceback,
            } => {
                let mut map = serializer.serialize_map(Some(4))?;
                map.serialize_entry("ename", name)?;
                map.serialize_entry("evalue", message)?;
                map.serialize_entry("output_type", "error")?;
                map.serialize_entry("traceback", traceback)?;
                map.end()
            }
        }
    }
}

fn jupyter_outputs<'a>(
    outputs: &'a [CellOutput],
    count: Option<u32>,
) -> Vec<ExportedJupyterOutput<'a>> {
    let mut out: Vec<ExportedJupyterOutput<'a>> = Vec::with_capacity(outputs.len());

    fn push_output<'a>(
        o: &'a CellOutput,
        count: Option<u32>,
        out: &mut Vec<ExportedJupyterOutput<'a>>,
    ) {
        match o {
            CellOutput::Stream { stderr, text, .. } => {
                let name = if *stderr { "stderr" } else { "stdout" };
                if let Some(ExportedJupyterOutput::Stream {
                    name: prev_name,
                    text: prev_text,
                }) = out.last_mut()
                    && *prev_name == name
                {
                    prev_text.to_mut().push_str(text);
                    return;
                }
                out.push(ExportedJupyterOutput::Stream {
                    name,
                    text: std::borrow::Cow::Borrowed(text),
                });
            }
            CellOutput::Value { text, .. } => {
                out.push(ExportedJupyterOutput::ExecuteResult { count, text });
            }
            CellOutput::Markup { mime, text } => {
                out.push(ExportedJupyterOutput::Display {
                    mime,
                    data: ExportData::Lines(text),
                });
            }
            CellOutput::Image { mime, data } => {
                let data = if mime == "image/svg+xml" {
                    ExportData::Lines(data)
                } else {
                    ExportData::Raw(data)
                };
                out.push(ExportedJupyterOutput::Display { mime, data });
            }
            CellOutput::Error {
                name,
                message,
                traceback,
                ..
            } => {
                out.push(ExportedJupyterOutput::Error {
                    name,
                    message,
                    traceback,
                });
            }
            CellOutput::Display { output, .. } => push_output(output, count, out),
            CellOutput::Started { .. }
            | CellOutput::Media { .. }
            | CellOutput::Note { .. }
            | CellOutput::Installing { .. }
            | CellOutput::Installed { .. }
            | CellOutput::Input { .. }
            | CellOutput::Clear
            | CellOutput::Truncated => {}
        }
    }

    for o in outputs {
        push_output(o, count, &mut out);
    }
    out
}

/// Fields in alphabetical order, as `ExportedJupyterOutput`'s keys are.
#[derive(Serialize)]
#[serde(tag = "cell_type", rename_all = "lowercase")]
enum ExportedCell<'a> {
    Markdown {
        id: String,
        metadata: EmptyMap,
        #[serde(serialize_with = "split_lines")]
        source: String,
    },
    Code {
        execution_count: Option<u32>,
        id: String,
        metadata: EmptyMap,
        outputs: Vec<ExportedJupyterOutput<'a>>,
        #[serde(serialize_with = "split_lines")]
        source: String,
    },
}

fn split_lines<S: Serializer>(text: &str, serializer: S) -> Result<S::Ok, S::Error> {
    SplitLines(text).serialize(serializer)
}

#[derive(Serialize)]
struct ExportedKernelspec<'a> {
    display_name: &'a str,
    language: &'a str,
    name: &'a str,
}

#[derive(Serialize)]
struct ExportedLanguageInfo<'a> {
    name: &'a str,
}

#[derive(Serialize)]
struct ExportedMetadata<'a> {
    kernelspec: ExportedKernelspec<'a>,
    language_info: ExportedLanguageInfo<'a>,
}

#[derive(Serialize)]
struct ExportedNotebook<'a> {
    cells: &'a [ExportedCell<'a>],
    metadata: ExportedMetadata<'a>,
    nbformat: u8,
    nbformat_minor: u8,
}

/// Parse an opening code fence line (`^(\`{3,}|~{3,})\s*(\S*)`).
fn parse_fence_open(line: &str) -> Option<(u8, usize, &str)> {
    let bytes = line.as_bytes();
    let ch = *bytes.first()?;
    if ch != b'`' && ch != b'~' {
        return None;
    }
    let len = bytes.iter().take_while(|&&b| b == ch).count();
    if len < 3 {
        return None;
    }
    let after = line[len..].trim_start();
    let lang = after.split_whitespace().next().unwrap_or("");
    Some((ch, len, lang))
}

fn is_fence_close(line: &str, ch: u8, min_len: usize) -> bool {
    let bytes = line.as_bytes();
    let len = bytes.iter().take_while(|&&b| b == ch).count();
    len >= min_len && line[len..].trim().is_empty()
}

pub fn from_orchid_notebook(text: &str, language: &str, saved: &[ExportedOutputs]) -> String {
    from_orchid_notebook_with_id(text, language, saved, &mut next_cell_id)
}

fn split_fenced_blocks(text: &str, mut keep_code: impl FnMut(&str) -> bool) -> Vec<NotebookPart> {
    let body = frontmatter::split(text).map_or(text, |fm| &text[fm.body_start..]);
    let mut parts: Vec<NotebookPart> = Vec::new();
    let mut prose_start: Option<usize> = None;
    let mut prose_end = 0usize;

    let flush_prose =
        |prose_start: &mut Option<usize>, prose_end: usize, parts: &mut Vec<NotebookPart>| {
            if let Some(start) = prose_start.take() {
                let source = body[start..prose_end].trim_matches('\n');
                if !source.is_empty() {
                    parts.push(NotebookPart {
                        md: true,
                        text: source.to_string(),
                    });
                }
            }
        };

    let mut pos = 0usize;
    let bytes = body.as_bytes();
    while pos < bytes.len() {
        let line_end = match bytes[pos..].iter().position(|&b| b == b'\n') {
            Some(rel) => pos + rel + 1,
            None => bytes.len(),
        };
        let line = &body[pos..line_end];
        let Some((ch, fence_len, open_lang)) = parse_fence_open(line) else {
            if prose_start.is_none() {
                prose_start = Some(pos);
            }
            prose_end = line_end;
            pos = line_end;
            continue;
        };
        let code_start = line_end;
        let mut scan = line_end;
        let mut code_end = line_end;
        while scan < bytes.len() {
            let next_end = match bytes[scan..].iter().position(|&b| b == b'\n') {
                Some(rel) => scan + rel + 1,
                None => bytes.len(),
            };
            if is_fence_close(&body[scan..next_end], ch, fence_len) {
                code_end = scan;
                scan = next_end;
                break;
            }
            code_end = next_end;
            scan = next_end;
        }
        if !open_lang.is_empty() && keep_code(open_lang) {
            flush_prose(&mut prose_start, prose_end, &mut parts);
            let raw_code = &body[code_start..code_end];
            let code = raw_code.strip_suffix('\n').unwrap_or(raw_code);
            parts.push(NotebookPart {
                md: false,
                text: code.to_string(),
            });
        } else {
            if prose_start.is_none() {
                prose_start = Some(pos);
            }
            prose_end = scan;
        }
        pos = scan;
    }
    flush_prose(&mut prose_start, prose_end, &mut parts);
    parts
}

pub(crate) fn code_cells(text: &str, language: &str) -> impl Iterator<Item = String> {
    split_fenced_blocks(text, |name| {
        crate::languages::canonical(name).as_deref() == Some(language)
    })
    .into_iter()
    .filter(|part| !part.md)
    .map(|part| part.text)
}

fn from_orchid_notebook_with_id(
    text: &str,
    language: &str,
    saved: &[ExportedOutputs],
    cell_id: &mut dyn FnMut() -> String,
) -> String {
    let target_lang = fence_of(language);
    let mut by_code: HashMap<&str, VecDeque<&ExportedOutputs>> = HashMap::new();
    for entry in saved {
        by_code
            .entry(entry.code.as_str())
            .or_default()
            .push_back(entry);
    }

    let mut est_bytes = text.len() + 256;
    for entry in saved {
        for o in &entry.outputs {
            match o {
                CellOutput::Image { data, .. } => est_bytes += data.len() + 128,
                CellOutput::Stream { text, .. }
                | CellOutput::Value { text, .. }
                | CellOutput::Markup { text, .. } => est_bytes += text.len() + 128,
                _ => est_bytes += 128,
            }
        }
    }

    let cells: Vec<ExportedCell<'_>> =
        split_fenced_blocks(text, |open_lang| fence_of(open_lang) == target_lang)
            .into_iter()
            .map(|part| {
                if part.md {
                    ExportedCell::Markdown {
                        id: cell_id(),
                        metadata: EmptyMap,
                        source: part.text,
                    }
                } else {
                    let ran = by_code
                        .get_mut(part.text.as_str())
                        .and_then(VecDeque::pop_front);
                    let count = ran.and_then(|r| r.count);
                    let outs = ran.map_or_else(Vec::new, |r| jupyter_outputs(&r.outputs, r.count));
                    ExportedCell::Code {
                        execution_count: count,
                        id: cell_id(),
                        metadata: EmptyMap,
                        outputs: outs,
                        source: part.text,
                    }
                }
            })
            .collect();

    let display_name = crate::languages::by_id(language).map_or(language, |l| l.name);
    let kernelspec_name = if language == "python" {
        "python3"
    } else {
        language
    };
    let notebook = ExportedNotebook {
        cells: &cells,
        metadata: ExportedMetadata {
            kernelspec: ExportedKernelspec {
                display_name,
                language,
                name: kernelspec_name,
            },
            language_info: ExportedLanguageInfo { name: language },
        },
        nbformat: 4,
        nbformat_minor: 5,
    };

    let mut buf = Vec::with_capacity(est_bytes);
    let formatter = serde_json::ser::PrettyFormatter::with_indent(b" ");
    let mut ser = serde_json::Serializer::with_formatter(&mut buf, formatter);
    notebook
        .serialize(&mut ser)
        .expect("notebook value always serializes cleanly");
    buf.push(b'\n');
    String::from_utf8(buf).expect("JSON output is valid UTF-8")
}

// Pluto.jl notebook conversion

pub fn is_pluto(text: &str) -> bool {
    text.starts_with(PLUTO_HEADER)
}

fn is_package_cell_id(id: &str) -> bool {
    id.len() == 36
        && &id[..35] == "00000000-0000-0000-0000-00000000000"
        && matches!(id.as_bytes()[35], b'1' | b'2')
}

fn cell_code(lines: &[&str]) -> String {
    let mut code = lines.join("\n");
    let trimmed_len = code.trim_end().len();
    code.truncate(trimmed_len);
    if let Some(after) = code.strip_prefix("#=╠═╡\n")
        && let Some(before_end) = after.strip_suffix("╠═╡ =#")
    {
        let inner = before_end.trim_end_matches([' ', '\t', '\r']);
        if let Some(stripped) = inner.strip_suffix('\n') {
            return stripped.to_string();
        }
    }
    code
}

/// A Pluto notebook's cells, in the order they show: each its code.
pub fn pluto_cells(text: &str) -> Vec<String> {
    let mut cells: HashMap<&str, Vec<&str>> = HashMap::new();
    let mut seen_order: Vec<&str> = Vec::new();
    let mut order: Vec<&str> = Vec::new();
    let mut current_id: Option<&str> = None;
    let mut in_order = false;

    for raw_line in text.split('\n') {
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        if line.starts_with(PLUTO_ORDER) {
            in_order = true;
            current_id = None;
            continue;
        }
        if in_order {
            if let Some(rest) = line
                .strip_prefix("# ╠═")
                .or_else(|| line.strip_prefix("# ╟─"))
                && let Some(id) = rest.split_whitespace().next()
            {
                order.push(id);
            }
            continue;
        }
        if let Some(rest) = line.strip_prefix(PLUTO_CELL) {
            let id = rest.trim();
            if !cells.contains_key(id) {
                seen_order.push(id);
            }
            cells.insert(id, Vec::new());
            current_id = Some(id);
            continue;
        }
        if let Some(id) = current_id
            && let Some(buf) = cells.get_mut(id)
        {
            if buf.is_empty() && line.starts_with("# ╠═╡ ") {
                continue;
            }
            buf.push(line);
        }
    }

    let ids = if order.is_empty() { seen_order } else { order };
    ids.into_iter()
        .filter(|id| !is_package_cell_id(id))
        .filter_map(|id| cells.get(id).map(|lines| cell_code(lines)))
        .collect()
}

fn unescape_pluto_md(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\\'
            && let Some(&next) = chars.peek()
            && matches!(next, '$' | '"' | '\\')
        {
            out.push(next);
            chars.next();
            continue;
        }
        out.push(c);
    }
    out.trim().to_string()
}

fn markdown_of(code: &str) -> Option<String> {
    if let Some(rest) = code.strip_prefix("md\"\"\"")
        && let Some(inner) = rest.strip_suffix("\"\"\"")
    {
        let inner = inner.strip_prefix('\n').unwrap_or(inner);
        let inner = inner.strip_suffix('\n').unwrap_or(inner);
        return Some(unescape_pluto_md(inner));
    }
    if let Some(rest) = code.strip_prefix("md\"")
        && let Some(inner) = rest.strip_suffix('"')
    {
        // Verify unescaped quotes inside single-quoted string.
        let mut escaped = false;
        for c in inner.chars() {
            if escaped {
                escaped = false;
            } else if c == '\\' {
                escaped = true;
            } else if c == '"' {
                return None;
            }
        }
        if !escaped {
            return Some(unescape_pluto_md(inner));
        }
    }
    None
}

fn is_ident_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_'
}

fn is_ident_cont(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn take_simple_num(s: &str) -> Option<(&str, &str)> {
    let bytes = s.as_bytes();
    let mut i = 0usize;
    if bytes.get(i) == Some(&b'-') {
        i += 1;
    }
    let start_digits = i;
    while i < bytes.len()
        && (bytes[i].is_ascii_digit() || (bytes[i] == b'.' && bytes.get(i + 1) != Some(&b'.')))
    {
        i += 1;
    }
    if i == start_digits {
        return None;
    }
    Some((&s[..i], &s[i..]))
}

fn slider_of(code: &str) -> Option<String> {
    let trimmed = code.trim();
    let after_bind = trimmed.strip_prefix("@bind")?;
    if !after_bind.starts_with(char::is_whitespace) {
        return None;
    }
    let rest = after_bind.trim_start();
    let name_len = rest.bytes().take_while(|&b| is_ident_cont(b)).count();
    if name_len == 0 || !is_ident_start(rest.as_bytes()[0]) {
        return None;
    }
    let name = &rest[..name_len];
    let after_name = &rest[name_len..];
    if !after_name.starts_with(char::is_whitespace) {
        return None;
    }
    let rest = after_name.trim_start();
    let rest = rest.strip_prefix("PlutoUI.").unwrap_or(rest);
    let inner = rest.strip_prefix("Slider(")?.strip_suffix(')')?;
    let mut cur = inner.trim_start();
    let (lo, after_lo) = take_simple_num(cur)?;
    cur = after_lo.trim_start().strip_prefix(':')?.trim_start();
    let (mid_or_hi, after_second) = take_simple_num(cur)?;
    let (mid, hi, tail) = if let Some(after_colon) = after_second.trim_start().strip_prefix(':') {
        let (hi, after_hi) = take_simple_num(after_colon.trim_start())?;
        (Some(mid_or_hi), hi, after_hi)
    } else {
        (None, mid_or_hi, after_second)
    };
    let step = mid.map_or_else(String::new, |m| format!(" step {m}"));
    let start = find_default_arg(tail).map_or_else(String::new, |s| format!(" = {s}"));
    Some(format!("#| slider: {name} {lo}..{hi}{step}{start}"))
}

fn find_default_arg(mut s: &str) -> Option<&str> {
    while let Some(pos) = s.find("default") {
        let after = &s[pos + "default".len()..];
        let trimmed = after.trim_start();
        if let Some(after_eq) = trimmed.strip_prefix('=')
            && let Some((num, _)) = take_simple_num(after_eq.trim_start())
        {
            return Some(num);
        }
        s = after;
    }
    None
}

pub fn from_pluto(text: &str) -> String {
    let mut parts = Vec::new();
    for code in pluto_cells(text) {
        if code.trim().is_empty() {
            continue;
        }
        if let Some(md) = markdown_of(&code) {
            if !md.is_empty() {
                parts.push(md);
            }
            continue;
        }
        let fence = fence_for(&code);
        let body = slider_of(&code).unwrap_or(code);
        parts.push(format!("{fence}julia\n{body}\n{fence}"));
    }
    format!("{}\n", parts.join("\n\n"))
}

struct Slider {
    name: String,
    min: f64,
    max: f64,
    step: f64,
    value: f64,
    int: bool,
}

fn take_slider_num(s: &str) -> Option<(&str, &str)> {
    let bytes = s.as_bytes();
    let mut i = 0usize;
    if bytes.get(i) == Some(&b'-') {
        i += 1;
    }
    let digits_before = bytes[i..].iter().take_while(|b| b.is_ascii_digit()).count();
    if digits_before > 0 {
        i += digits_before;
        if bytes.get(i) == Some(&b'.') && bytes.get(i + 1) != Some(&b'.') {
            i += 1;
            let frac = bytes[i..].iter().take_while(|b| b.is_ascii_digit()).count();
            i += frac;
        }
        Some((&s[..i], &s[i..]))
    } else if bytes.get(i) == Some(&b'.') {
        i += 1;
        let frac = bytes[i..].iter().take_while(|b| b.is_ascii_digit()).count();
        if frac == 0 {
            return None;
        }
        i += frac;
        Some((&s[..i], &s[i..]))
    } else {
        None
    }
}

fn parse_slider(line: &str) -> Option<Slider> {
    let trimmed = line.trim();
    let rest = trimmed
        .strip_prefix("#|")
        .or_else(|| trimmed.strip_prefix("//|"))?;
    let rest = rest.trim_start().strip_prefix("slider:")?.trim_start();
    let bytes = rest.as_bytes();
    if bytes.is_empty() || !is_ident_start(bytes[0]) {
        return None;
    }
    let name_len = bytes
        .iter()
        .take_while(|&&b| b.is_ascii_alphanumeric() || b == b'_' || b == b'.')
        .count();
    let name = rest[..name_len].to_string();
    let after_name = &rest[name_len..];
    if !after_name.starts_with(char::is_whitespace) {
        return None;
    }
    let (lo_text, after_lo) = take_slider_num(after_name.trim_start())?;
    let after_dots = after_lo.trim_start().strip_prefix("..")?;
    let (hi_text, mut tail) = take_slider_num(after_dots.trim_start())?;

    let mut step_text: Option<&str> = None;
    if tail.starts_with(char::is_whitespace) {
        let after_ws = tail.trim_start();
        if let Some(after_step) = after_ws.strip_prefix("step")
            && after_step.starts_with(char::is_whitespace)
        {
            let (st, rest_tail) = take_slider_num(after_step.trim_start())?;
            step_text = Some(st);
            tail = rest_tail;
        }
    }

    let mut start_text: Option<&str> = None;
    let trimmed_tail = tail.trim_start();
    if let Some(after_eq) = trimmed_tail.strip_prefix('=') {
        let (st, rest_tail) = take_slider_num(after_eq.trim_start())?;
        start_text = Some(st);
        tail = rest_tail;
    }
    if !tail.trim().is_empty() {
        return None;
    }

    let int = [Some(lo_text), Some(hi_text), step_text, start_text]
        .into_iter()
        .flatten()
        .all(|t| !t.contains('.'));
    let a: f64 = lo_text.parse().ok()?;
    let b: f64 = hi_text.parse().ok()?;
    let (min, max) = if a <= b { (a, b) } else { (b, a) };
    if min == max {
        return None;
    }
    let step = match step_text {
        Some(st) => {
            let s: f64 = st.parse().ok()?;
            let abs = s.abs();
            if abs == 0.0 { 1.0 } else { abs }
        }
        None => {
            if int {
                1.0
            } else {
                (max - min) / 100.0
            }
        }
    };
    let value = match start_text {
        Some(st) => st.parse::<f64>().ok()?.clamp(min, max),
        None => min,
    };
    Some(Slider {
        name,
        min: normalize_zero(min),
        max: normalize_zero(max),
        step: normalize_zero(step),
        value: normalize_zero(value),
        int,
    })
}

fn normalize_zero(v: f64) -> f64 {
    if v == 0.0 { 0.0 } else { v }
}

fn fmt_num(v: f64) -> String {
    normalize_zero(v).to_string()
}

struct NotebookPart {
    md: bool,
    text: String,
}

fn notebook_parts(text: &str) -> Vec<NotebookPart> {
    split_fenced_blocks(text, |lang| {
        let lower = lang.to_ascii_lowercase();
        lower == "julia" || lower == "jl"
    })
    .into_iter()
    .filter_map(|mut part| {
        if part.md {
            let trimmed = part.text.trim();
            if trimmed.is_empty() {
                return None;
            }
            part.text = trimmed.to_string();
        }
        Some(part)
    })
    .collect()
}

pub fn to_pluto(text: &str) -> String {
    to_pluto_with_id(text, &mut next_uuid)
}

pub fn to_pluto_with_id(text: &str, uuid: &mut dyn FnMut() -> String) -> String {
    struct PlutoCell {
        id: String,
        code: String,
        folded: bool,
    }
    let mut cells: Vec<PlutoCell> = Vec::new();
    let mut sliders = false;

    for part in notebook_parts(text) {
        if part.md {
            let escaped = part
                .text
                .replace('\\', "\\\\")
                .replace('$', "\\$")
                .replace("\"\"\"", "\\\"\\\"\\\"");
            cells.push(PlutoCell {
                id: uuid(),
                code: format!("md\"\"\"\n{escaped}\n\"\"\""),
                folded: true,
            });
            continue;
        }
        let mut rest = Vec::new();
        for line in part.text.split('\n') {
            let Some(s) = parse_slider(line) else {
                rest.push(line);
                continue;
            };
            sliders = true;
            let range = if s.int && s.step == 1.0 {
                format!("{}:{}", fmt_num(s.min), fmt_num(s.max))
            } else {
                format!("{}:{}:{}", fmt_num(s.min), fmt_num(s.step), fmt_num(s.max))
            };
            let start = if s.value == s.min {
                String::new()
            } else {
                format!(", default={}", fmt_num(s.value))
            };
            cells.push(PlutoCell {
                id: uuid(),
                code: format!("@bind {} Slider({range}{start}, show_value=true)", s.name),
                folded: false,
            });
        }
        let code = rest.join("\n").trim().to_string();
        if !code.is_empty() {
            cells.push(PlutoCell {
                id: uuid(),
                code,
                folded: false,
            });
        }
    }

    if sliders {
        cells.insert(
            0,
            PlutoCell {
                id: uuid(),
                code: "using PlutoUI".to_string(),
                folded: false,
            },
        );
    }

    let mut out = String::with_capacity(text.len() + 1024);
    out.push_str(PLUTO_HEADER);
    out.push_str("\n# v0.20.4\n\nusing Markdown\nusing InteractiveUtils\n\n");
    if sliders {
        out.push_str(PLUTO_BIND_MACRO);
    }
    for c in &cells {
        out.push_str(PLUTO_CELL);
        out.push_str(&c.id);
        out.push('\n');
        out.push_str(&c.code);
        out.push_str("\n\n");
    }
    out.push_str(PLUTO_ORDER);
    out.push('\n');
    for c in &cells {
        out.push_str(if c.folded { "# ╟─" } else { "# ╠═" });
        out.push_str(&c.id);
        out.push('\n');
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_nb() -> String {
        json!({
            "cells": [
                { "cell_type": "markdown", "source": ["# Title\n", "Some $x^2$ maths."] },
                {
                    "cell_type": "code",
                    "execution_count": 3,
                    "source": ["import math\n", "print(math.pi)\n", "2 + 2"],
                    "outputs": [
                        { "output_type": "stream", "name": "stdout", "text": ["3.14159\n"] },
                        { "output_type": "execute_result", "data": { "text/plain": ["4"], "text/html": ["<b>4</b>"] } },
                    ],
                },
                {
                    "cell_type": "code",
                    "execution_count": 4,
                    "source": "1/0",
                    "outputs": [
                        { "output_type": "error", "ename": "ZeroDivisionError", "evalue": "division by zero", "traceback": ["tb"] },
                    ],
                },
                {
                    "cell_type": "code",
                    "source": [],
                    "outputs": [
                        { "output_type": "display_data", "data": { "image/png": "iVBO\nRw==\n", "text/plain": "<Figure>" } },
                    ],
                },
            ],
            "metadata": { "kernelspec": { "name": "python3", "language": "python" } },
        })
        .to_string()
    }

    const SAMPLE_PLUTO: &str = r####"### A Pluto.jl notebook ###
# v0.19.46

using Markdown
using InteractiveUtils

# ╔═╡ b2
x = 1

# ╔═╡ a1
md"""
# Sums

The total is $(x) here.
"""

# ╔═╡ c3
@bind n Slider(1:100, default=10)

# ╔═╡ d4
# ╠═╡ disabled = true
#=╠═╡
y = x + n
  ╠═╡ =#

# ╔═╡ e5
function f(a)
    a + 1
end

# ╔═╡ 00000000-0000-0000-0000-000000000001
PLUTO_PROJECT_TOML_CONTENTS = """
[deps]
"""

# ╔═╡ Cell order:
# ╟─a1
# ╠═b2
# ╠═c3
# ╠═d4
# ╠═e5
# ╟─00000000-0000-0000-0000-000000000001
"####;

    #[test]
    fn reads_cells_and_outputs_pictures_before_text() {
        let nb = parse_jupyter(&sample_nb()).unwrap();
        assert_eq!(nb.language, "python");
        assert_eq!(
            nb.cells.iter().map(|c| c.kind).collect::<Vec<_>>(),
            vec![
                JupyterCellKind::Markdown,
                JupyterCellKind::Code,
                JupyterCellKind::Code,
                JupyterCellKind::Code,
            ]
        );
        assert_eq!(nb.cells[1].source, "import math\nprint(math.pi)\n2 + 2");
        assert_eq!(
            nb.cells[1].outputs,
            vec![
                CellOutput::Stream {
                    stderr: false,
                    text: "3.14159\n".into(),
                    lines: None,
                    tail: None,
                },
                CellOutput::Value {
                    text: "4".into(),
                    parts: None,
                },
            ]
        );
        assert_eq!(
            nb.cells[2].outputs[0],
            CellOutput::Error {
                name: "ZeroDivisionError".into(),
                message: "division by zero".into(),
                traceback: vec!["tb".into()],
                parts: None,
            }
        );
        assert_eq!(
            nb.cells[3].outputs,
            vec![CellOutput::Image {
                mime: "image/png".into(),
                data: "iVBORw==".into(),
            }]
        );
    }

    #[test]
    fn markdown_latex_and_html_placeholder_rules() {
        let shown = |data: Value| -> Vec<CellOutput> {
            let raw = json!({
                "cells": [{ "cell_type": "code", "source": "", "outputs": [{ "output_type": "display_data", "data": data }] }]
            })
            .to_string();
            parse_jupyter(&raw).unwrap().cells.remove(0).outputs
        };
        assert_eq!(
            shown(
                json!({ "text/plain": "<IPython.core.display.Markdown object>", "text/markdown": "# Hi" })
            ),
            vec![CellOutput::Markup {
                mime: "text/markdown".into(),
                text: "# Hi".into(),
            }]
        );
        assert_eq!(
            shown(
                json!({ "text/plain": "<IPython.core.display.Latex object>", "text/latex": "$x$" })
            ),
            vec![CellOutput::Markup {
                mime: "text/latex".into(),
                text: "$x$".into(),
            }]
        );
        assert_eq!(
            shown(
                json!({ "text/plain": "<IPython.core.display.HTML object>", "text/html": "<b>x</b>" })
            ),
            vec![CellOutput::Markup {
                mime: "text/html".into(),
                text: "<b>x</b>".into(),
            }]
        );
        assert_eq!(
            shown(json!({ "text/plain": "   a\n0  1", "text/html": "<table/>" })),
            vec![CellOutput::Value {
                text: "   a\n0  1".into(),
                parts: None,
            }]
        );
    }

    #[test]
    fn kernels_languages_become_notebook_fences() {
        assert_eq!(fence_of("C++17"), "cpp");
        assert_eq!(fence_of("xcpp17"), "cpp");
        assert_eq!(fence_of("Julia"), "julia");
        assert_eq!(fence_of("R"), "r");
    }

    #[test]
    fn orchid_notebook_keeps_outputs_at_fences_and_longer_fences() {
        let parsed = parse_jupyter(&sample_nb()).unwrap();
        let OrchidNotebook { text, outputs } = to_orchid_notebook(&parsed);
        assert_eq!(
            text,
            [
                "# Title\nSome $x^2$ maths.\n",
                "```python\nimport math\nprint(math.pi)\n2 + 2\n```\n",
                "```python\n1/0\n```\n",
                "```python\n```\n",
            ]
            .join("\n")
        );
        assert_eq!(outputs[0].code, "import math\nprint(math.pi)\n2 + 2");
        assert_eq!(outputs[0].status, "ok");
        assert_eq!(outputs[0].count, Some(3));
        assert!(text[outputs[0].at..].starts_with("```python"));
        assert_eq!(outputs[1].status, "error");
        assert_eq!(outputs[1].count, Some(4));
        assert_eq!(outputs[2].code, "");

        let nested = JupyterNotebook {
            language: "python".into(),
            cells: vec![JupyterCell {
                kind: JupyterCellKind::Code,
                source: "s = \"\"\"\n```\n\"\"\"".into(),
                outputs: Vec::new(),
                count: None,
            }],
        };
        assert!(
            to_orchid_notebook(&nested)
                .text
                .contains("````python\ns = \"\"\"\n```\n\"\"\"\n````\n")
        );
    }

    #[test]
    fn roundtrips_orchid_to_jupyter_and_merges_streams() {
        let parsed = parse_jupyter(&sample_nb()).unwrap();
        let OrchidNotebook { text, outputs } = to_orchid_notebook(&parsed);
        let exported: Vec<ExportedOutputs> = outputs
            .into_iter()
            .map(|o| ExportedOutputs {
                code: o.code,
                count: o.count,
                outputs: o.outputs,
            })
            .collect();
        let back_json = from_orchid_notebook(&text, "python", &exported);
        let back_val: Value = serde_json::from_str(&back_json).unwrap();
        assert_eq!(back_val["nbformat"], 4);
        assert_eq!(back_val["metadata"]["kernelspec"]["name"], "python3");

        let back = parse_jupyter(&back_json).unwrap();
        assert_eq!(
            back.cells
                .iter()
                .map(|c| c.outputs.clone())
                .collect::<Vec<_>>(),
            parsed
                .cells
                .iter()
                .map(|c| c.outputs.clone())
                .collect::<Vec<_>>()
        );
        assert_eq!(
            back.cells.iter().map(|c| c.count).collect::<Vec<_>>(),
            parsed.cells.iter().map(|c| c.count).collect::<Vec<_>>()
        );

        let pieces = vec![
            CellOutput::Stream {
                stderr: false,
                text: "a\n".into(),
                lines: None,
                tail: None,
            },
            CellOutput::Stream {
                stderr: false,
                text: "b\n".into(),
                lines: None,
                tail: None,
            },
        ];
        let stream_json: Value = serde_json::from_str(&from_orchid_notebook(
            "```python\nx\n```\n",
            "python",
            &[ExportedOutputs {
                code: "x".into(),
                count: Some(1),
                outputs: pieces,
            }],
        ))
        .unwrap();
        assert_eq!(
            stream_json["cells"][0]["outputs"],
            json!([{ "output_type": "stream", "name": "stdout", "text": ["a\n", "b\n"] }])
        );
        assert_eq!(stream_json["cells"][0]["execution_count"], 1);
    }

    #[test]
    fn svg_duplicate_cells_and_fence_aliases() {
        let svg = "<svg xmlns=\"http://www.w3.org/2000/svg\"><text>é</text></svg>";
        let raw = json!({
            "cells": [{ "cell_type": "code", "execution_count": 1, "source": "plot()", "outputs": [{ "output_type": "display_data", "data": { "image/svg+xml": [svg] } }] }],
            "metadata": { "kernelspec": { "name": "python3", "language": "python" } },
        })
        .to_string();
        let parsed = parse_jupyter(&raw).unwrap();
        assert_eq!(
            parsed.cells[0].outputs,
            vec![CellOutput::Image {
                mime: "image/svg+xml".into(),
                data: svg.into(),
            }]
        );
        let OrchidNotebook { text, outputs } = to_orchid_notebook(&parsed);
        let exported: Vec<ExportedOutputs> = outputs
            .into_iter()
            .map(|o| ExportedOutputs {
                code: o.code,
                count: o.count,
                outputs: o.outputs,
            })
            .collect();
        let exported_json: Value =
            serde_json::from_str(&from_orchid_notebook(&text, "python", &exported)).unwrap();
        assert_eq!(
            exported_json["cells"][0]["outputs"],
            json!([{ "output_type": "display_data", "data": { "image/svg+xml": [svg] }, "metadata": {} }])
        );

        let dup_text = "```python\nx\n```\n\n```python\nx\n```\n";
        let dup_saved = vec![
            ExportedOutputs {
                code: "x".into(),
                count: Some(1),
                outputs: vec![CellOutput::Value {
                    text: "1".into(),
                    parts: None,
                }],
            },
            ExportedOutputs {
                code: "x".into(),
                count: Some(2),
                outputs: vec![CellOutput::Value {
                    text: "2".into(),
                    parts: None,
                }],
            },
        ];
        let dup_json: Value =
            serde_json::from_str(&from_orchid_notebook(dup_text, "python", &dup_saved)).unwrap();
        assert_eq!(dup_json["cells"][0]["execution_count"], 1);
        assert_eq!(
            dup_json["cells"][0]["outputs"][0]["data"]["text/plain"],
            json!(["1"])
        );
        assert_eq!(dup_json["cells"][1]["execution_count"], 2);
        assert_eq!(
            dup_json["cells"][1]["outputs"][0]["data"]["text/plain"],
            json!(["2"])
        );

        let cpp_text = "```c++\nint a = 1;\n```\n\n```C++17\nint b = 2;\n```\n";
        let cpp_json: Value =
            serde_json::from_str(&from_orchid_notebook(cpp_text, "cpp", &[])).unwrap();
        let cells = parse_jupyter(&cpp_json.to_string()).unwrap().cells;
        assert_eq!(cells.len(), 2);
        assert_eq!(cells[0].kind, JupyterCellKind::Code);
        assert_eq!(cells[0].source, "int a = 1;");
        assert_eq!(cells[1].kind, JupyterCellKind::Code);
        assert_eq!(cells[1].source, "int b = 2;");
    }

    #[test]
    fn pluto_detection_cells_import_and_export() {
        assert!(is_pluto(SAMPLE_PLUTO));
        assert!(!is_pluto("x = 1"));
        assert_eq!(
            pluto_cells(SAMPLE_PLUTO),
            vec![
                "md\"\"\"\n# Sums\n\nThe total is $(x) here.\n\"\"\"",
                "x = 1",
                "@bind n Slider(1:100, default=10)",
                "y = x + n",
                "function f(a)\n    a + 1\nend",
            ]
        );
        assert_eq!(
            from_pluto(SAMPLE_PLUTO),
            "# Sums\n\nThe total is $(x) here.\n\n```julia\nx = 1\n```\n\n```julia\n#| slider: n 1..100 = 10\n```\n\n```julia\ny = x + n\n```\n\n```julia\nfunction f(a)\n    a + 1\nend\n```\n"
        );
        let stepped = SAMPLE_PLUTO.replace("Slider(1:100, default=10)", "Slider(0:0.5:2)");
        assert!(from_pluto(&stepped).contains("#| slider: n 0..2 step 0.5\n"));

        let mut n = 0usize;
        let mut id = || {
            n += 1;
            format!("id-{n}")
        };
        let notebook = "---\nlanguage: julia\n---\n\n# Title\n\nCosts $5.\n\n```julia\n#| slider: k 0..1 step 0.1 = 0.5\nz = k * 2\n```\n\n```mermaid\ngraph TD\n```\n";
        let out = to_pluto_with_id(notebook, &mut id);
        assert!(out.starts_with(
            "### A Pluto.jl notebook ###\n# v0.20.4\n\nusing Markdown\nusing InteractiveUtils\n\n"
        ));
        assert!(out.contains("macro bind(def, element)"));
        let start = out.find("# ╔═╡ id-5").unwrap();
        assert_eq!(
            &out[start..],
            "# ╔═╡ id-5\nusing PlutoUI\n\n".to_string()
                + "# ╔═╡ id-1\nmd\"\"\"\n# Title\n\nCosts \\$5.\n\"\"\"\n\n"
                + "# ╔═╡ id-2\n@bind k Slider(0:0.1:1, default=0.5, show_value=true)\n\n"
                + "# ╔═╡ id-3\nz = k * 2\n\n"
                + "# ╔═╡ id-4\nmd\"\"\"\n```mermaid\ngraph TD\n```\n\"\"\"\n\n"
                + "# ╔═╡ Cell order:\n# ╠═id-5\n# ╟─id-1\n# ╠═id-2\n# ╠═id-3\n# ╟─id-4\n"
        );

        let no_slider = "---\nlanguage: julia\n---\n\nSee:\n\n```mermaid\ngraph TD\n```\n";
        let out_no_slider = to_pluto_with_id(no_slider, &mut || "u".into());
        assert!(out_no_slider.contains("md\"\"\"\nSee:\n\n```mermaid\ngraph TD\n```\n\"\"\""));
        assert!(!out_no_slider.contains("PlutoUI"));
        assert!(!out_no_slider.contains("macro bind"));

        let code = "\"\"\"\n    f(x)\n\n```jldoctest\njulia> f(1)\n2\n```\n\"\"\"\nf(x) = x + 1";
        let pluto_doc = format!(
            "### A Pluto.jl notebook ###\n# v0.19.46\n\n# ╔═╡ a1\n{code}\n\n# ╔═╡ Cell order:\n# ╠═a1\n"
        );
        let nb_doc = from_pluto(&pluto_doc);
        assert!(nb_doc.contains(&format!("````julia\n{code}\n````")));
        assert_eq!(pluto_cells(&to_pluto(&nb_doc)), pluto_cells(&pluto_doc));

        let round =
            "# Title\n\nSome $x$ maths.\n\n```julia\nx = 1\n```\n\n```julia\ny = x + 1\n```\n";
        assert_eq!(from_pluto(&to_pluto(round)), round);
    }
}
