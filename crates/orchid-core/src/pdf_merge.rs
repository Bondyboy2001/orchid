//! Two copies of a PDF, highlighted on two machines, made one again.
//!
//! Orchid saves highlights by adding to the end of the file (an incremental
//! update), so the copies start with the same bytes: the PDF both machines
//! had. What the other copy added after them is added again after this one's,
//! under object numbers of its own. The result starts with this copy's bytes,
//! whole, and is the same on whichever machine merges them. Anything that
//! isn't such a pair (written anew by another program, locked, changed in a
//! way that isn't highlights) isn't merged.

use std::collections::{BTreeMap, BTreeSet, HashMap};

type Num = u32;

/// `ours` with what `theirs` added since the PDF both started from; `None` if
/// they can't be merged. A highlight one of them deleted is gone, and one
/// changed in both stays as in `ours`.
pub fn merge_pdfs(ours: &[u8], theirs: &[u8]) -> Option<Vec<u8>> {
    merge_since(ours, theirs, None)
}

/// What a view last wrote of a PDF: `added`, after the first `kept` bytes.
#[derive(Clone, Debug)]
pub(crate) struct LastWrite {
    pub kept: usize,
    pub added: Vec<u8>,
}

/// What `last` had and `ours`, a later save of the same view, hasn't: undone
/// or erased since, so `theirs` having it doesn't bring it back.
#[derive(Default)]
struct Undone {
    keys: BTreeSet<Vec<u8>>,
    objects: BTreeMap<Num, Vec<u8>>,
}

impl Undone {
    fn since(last: &LastWrite, ours: &[u8]) -> Option<Undone> {
        let was = update(&last.added, 0)?;
        let rest = ours.get(last.kept..)?;
        let now = if rest.iter().all(u8::is_ascii_whitespace) {
            BTreeMap::new()
        } else {
            update(rest, 0)?
        };
        let keys: BTreeSet<_> = now.values().filter_map(annotation_key).collect();
        Some(Undone {
            keys: was
                .values()
                .filter_map(annotation_key)
                .filter(|k| !keys.contains(k))
                .collect(),
            objects: was
                .into_iter()
                .filter(|(num, _)| !now.contains_key(num))
                .map(|(num, body)| (num, body.source))
                .collect(),
        })
    }
}

/// `merge_pdfs`, given what the view that saves `ours` had written before.
pub(crate) fn merge_since(ours: &[u8], theirs: &[u8], last: Option<&LastWrite>) -> Option<Vec<u8>> {
    let same = ours.iter().zip(theirs).take_while(|(a, b)| a == b).count();
    let base = rfind(&ours[..same], b"%%EOF")? + b"%%EOF".len();
    let empty = |pdf: &[u8]| pdf[base..].iter().all(u8::is_ascii_whitespace);
    if empty(theirs) {
        return Some(ours.to_vec());
    }
    let undone = last
        .and_then(|last| Undone::since(last, ours))
        .unwrap_or_default();
    if empty(ours) && undone.keys.is_empty() && undone.objects.is_empty() {
        return Some(theirs.to_vec());
    }
    if !ours.starts_with(b"%PDF-") {
        return None;
    }
    let base_size = trailer_at(ours, base)?.size;
    let end = trailer_at(ours, ours.len())?;
    if end.dict.get(b"Encrypt").is_some() || !end.dict.get(b"Root")?.is_ref() {
        return None;
    }
    let mine = if empty(ours) {
        BTreeMap::new()
    } else {
        update(ours, base)?
    };
    let added = update(theirs, base)?;

    // What goes in, by its number in `theirs`.
    let mut take: BTreeMap<Num, Body> = BTreeMap::new();
    let mut have: Vec<Vec<u8>> = mine.values().filter_map(annotation_key).collect();
    let mut twins: BTreeSet<Num> = BTreeSet::new();
    for (&num, body) in &added {
        if num >= base_size {
            // The same highlight already in `ours` isn't added twice.
            if let Some(key) = annotation_key(body) {
                if have.contains(&key) || undone.keys.contains(&key) {
                    twins.insert(num);
                    continue;
                }
                have.push(key);
            }
            take.insert(num, body.clone());
            continue;
        }
        let Some(own) = mine.get(&num) else {
            if undone.objects.get(&num) == Some(&body.source) {
                continue;
            }
            take.insert(num, body.clone());
            continue;
        };
        if annotation_key(own).is_some() {
            continue;
        }
        if !own.is_page() || !body.is_page() {
            if own.source == body.source {
                continue;
            }
            return None;
        }
        // The page's list: a highlight of the shared PDF stays while both
        // still list it, and new ones are in from either.
        let (kept, theirs) = (own.annotations()?, body.annotations()?);
        let mut list: Vec<(Num, bool)> = Vec::new();
        for &n in &kept {
            if n >= base_size || theirs.contains(&n) {
                list.push((n, false));
            }
        }
        list.extend(
            theirs
                .iter()
                .filter(|&&n| n >= base_size)
                .map(|&n| (n, true)),
        );
        take.insert(num, own.with_annotations(&list)?);
    }
    // Pages list no highlight that was left out as a twin; one whose list
    // then says nothing new stays as it is.
    for body in take.values_mut() {
        body.drop_refs(&twins);
    }
    take.retain(|num, body| match (&body.merged, mine.get(num)) {
        (Some(list), Some(own)) => {
            let own = own.annotations().unwrap_or_default();
            !list.iter().copied().eq(own.into_iter().map(|n| (n, false)))
        }
        _ => true,
    });
    // And of the new objects, only those something still names.
    let mut named: BTreeSet<Num> = BTreeSet::new();
    let mut look: Vec<Num> = take.keys().copied().filter(|&n| n < base_size).collect();
    while let Some(num) = look.pop() {
        for n in take.get(&num).map(Body::names).unwrap_or_default() {
            if n >= base_size && named.insert(n) {
                look.push(n);
            }
        }
    }
    take.retain(|num, _| *num < base_size || named.contains(num));
    if take.is_empty() {
        return Some(ours.to_vec());
    }

    // Numbers past every one used in `ours`.
    let mut next = end
        .size
        .max(mine.keys().max().map_or(0, |n| n + 1))
        .max(base_size);
    let mut renumbered: HashMap<Num, Num> = HashMap::new();
    for &num in take.keys().filter(|&&n| n >= base_size) {
        renumbered.insert(num, next);
        next = next.checked_add(1)?;
    }
    let mut out = ours.to_vec();
    out.push(b'\n');
    let mut offsets: BTreeMap<Num, usize> = BTreeMap::new();
    for (num, body) in &take {
        let num = *renumbered.get(num).unwrap_or(num);
        offsets.insert(num, out.len());
        out.extend_from_slice(format!("{num} 0 obj\n").as_bytes());
        body.write(&mut out, |n, foreign| {
            if !foreign || n < base_size {
                Some(n)
            } else {
                renumbered.get(&n).copied()
            }
        })?;
        out.extend_from_slice(b"\nendobj\n");
    }
    end.write(&mut out, offsets, next)?;
    // Read back as any reader would, before it takes a file's place.
    let read = update(&out, ours.len())?;
    (read.len() == take.len()).then_some(out)
}

fn rfind(bytes: &[u8], what: &[u8]) -> Option<usize> {
    bytes.windows(what.len()).rposition(|w| w == what)
}

/// A value in a PDF, as much of it as merging needs.
#[derive(Clone, Debug, PartialEq)]
enum Value {
    Dict(Vec<(Vec<u8>, Value)>),
    Array(Vec<Value>),
    Ref(Num, u32),
    Integer(i64),
    /// A name, string, real number or keyword, as written.
    Other(Vec<u8>),
}

impl Value {
    fn get(&self, key: &[u8]) -> Option<&Value> {
        match self {
            Value::Dict(entries) => entries.iter().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }
    fn is_ref(&self) -> bool {
        matches!(self, Value::Ref(..))
    }
    fn number(&self) -> Option<Num> {
        match self {
            Value::Integer(n) => Num::try_from(*n).ok(),
            _ => None,
        }
    }
    fn is_name(&self, name: &[u8]) -> bool {
        matches!(self, Value::Other(raw) if raw.strip_prefix(b"/") == Some(name))
    }
    fn write(&self, out: &mut Vec<u8>, number: &impl Fn(Num) -> Option<Num>) -> Option<()> {
        match self {
            Value::Dict(entries) => {
                out.extend_from_slice(b"<<");
                for (key, value) in entries {
                    out.extend_from_slice(b" /");
                    out.extend_from_slice(key);
                    out.push(b' ');
                    value.write(out, number)?;
                }
                out.extend_from_slice(b" >>");
            }
            Value::Array(items) => {
                out.push(b'[');
                for (i, item) in items.iter().enumerate() {
                    if i > 0 {
                        out.push(b' ');
                    }
                    item.write(out, number)?;
                }
                out.push(b']');
            }
            Value::Ref(num, generation) => {
                out.extend_from_slice(format!("{} {generation} R", number(*num)?).as_bytes());
            }
            Value::Integer(n) => out.extend_from_slice(n.to_string().as_bytes()),
            Value::Other(raw) => out.extend_from_slice(raw),
        }
        Some(())
    }
}

/// An object, with its stream's bytes.
#[derive(Clone)]
struct Body {
    value: Value,
    stream: Option<Vec<u8>>,
    /// As written, to tell whether both copies hold the same.
    source: Vec<u8>,
    /// A merged page: which of its highlights are numbered as in `theirs`.
    merged: Option<Vec<(Num, bool)>>,
}

impl Body {
    fn is_page(&self) -> bool {
        self.value.get(b"Type").is_some_and(|t| t.is_name(b"Page"))
    }

    /// The numbers in a page's `/Annots`; `None` if it isn't a plain list.
    fn annotations(&self) -> Option<Vec<Num>> {
        match self.value.get(b"Annots") {
            None => Some(Vec::new()),
            Some(Value::Array(items)) => items
                .iter()
                .map(|i| match i {
                    Value::Ref(n, 0) => Some(*n),
                    _ => None,
                })
                .collect(),
            _ => None,
        }
    }

    fn with_annotations(&self, list: &[(Num, bool)]) -> Option<Body> {
        let Value::Dict(entries) = &self.value else {
            return None;
        };
        let mut entries = entries.clone();
        entries.retain(|(k, _)| k != b"Annots");
        Some(Body {
            value: Value::Dict(entries),
            stream: None,
            source: Vec::new(),
            merged: Some(list.to_vec()),
        })
    }

    /// The objects it names in `theirs`.
    fn names(&self) -> Vec<Num> {
        if let Some(list) = &self.merged {
            return list.iter().filter(|(_, f)| *f).map(|(n, _)| *n).collect();
        }
        let (mut found, mut look) = (Vec::new(), vec![&self.value]);
        while let Some(value) = look.pop() {
            match value {
                Value::Ref(n, _) => found.push(*n),
                Value::Array(items) => look.extend(items),
                Value::Dict(entries) => look.extend(entries.iter().map(|(_, v)| v)),
                _ => {}
            }
        }
        found
    }

    fn drop_refs(&mut self, gone: &BTreeSet<Num>) {
        if gone.is_empty() {
            return;
        }
        if let Some(list) = &mut self.merged {
            list.retain(|(n, foreign)| !foreign || !gone.contains(n));
        }
        if self.is_page()
            && let Value::Dict(entries) = &mut self.value
        {
            for (key, value) in entries {
                if key == b"Annots"
                    && let Value::Array(items) = value
                {
                    items.retain(|i| !matches!(i, Value::Ref(n, _) if gone.contains(n)));
                }
            }
        }
    }

    /// `number` gives an object's number in the merged file, from its own and
    /// whether that is `theirs`; a merged page is `ours` but for its list.
    fn write(&self, out: &mut Vec<u8>, number: impl Fn(Num, bool) -> Option<Num>) -> Option<()> {
        let from_theirs = self.merged.is_none();
        self.value.write(out, &|n| number(n, from_theirs))?;
        if let Some(list) = &self.merged {
            out.truncate(out.len() - b" >>".len());
            out.extend_from_slice(b" /Annots [");
            for (i, (n, foreign)) in list.iter().enumerate() {
                let space = if i > 0 { " " } else { "" };
                let n = number(*n, *foreign)?;
                out.extend_from_slice(format!("{space}{n} 0 R").as_bytes());
            }
            out.extend_from_slice(b"] >>");
        }
        if let Some(stream) = &self.stream {
            out.extend_from_slice(b"\nstream\n");
            out.extend_from_slice(stream);
            out.extend_from_slice(b"\nendstream");
        }
        Some(())
    }
}

/// What an annotation is, less when it was made and the objects it names;
/// `None` for any other object.
fn annotation_key(body: &Body) -> Option<Vec<u8>> {
    let Value::Dict(entries) = &body.value else {
        return None;
    };
    body.value.get(b"Rect")?;
    let subtype = body.value.get(b"Subtype")?;
    if body.stream.is_some() || subtype.is_name(b"Popup") {
        return None;
    }
    let mut plain: Vec<_> = entries
        .iter()
        .filter(|(k, _)| {
            !matches!(
                k.as_slice(),
                b"CreationDate" | b"M" | b"AP" | b"P" | b"Popup"
            )
        })
        .cloned()
        .collect();
    plain.sort_by(|a, b| a.0.cmp(&b.0));
    let mut key = Vec::new();
    Value::Dict(plain).write(&mut key, &Some)?;
    Some(key)
}

/// The objects a PDF's updates after `from` hold, the last of each number,
/// without their cross-reference streams; `None` if it stops short.
fn update(pdf: &[u8], from: usize) -> Option<BTreeMap<Num, Body>> {
    let mut at = Reader { pdf, at: from };
    let mut objects = BTreeMap::new();
    let mut ended = false;
    loop {
        at.space();
        if at.at >= pdf.len() {
            return ended.then_some(objects);
        }
        ended = false;
        if at.word(b"startxref") {
            at.integer()?;
            at.space_only();
            if !pdf[at.at..].starts_with(b"%%EOF") {
                return None;
            }
            at.at += b"%%EOF".len();
            ended = true;
        } else if at.word(b"xref") {
            loop {
                at.space();
                if at.word(b"trailer") {
                    break;
                }
                let first = at.integer()?;
                let count = at.integer()?;
                for i in 0..count {
                    at.integer()?;
                    at.integer()?;
                    at.space();
                    // A freed object: a highlight that was deleted. Its
                    // page no longer lists it either.
                    if at.word(b"f") {
                        objects.remove(&Num::try_from(first.checked_add(i)?).ok()?);
                    } else if !at.word(b"n") {
                        return None;
                    }
                }
            }
            at.value(0)?;
        } else {
            let (num, body) = at.object()?;
            if body.value.get(b"Type").is_some_and(|t| t.is_name(b"XRef")) {
                continue;
            }
            // Objects packed in a stream aren't written by Orchid.
            if body
                .value
                .get(b"Type")
                .is_some_and(|t| t.is_name(b"ObjStm"))
            {
                return None;
            }
            objects.insert(num, body);
        }
    }
}

/// The end of a PDF: where its cross-references are, and what they say of it.
struct Trailer {
    dict: Value,
    size: Num,
    start: usize,
    is_stream: bool,
}

/// The trailer in force at `end`, just after an `%%EOF`.
fn trailer_at(pdf: &[u8], end: usize) -> Option<Trailer> {
    let tail = end.saturating_sub(1024);
    let at = tail + rfind(&pdf[tail..end], b"startxref")? + b"startxref".len();
    let start = usize::try_from(Reader { pdf, at }.integer()?).ok()?;
    let mut at = Reader { pdf, at: start };
    at.space();
    let is_stream = !at.word(b"xref");
    let dict = if is_stream {
        at.object()?.1.value
    } else {
        let next = pdf
            .get(start..end)?
            .windows(7)
            .position(|w| w == b"trailer")?;
        at.at = start + next + 7;
        at.value(0)?
    };
    let size = dict.get(b"Size")?.number()?;
    Some(Trailer {
        dict,
        size,
        start,
        is_stream,
    })
}

impl Trailer {
    /// Write the cross-references of the objects at `offsets`, the PDF's next
    /// update after this one, in the same form as this.
    fn write(&self, out: &mut Vec<u8>, mut offsets: BTreeMap<Num, usize>, next: Num) -> Option<()> {
        let start = out.len();
        let size = if self.is_stream {
            offsets.insert(next, start);
            next + 1
        } else {
            next
        };
        let mut dict = Vec::new();
        for key in [b"Root".as_slice(), b"Info", b"ID"] {
            if let Some(value) = self.dict.get(key) {
                dict.push((key.to_vec(), value.clone()));
            }
        }
        let integer = |n: usize| i64::try_from(n).ok().map(Value::Integer);
        dict.push((b"Size".to_vec(), Value::Integer(size.into())));
        dict.push((b"Prev".to_vec(), integer(self.start)?));
        let mut runs: Vec<(Num, Num)> = Vec::new();
        for &num in offsets.keys() {
            match runs.last_mut() {
                Some((first, count)) if *first + *count == num => *count += 1,
                _ => runs.push((num, 1)),
            }
        }
        if self.is_stream {
            let mut rows = Vec::new();
            for &offset in offsets.values() {
                rows.push(1);
                rows.extend_from_slice(&u64::try_from(offset).ok()?.to_be_bytes());
                rows.push(0);
            }
            let index = runs
                .iter()
                .flat_map(|&(a, n)| [Value::Integer(a.into()), Value::Integer(n.into())]);
            let widths = [1, 8, 1].map(Value::Integer).to_vec();
            dict.push((b"Type".to_vec(), Value::Other(b"/XRef".to_vec())));
            dict.push((b"Index".to_vec(), Value::Array(index.collect())));
            dict.push((b"W".to_vec(), Value::Array(widths)));
            dict.push((b"Length".to_vec(), integer(rows.len())?));
            out.extend_from_slice(format!("{next} 0 obj\n").as_bytes());
            Value::Dict(dict).write(out, &Some)?;
            out.extend_from_slice(b"\nstream\n");
            out.extend_from_slice(&rows);
            out.extend_from_slice(b"\nendstream\nendobj\n");
        } else {
            out.extend_from_slice(b"xref\n");
            let mut rows = offsets.values();
            for (first, count) in runs {
                out.extend_from_slice(format!("{first} {count}\n").as_bytes());
                for offset in rows.by_ref().take(count as usize) {
                    out.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
                }
            }
            out.extend_from_slice(b"trailer\n");
            Value::Dict(dict).write(out, &Some)?;
            out.push(b'\n');
        }
        out.extend_from_slice(format!("startxref\n{start}\n%%EOF\n").as_bytes());
        Some(())
    }
}

struct Reader<'a> {
    pdf: &'a [u8],
    at: usize,
}

/// Deeper than this, a value isn't one Orchid wrote.
const DEEPEST: usize = 64;

impl<'a> Reader<'a> {
    fn peek(&self) -> Option<u8> {
        self.pdf.get(self.at).copied()
    }

    fn space_only(&mut self) {
        while self
            .peek()
            .is_some_and(|b| b.is_ascii_whitespace() || b == 0)
        {
            self.at += 1;
        }
    }

    /// Past white space and comments.
    fn space(&mut self) {
        loop {
            self.space_only();
            if self.peek() != Some(b'%') {
                return;
            }
            while self.peek().is_some_and(|b| b != b'\n' && b != b'\r') {
                self.at += 1;
            }
        }
    }

    fn word(&mut self, word: &[u8]) -> bool {
        let here = self
            .pdf
            .get(self.at..)
            .is_some_and(|rest| rest.starts_with(word));
        let ends = self
            .pdf
            .get(self.at + word.len())
            .is_none_or(|b| !regular(*b));
        if here && ends {
            self.at += word.len();
        }
        here && ends
    }

    /// A run of ordinary characters (a number, a keyword).
    fn token(&mut self) -> &'a [u8] {
        let from = self.at;
        while self.peek().is_some_and(regular) {
            self.at += 1;
        }
        &self.pdf[from..self.at]
    }

    fn integer(&mut self) -> Option<u64> {
        self.space();
        std::str::from_utf8(self.token()).ok()?.parse().ok()
    }

    /// `N 0 obj … endobj`.
    fn object(&mut self) -> Option<(Num, Body)> {
        let num = Num::try_from(self.integer()?).ok()?;
        if self.integer()? != 0 {
            return None;
        }
        self.space();
        if !self.word(b"obj") {
            return None;
        }
        let from = self.at;
        let value = self.value(0)?;
        self.space();
        let mut stream = None;
        if self.word(b"stream") {
            if self.peek() == Some(b'\r') {
                self.at += 1;
            }
            if self.peek() != Some(b'\n') {
                return None;
            }
            self.at += 1;
            let length = value.get(b"Length")?.number()? as usize;
            let end = self.at.checked_add(length)?;
            stream = Some(self.pdf.get(self.at..end)?.to_vec());
            self.at = end;
            self.space_only();
            if !self.word(b"endstream") {
                return None;
            }
            self.space();
        }
        let source = self.pdf[from..self.at].to_vec();
        if !self.word(b"endobj") {
            return None;
        }
        Some((
            num,
            Body {
                value,
                stream,
                source,
                merged: None,
            },
        ))
    }

    fn value(&mut self, depth: usize) -> Option<Value> {
        if depth > DEEPEST {
            return None;
        }
        self.space();
        let from = self.at;
        match self.peek()? {
            b'<' if self.pdf.get(self.at + 1) == Some(&b'<') => {
                self.at += 2;
                let mut entries = Vec::new();
                loop {
                    self.space();
                    if self.pdf.get(self.at..self.at + 2)? == b">>" {
                        self.at += 2;
                        return Some(Value::Dict(entries));
                    }
                    if self.peek()? != b'/' {
                        return None;
                    }
                    self.at += 1;
                    let key = self.token().to_vec();
                    entries.push((key, self.value(depth + 1)?));
                }
            }
            b'<' => {
                while self.peek()? != b'>' {
                    self.at += 1;
                }
                self.at += 1;
            }
            b'(' => {
                let mut open = 0;
                loop {
                    match self.peek()? {
                        b'\\' => self.at += 1,
                        b'(' => open += 1,
                        b')' => open -= 1,
                        _ => {}
                    }
                    self.at += 1;
                    if open == 0 {
                        break;
                    }
                }
            }
            b'[' => {
                self.at += 1;
                let mut items = Vec::new();
                loop {
                    self.space();
                    if self.peek()? == b']' {
                        self.at += 1;
                        return Some(Value::Array(items));
                    }
                    items.push(self.value(depth + 1)?);
                }
            }
            b'/' => {
                self.at += 1;
                self.token();
            }
            _ => {
                let token = self.token();
                if token.is_empty() {
                    return None;
                }
                if let Some(n) = std::str::from_utf8(token)
                    .ok()
                    .and_then(|t| t.parse::<i64>().ok())
                {
                    // `12 0 R`, or a number that something else follows.
                    let after = self.at;
                    if let (Ok(num), Some(generation)) = (Num::try_from(n), self.integer())
                        && let Ok(generation) = u32::try_from(generation)
                    {
                        self.space();
                        if self.word(b"R") {
                            return Some(Value::Ref(num, generation));
                        }
                    }
                    self.at = after;
                    return Some(Value::Integer(n));
                }
            }
        }
        Some(Value::Other(self.pdf[from..self.at].to_vec()))
    }
}

/// Neither white space nor one of the characters that end a token.
fn regular(b: u8) -> bool {
    !(b.is_ascii_whitespace() || b == 0 || b"()<>[]{}/%".contains(&b))
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// A one-page PDF, its page holding the highlights in `list`.
    pub(crate) fn base(stream: bool, list: &str) -> Vec<u8> {
        let mut pdf = b"%PDF-1.7\n".to_vec();
        let mut at = BTreeMap::new();
        for (num, body) in [
            (1, "<< /Type /Catalog /Pages 2 0 R >>".to_string()),
            (2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_string()),
            (
                3,
                format!("<< /Type /Page /Parent 2 0 R /Annots [{list}] >>"),
            ),
            (4, highlight(4, None)),
        ] {
            at.insert(num, pdf.len());
            pdf.extend_from_slice(format!("{num} 0 obj\n{body}\nendobj\n").as_bytes());
        }
        let dict = Value::Dict(vec![(b"Root".to_vec(), Value::Ref(1, 0))]);
        let end = Trailer {
            dict,
            size: 5,
            start: 0,
            is_stream: stream,
        };
        end.write(&mut pdf, at, 5).unwrap();
        pdf
    }

    pub(crate) fn highlight(x: u32, ap: Option<u32>) -> String {
        let ap = ap.map_or(String::new(), |n| format!(" /AP << /N {n} 0 R >>"));
        format!("<< /Type /Annot /Subtype /Highlight /Rect [{x} 0 9 9] /T (a \\) b){ap} >>")
    }

    /// `pdf` saved again with `objects`.
    pub(crate) fn save(pdf: &[u8], objects: &[(u32, String)]) -> Vec<u8> {
        let end = trailer_at(pdf, pdf.len()).unwrap();
        let (mut out, mut at) = (pdf.to_vec(), BTreeMap::new());
        out.push(b'\n');
        for (num, body) in objects {
            at.insert(*num, out.len());
            out.extend_from_slice(format!("{num} 0 obj\n{body}\nendobj\n").as_bytes());
        }
        let next = objects.iter().map(|o| o.0 + 1).max().unwrap().max(end.size);
        end.write(&mut out, at, next).unwrap();
        out
    }

    pub(crate) fn page(list: &str) -> (u32, String) {
        (
            3,
            format!("<< /Type /Page /Parent 2 0 R /Annots [{list}] >>"),
        )
    }

    fn drawn(text: &str) -> String {
        format!("<< /Length {} >>\nstream\n{text}\nendstream", text.len())
    }

    /// The left edges of the page's highlights.
    pub(crate) fn edges(pdf: &[u8]) -> Vec<i64> {
        let mut all = update(pdf, b"%PDF-1.7\n".len()).unwrap();
        let page = all.remove(&3).unwrap();
        let list = page.annotations().unwrap();
        let left = |n| match all[n].value.get(b"Rect") {
            Some(Value::Array(r)) => i64::from(r[0].number().unwrap()),
            _ => panic!("not a highlight"),
        };
        list.iter().map(left).collect()
    }

    #[test]
    fn both_copies_highlights_are_kept_under_numbers_of_their_own() {
        for stream in [false, true] {
            let start = base(stream, "4 0 R");
            let first = [
                page("4 0 R 6 0 R"),
                (6, highlight(6, Some(7))),
                (7, drawn("ours")),
            ];
            let ours = save(&start, &first);
            let other = [
                page("4 0 R 6 0 R"),
                (6, highlight(8, Some(7))),
                (7, drawn("theirs")),
            ];
            let theirs = save(&start, &other);
            let merged = merge_pdfs(&ours, &theirs).unwrap();
            assert!(merged.starts_with(&ours));
            assert_eq!(edges(&merged), [4, 6, 8]);
            // Theirs is still drawn by its own picture.
            let all = update(&merged, 9).unwrap();
            let pictures: Vec<_> = all
                .values()
                .filter_map(|b| match b.value.get(b"AP")?.get(b"N")? {
                    Value::Ref(n, _) => all[n].stream.clone(),
                    _ => None,
                })
                .collect();
            assert_eq!(pictures, [b"ours".to_vec(), b"theirs".to_vec()]);
            // Merged again, on the other machine or later, it stays as it is.
            assert_eq!(merge_pdfs(&merged, &theirs).unwrap(), merged);
        }
    }

    #[test]
    fn a_highlight_either_deleted_is_gone() {
        let start = base(true, "4 0 R");
        let deleted = save(&start, &[page("")]);
        let added = save(&start, &[page("4 0 R 6 0 R"), (6, highlight(6, None))]);
        assert_eq!(edges(&merge_pdfs(&deleted, &added).unwrap()), [6]);
        assert_eq!(edges(&merge_pdfs(&added, &deleted).unwrap()), [6]);
    }

    /// As pdf.js saves a deletion in a PDF with a cross-reference table.
    #[test]
    fn a_freed_highlight_is_gone_and_the_others_are_kept() {
        let start = base(false, "4 0 R");
        let saved = save(&start, &[page("")]);
        let update = std::str::from_utf8(&saved[start.len()..]).unwrap();
        let freed = "xref\n0 1\n0000000000 65535 f \n4 1\n0000000000 00001 f \n";
        let update = update.replacen("xref\n", freed, 1);
        let deleted = [&start[..], update.as_bytes()].concat();
        let added = save(&start, &[page("4 0 R 6 0 R"), (6, highlight(6, None))]);
        for (a, b) in [(&deleted, &added), (&added, &deleted)] {
            assert_eq!(edges(&merge_pdfs(a, b).unwrap()), [6]);
        }
    }

    /// What this view wrote and has erased since isn't new in the other copy.
    #[test]
    fn a_highlight_erased_since_the_last_save_stays_erased() {
        for stream in [false, true] {
            let start = base(stream, "4 0 R");
            let first = save(&start, &[page("4 0 R 6 0 R"), (6, highlight(6, None))]);
            let last = LastWrite {
                kept: start.len(),
                added: first[start.len()..].to_vec(),
            };
            let synced = save(
                &first,
                &[page("4 0 R 6 0 R 9 0 R"), (9, highlight(8, None))],
            );
            let merge = |ours: &[u8]| merge_since(ours, &synced, Some(&last)).unwrap();
            assert_eq!(edges(&merge_pdfs(&start, &synced).unwrap()), [4, 6, 8]);
            // Erased with nothing else made, and with another in its place.
            let merged = merge(&start);
            assert!(merged.starts_with(&start));
            assert_eq!(edges(&merged), [4, 8]);
            let other = save(&start, &[page("4 0 R 6 0 R"), (6, highlight(7, None))]);
            assert_eq!(edges(&merge(&other)), [4, 7, 8]);
            // Not erased: there once.
            assert_eq!(edges(&merge(&first)), [4, 6, 8]);
        }
    }

    #[test]
    fn a_copy_nothing_was_added_to_gives_the_other() {
        let start = base(true, "4 0 R");
        let ours = save(&start, &[page("")]);
        assert_eq!(merge_pdfs(&ours, &start).unwrap(), ours);
        assert_eq!(merge_pdfs(&start, &ours).unwrap(), ours);
    }

    #[test]
    fn the_same_highlight_in_both_is_there_once() {
        let start = base(true, "4 0 R");
        let ours = save(&start, &[page("4 0 R 6 0 R"), (6, highlight(6, None))]);
        let again = [
            page("4 0 R 6 0 R 8 0 R"),
            (6, highlight(7, None)),
            (8, highlight(6, None)),
        ];
        let merged = merge_pdfs(&ours, &save(&start, &again)).unwrap();
        assert_eq!(edges(&merged), [4, 6, 7]);
    }

    #[test]
    fn what_is_not_two_saves_of_one_pdf_is_left_alone() {
        let start = base(true, "4 0 R");
        let ours = save(&start, &[page("")]);
        assert_eq!(merge_pdfs(b"%PDF-1.7 one", b"%PDF-1.7 two"), None);
        // Written anew by another program.
        assert_eq!(merge_pdfs(&ours, &base(false, "")), None);
        // Cut short on the way.
        let whole = save(&start, &[page("4 0 R 6 0 R"), (6, highlight(6, None))]);
        for end in start.len() + 2..whole.len() - 7 {
            assert_eq!(merge_pdfs(&ours, &whole[..end]), None, "{end}");
        }
        // Changed in both, and not a page or a highlight.
        let catalog = |x: u32| (1, format!("<< /Type /Catalog /Pages 2 0 R /X {x} >>"));
        let (a, b) = (save(&start, &[catalog(1)]), save(&start, &[catalog(2)]));
        assert_eq!(merge_pdfs(&a, &b), None);
    }
}
