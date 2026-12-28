//! Stable English natural ordering for the common ASCII subset of display
//! names. The caller uses Intl.Collator for other locales and characters.

const KEY: [u8; 128] = {
    let mut t = [0u8; 128];
    let mut i = 0;
    while i < 128 {
        t[i] = match i as u8 {
            b' ' => 1,
            b'_' => 2,
            b'-' => 3,
            b'.' => 4,
            b'A'..=b'Z' => (i as u8) + 32,
            c => c,
        };
        i += 1;
    }
    t
};

fn encode_key(name: &[u8], buf: &mut Vec<u8>) {
    let mut i = 0;
    while i < name.len() {
        let b = name[i];
        if b.is_ascii_digit() {
            let mut end = i + 1;
            while end < name.len() && name[end].is_ascii_digit() {
                end += 1;
            }
            let mut start = i;
            while start < end && name[start] == b'0' {
                start += 1;
            }
            let sig = &name[start..end];
            buf.push(b'0');
            buf.push(sig.len() as u8);
            buf.extend_from_slice(sig);
            i = end;
        } else {
            buf.push(if b < 128 { KEY[b as usize] } else { b });
            i += 1;
        }
    }
}

pub fn order(s: &[u8], out: &mut Vec<u32>) {
    let mut keys = Vec::with_capacity(s.len() + s.len() / 4);
    let mut items: Vec<(u32, u32, u32)> = Vec::new();
    for (idx, name) in s.split(|&c| c == 0).enumerate() {
        let start = keys.len() as u32;
        encode_key(name, &mut keys);
        let end = keys.len() as u32;
        items.push((start, end, idx as u32));
    }
    items.sort_unstable_by(|a, b| {
        keys[a.0 as usize..a.1 as usize]
            .cmp(&keys[b.0 as usize..b.1 as usize])
            .then_with(|| a.2.cmp(&b.2))
    });
    out.reserve(items.len());
    for (_, _, idx) in items {
        out.push(idx);
    }
}
