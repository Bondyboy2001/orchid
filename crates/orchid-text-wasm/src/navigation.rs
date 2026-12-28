use crate::{frontmatter, js_space::js_space as space, util::Fence};

// Low bit marks a standalone ID. Negative means no match.
pub fn block(text: &str, id: &str) -> i32 {
    let mut line = 0;
    let mut start = 0;
    for at in memchr::memchr_iter(b'^', text.as_bytes()) {
        let Some(rest) = text[at + 1..].strip_prefix(id) else {
            continue;
        };
        if at > 0 && !text[..at].ends_with(space) {
            continue;
        }
        let tail = rest.trim_start_matches(|c| c != '\n' && c != '\r' && space(c));
        if !tail.is_empty() && !tail.starts_with(['\n', '\r']) {
            continue;
        }
        for pos in memchr::memchr2_iter(b'\n', b'\r', &text.as_bytes()[..at]) {
            if text.as_bytes()[pos] != b'\n' || pos == 0 || text.as_bytes()[pos - 1] != b'\r' {
                line += 1
            }
            start = pos + 1;
        }
        let alone =
            !id.is_empty() && !id.contains('_') && text[start..at].trim_matches(space).is_empty();
        return line * 2 + i32::from(alone);
    }
    -1
}

// Emit eligible line ranges. A nonzero target checks just that line's
// context. On a miss, target zero selects all possible prose matches.
pub fn mentions(target: usize, s: &[u8], out: &mut Vec<u32>) {
    let Some(sep) = memchr::memchr(0, s) else {
        return;
    };
    let term = &s[..sep];
    let s = &s[sep + 1..];
    let body = std::str::from_utf8(s)
        .ok()
        .and_then(frontmatter::split)
        .map_or(0, |fm| fm.body_start);
    let mut fence = Fence::default();
    let mut start = 0;
    let Some(&first) = term.first() else { return };
    for (i, end) in memchr::memchr_iter(b'\n', s)
        .chain(std::iter::once(s.len()))
        .enumerate()
    {
        if target != 0 && i >= target {
            break;
        }
        let line = &s[start..end];
        let from = start;
        start = end + 1;
        if from < body {
            continue;
        }
        if fence.covers(line) {
            continue;
        }
        let wanted = if target != 0 {
            i + 1 == target
        } else {
            memchr::memchr2_iter(first.to_ascii_lowercase(), first.to_ascii_uppercase(), line).any(
                |pos| {
                    line.get(pos..pos + term.len())
                        .is_some_and(|w| w.eq_ignore_ascii_case(term))
                },
            )
        };
        if wanted {
            out.extend([from as u32, end as u32])
        }
    }
}
