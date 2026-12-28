//! Minimal HTML DOM arena and entity/style helpers for `paste`.

use std::borrow::Cow;

#[derive(Debug, Clone)]
pub(crate) enum NodeKind {
    Document,
    Element {
        tag_lower: String,
        attrs: Vec<(String, String)>,
    },
    Text(String),
    Comment,
}

#[derive(Debug, Clone)]
pub(crate) struct Node {
    pub(crate) kind: NodeKind,
    pub(crate) parent: Option<usize>,
    pub(crate) children: Vec<usize>,
}

#[derive(Debug, Clone)]
pub(crate) struct Doc {
    pub(crate) nodes: Vec<Node>,
}

const VOID_TAGS: &[&str] = &[
    "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source",
    "track", "wbr",
];

const RAW_TEXT_TAGS: &[&str] = &["script", "style", "title", "textarea", "xmp"];

const AUTO_CLOSE_P_BY: &[&str] = &[
    "address",
    "article",
    "aside",
    "blockquote",
    "details",
    "div",
    "dl",
    "fieldset",
    "figcaption",
    "figure",
    "footer",
    "form",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "header",
    "hr",
    "main",
    "nav",
    "ol",
    "p",
    "pre",
    "section",
    "table",
    "ul",
];

fn is_void(tag_lower: &str) -> bool {
    VOID_TAGS.contains(&tag_lower)
}

fn is_raw_text(tag_lower: &str) -> bool {
    RAW_TEXT_TAGS.contains(&tag_lower)
}

impl Doc {
    pub(crate) fn new() -> Self {
        Self {
            nodes: vec![Node {
                kind: NodeKind::Document,
                parent: None,
                children: Vec::new(),
            }],
        }
    }

    pub(crate) fn alloc(&mut self, kind: NodeKind) -> usize {
        let id = self.nodes.len();
        self.nodes.push(Node {
            kind,
            parent: None,
            children: Vec::new(),
        });
        id
    }

    pub(crate) fn append_child(&mut self, parent: usize, child: usize) {
        self.detach(child);
        self.nodes[child].parent = Some(parent);
        self.nodes[parent].children.push(child);
    }

    pub(crate) fn detach(&mut self, id: usize) {
        if let Some(p) = self.nodes[id].parent.take() {
            self.nodes[p].children.retain(|&c| c != id);
        }
    }

    pub(crate) fn tag_lower(&self, id: usize) -> Option<&str> {
        match &self.nodes[id].kind {
            NodeKind::Element { tag_lower, .. } => Some(tag_lower.as_str()),
            _ => None,
        }
    }

    pub(crate) fn attr(&self, id: usize, name: &str) -> Option<&str> {
        match &self.nodes[id].kind {
            NodeKind::Element { attrs, .. } => attrs
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case(name))
                .map(|(_, v)| v.as_str()),
            _ => None,
        }
    }

    pub(crate) fn has_attr(&self, id: usize, name: &str) -> bool {
        self.attr(id, name).is_some()
    }

    pub(crate) fn has_class(&self, id: usize, class: &str) -> bool {
        self.attr(id, "class")
            .is_some_and(|c| c.split_ascii_whitespace().any(|tok| tok == class))
    }

    pub(crate) fn has_ancestor_or_self_class(&self, mut id: usize, class: &str) -> bool {
        loop {
            if self.has_class(id, class) {
                return true;
            }
            match self.nodes[id].parent {
                Some(p) => id = p,
                None => return false,
            }
        }
    }

    pub(crate) fn element_children(&self, id: usize) -> Vec<usize> {
        self.nodes[id]
            .children
            .iter()
            .copied()
            .filter(|&c| matches!(self.nodes[c].kind, NodeKind::Element { .. }))
            .collect()
    }

    pub(crate) fn find_first(
        &self,
        root: usize,
        pred: impl Fn(&Doc, usize) -> bool,
    ) -> Option<usize> {
        let mut stack = vec![root];
        while let Some(id) = stack.pop() {
            for &c in &self.nodes[id].children {
                if pred(self, c) {
                    return Some(c);
                }
            }
            for &c in self.nodes[id].children.iter().rev() {
                stack.push(c);
            }
        }
        None
    }

    /// Whether `list` is a gallery: every item leads with a picture in a block
    /// of its own (not an icon in a line of text), so it isn't really a list.
    pub(crate) fn is_picture_list(&self, list: usize) -> bool {
        let items: Vec<usize> = self
            .element_children(list)
            .into_iter()
            .filter(|&c| self.tag_lower(c) == Some("li"))
            .collect();
        // A gallery's title can come first, as an item of its own.
        let titled = items.len() > 2
            && self
                .find_first(items[0], |d, n| d.tag_lower(n) == Some("img"))
                .is_none();
        !items.is_empty()
            && items[usize::from(titled)..]
                .iter()
                .all(|&li| self.leads_with_picture(li))
    }

    fn leads_with_picture(&self, li: usize) -> bool {
        let Some(img) = self.find_first(li, |d, n| d.tag_lower(n) == Some("img")) else {
            return false;
        };
        let mut block = img;
        while block != li
            && !matches!(
                self.tag_lower(block),
                Some("div" | "p" | "figure" | "section" | "article")
            )
        {
            match self.nodes[block].parent {
                Some(parent) => block = parent,
                None => return false,
            }
        }
        let caption = self
            .find_first(block, |d, n| d.tag_lower(n) == Some("figcaption"))
            .map_or_else(String::new, |n| self.text_content(n));
        // Its block says nothing but a caption, and nothing comes before it.
        let before = self.text_content(li);
        let own = self.text_content(block);
        own.trim() == caption.trim() && before.trim_start().starts_with(own.trim())
    }

    pub(crate) fn text_content(&self, id: usize) -> String {
        let mut out = String::new();
        self.collect_text(id, &mut out);
        out
    }

    fn collect_text(&self, id: usize, out: &mut String) {
        match &self.nodes[id].kind {
            NodeKind::Text(t) => out.push_str(t),
            NodeKind::Document | NodeKind::Element { .. } => {
                for &c in &self.nodes[id].children {
                    self.collect_text(c, out);
                }
            }
            NodeKind::Comment => {}
        }
    }

    pub(crate) fn parse(html: &str) -> Self {
        let mut doc = Doc::new();
        let mut stack: Vec<usize> = vec![0];
        let bytes = html.as_bytes();
        let n = bytes.len();
        let mut i = 0;

        while i < n {
            let parent = *stack.last().unwrap_or(&0);
            if let Some(raw_tag) = doc
                .tag_lower(parent)
                .filter(|t| is_raw_text(t))
                .map(str::to_owned)
            {
                let needle = format!("</{raw_tag}");
                let mut end = n;
                let mut pos = i;
                while let Some(rel) = memchr::memchr(b'<', &bytes[pos..]) {
                    pos += rel;
                    if pos + needle.len() <= n
                        && bytes[pos..pos + needle.len()].eq_ignore_ascii_case(needle.as_bytes())
                    {
                        let after = bytes.get(pos + needle.len()).copied();
                        if matches!(
                            after,
                            Some(b'>' | b' ' | b'\t' | b'\n' | b'\r' | b'/') | None
                        ) {
                            end = pos;
                            break;
                        }
                    }
                    pos += 1;
                }
                if end > i {
                    let text = &html[i..end];
                    let content = if raw_tag == "title" || raw_tag == "textarea" {
                        decode_entities(text).into_owned()
                    } else {
                        text.to_owned()
                    };
                    let tid = doc.alloc(NodeKind::Text(content));
                    doc.append_child(parent, tid);
                }
                if end < n {
                    i = html[end..].find('>').map_or(n, |rel| end + rel + 1);
                    if stack.len() > 1 {
                        stack.pop();
                    }
                } else {
                    i = n;
                }
                continue;
            }

            if bytes[i] == b'<' {
                if html[i..].starts_with("<!--") {
                    if let Some(rel) = html[i + 4..].find("-->") {
                        let c = doc.alloc(NodeKind::Comment);
                        doc.append_child(parent, c);
                        i = i + 4 + rel + 3;
                    } else {
                        i = n;
                    }
                    continue;
                }
                if matches!(bytes.get(i + 1), Some(b'!' | b'?')) {
                    i = html[i + 2..].find('>').map_or(n, |rel| i + 2 + rel + 1);
                    continue;
                }
                if bytes.get(i + 1) == Some(&b'/') {
                    let mut j = i + 2;
                    while j < n && !matches!(bytes[j], b'>' | b' ' | b'\t' | b'\n' | b'\r') {
                        j += 1;
                    }
                    let close_lower = html[i + 2..j].to_ascii_lowercase();
                    i = html[j..].find('>').map_or(n, |rel| j + rel + 1);
                    if let Some(pos) = stack
                        .iter()
                        .rposition(|&id| doc.tag_lower(id) == Some(close_lower.as_str()))
                        && pos > 0
                    {
                        stack.truncate(pos);
                    }
                    continue;
                }
                if bytes.get(i + 1).is_some_and(u8::is_ascii_alphabetic) {
                    let mut j = i + 1;
                    while j < n
                        && (bytes[j].is_ascii_alphanumeric()
                            || matches!(bytes[j], b'-' | b':' | b'_'))
                    {
                        j += 1;
                    }
                    let tag_lower = html[i + 1..j].to_ascii_lowercase();
                    let mut attrs = Vec::new();
                    let mut self_closing = false;

                    while j < n {
                        while j < n && bytes[j].is_ascii_whitespace() {
                            j += 1;
                        }
                        if j >= n {
                            break;
                        }
                        if bytes[j] == b'>' {
                            j += 1;
                            break;
                        }
                        if bytes[j] == b'/' && bytes.get(j + 1) == Some(&b'>') {
                            self_closing = true;
                            j += 2;
                            break;
                        }
                        let name_start = j;
                        while j < n
                            && !bytes[j].is_ascii_whitespace()
                            && !matches!(bytes[j], b'=' | b'>' | b'/')
                        {
                            j += 1;
                        }
                        if j == name_start {
                            j += 1;
                            continue;
                        }
                        let attr_name = html[name_start..j].to_owned();
                        while j < n && bytes[j].is_ascii_whitespace() {
                            j += 1;
                        }
                        let attr_val = if j < n && bytes[j] == b'=' {
                            j += 1;
                            while j < n && bytes[j].is_ascii_whitespace() {
                                j += 1;
                            }
                            if j < n && matches!(bytes[j], b'"' | b'\'') {
                                let q = bytes[j];
                                j += 1;
                                let val_start = j;
                                while j < n && bytes[j] != q {
                                    j += 1;
                                }
                                let val = decode_entities(&html[val_start..j]).into_owned();
                                if j < n {
                                    j += 1;
                                }
                                val
                            } else {
                                let val_start = j;
                                while j < n
                                    && !bytes[j].is_ascii_whitespace()
                                    && !matches!(bytes[j], b'>')
                                {
                                    j += 1;
                                }
                                decode_entities(&html[val_start..j]).into_owned()
                            }
                        } else {
                            String::new()
                        };
                        attrs.push((attr_name, attr_val));
                    }

                    // Implicitly close `<p>` before block elements, `<li>` before `<li>`, etc.
                    if let Some(&top) = stack.last()
                        && let Some(top_tag) = doc.tag_lower(top)
                        && ((top_tag == "p" && AUTO_CLOSE_P_BY.contains(&tag_lower.as_str()))
                            || (top_tag == "li" && tag_lower == "li")
                            || ((top_tag == "dt" || top_tag == "dd")
                                && (tag_lower == "dt" || tag_lower == "dd"))
                            || ((top_tag == "td" || top_tag == "th")
                                && (tag_lower == "td" || tag_lower == "th" || tag_lower == "tr"))
                            || (top_tag == "tr" && tag_lower == "tr"))
                        && stack.len() > 1
                    {
                        stack.pop();
                    }

                    let actual_parent = *stack.last().unwrap_or(&0);
                    let void = is_void(&tag_lower);
                    let eid = doc.alloc(NodeKind::Element { tag_lower, attrs });
                    doc.append_child(actual_parent, eid);
                    if !self_closing && !void {
                        stack.push(eid);
                    }
                    i = j;
                    continue;
                }
            }

            let start = i;
            i += 1;
            if i < n {
                i += memchr::memchr(b'<', &bytes[i..]).unwrap_or(n - i);
            }
            let text = decode_entities(&html[start..i]).into_owned();
            if !text.is_empty() {
                let tid = doc.alloc(NodeKind::Text(text));
                doc.append_child(parent, tid);
            }
        }
        doc
    }
}

fn entity(name: &str, nbsp: char) -> Option<char> {
    Some(match name {
        "amp" => '&',
        "lt" => '<',
        "gt" => '>',
        "quot" => '"',
        "apos" | "#39" | "#x27" => '\'',
        "nbsp" => nbsp,
        "ndash" => '–',
        "mdash" => '—',
        "hellip" => '…',
        "lsquo" => '‘',
        "rsquo" => '’',
        "ldquo" => '“',
        "rdquo" => '”',
        "copy" => '©',
        "times" => '×',
        "minus" => '−',
        _ => {
            let num = name.strip_prefix('#')?;
            let cp = match num.strip_prefix(['x', 'X']) {
                Some(hex) => u32::from_str_radix(hex, 16).ok()?,
                None => num.parse().ok()?,
            };
            char::from_u32(cp)?
        }
    })
}

pub(crate) fn decode_entities(s: &str) -> Cow<'_, str> {
    decode_entities_with(s, '\u{00a0}')
}

pub(crate) fn decode_entities_with(s: &str, nbsp: char) -> Cow<'_, str> {
    let Some(first) = memchr::memchr(b'&', s.as_bytes()) else {
        return Cow::Borrowed(s);
    };
    let mut out = String::with_capacity(s.len());
    out.push_str(&s[..first]);
    let mut rest = &s[first..];
    while let Some(at) = memchr::memchr(b'&', rest.as_bytes()) {
        out.push_str(&rest[..at]);
        let after = &rest[at + 1..];
        let end = after.find(';').filter(|&e| e > 0 && e <= 12);
        match end.and_then(|e| entity(&after[..e], nbsp).map(|c| (e, c))) {
            Some((e, c)) => {
                out.push(c);
                rest = &after[e + 1..];
            }
            None => {
                out.push('&');
                rest = after;
            }
        }
    }
    out.push_str(rest);
    Cow::Owned(out)
}

pub(crate) fn is_hidden_element(doc: &Doc, id: usize) -> bool {
    if doc.has_attr(id, "hidden") || doc.attr(id, "aria-hidden") == Some("true") {
        return true;
    }
    if let Some(css) = doc.attr(id, "style") {
        for decl in css.split(';') {
            if let Some((prop, val)) = decl.split_once(':') {
                let p = prop.trim();
                let v = val.trim();
                if (p.eq_ignore_ascii_case("display") && v.eq_ignore_ascii_case("none"))
                    || (p.eq_ignore_ascii_case("visibility") && v.eq_ignore_ascii_case("hidden"))
                {
                    return true;
                }
            }
        }
    }
    false
}
