//! A note's headings, from pulldown-cmark's events. `orchid-text-wasm` builds
//! this file too, for the outline of the note being edited.

use std::ops::Range;

use pulldown_cmark::{Event, Options, Tag, TagEnd};

pub fn options() -> Options {
    Options::ENABLE_TABLES
        | Options::ENABLE_MATH
        | Options::ENABLE_STRIKETHROUGH
        | Options::ENABLE_TASKLISTS
}

/// Collects heading text as the events go by.
#[derive(Default)]
pub struct HeadingReader {
    open: Option<(u8, usize, String)>,
}

impl HeadingReader {
    /// Reads one event of `body`; at a heading's end gives its level, where in
    /// `body` it starts, and its text.
    pub fn read(
        &mut self,
        body: &str,
        event: &Event<'_>,
        range: &Range<usize>,
    ) -> Option<(u8, usize, String)> {
        if let Event::Start(Tag::Heading { level, .. }) = event {
            self.open = Some((*level as u8, range.start, String::new()));
            return None;
        }
        let (_, _, text) = self.open.as_mut()?;
        match event {
            // Code and math keep their text, as Obsidian shows them and as
            // `[[Note#Heading]]` links spell them.
            Event::Text(t) | Event::Code(t) => text.push_str(t),
            Event::InlineMath(_) | Event::DisplayMath(_) => text.push_str(&body[range.clone()]),
            Event::SoftBreak | Event::HardBreak => text.push(' '),
            Event::End(TagEnd::Heading(_)) => {
                let (level, start, text) = self.open.take()?;
                return Some((level, start, strip_block_id(text.trim()).to_string()));
            }
            _ => {}
        }
        None
    }
}

/// `s` without the ` ^block-id` after its text.
pub fn strip_block_id(s: &str) -> &str {
    match s.rfind('^') {
        Some(i) if is_block_id(&s[i + 1..]) && s[..i].ends_with(char::is_whitespace) => {
            s[..i].trim_end()
        }
        _ => s,
    }
}

fn is_block_id(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}
