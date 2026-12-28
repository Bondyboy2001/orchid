#[allow(dead_code)]
#[path = "../../orchid-api/src/sort.rs"]
mod sort;

// Each record starts with the original file index, which breaks ties in either direction.
pub fn order(input: &[u8], out: &mut Vec<u32>, descending: bool, numeric: bool) {
    let mut rows = Vec::new();
    let mut rest = input;
    while rest.len() >= 8 {
        let index = u32::from_le_bytes(rest[..4].try_into().unwrap());
        let len = u32::from_le_bytes(rest[4..8].try_into().unwrap()) as usize;
        rest = &rest[8..];
        let Some((key, tail)) = rest.split_at_checked(len) else {
            return;
        };
        if numeric && !key.is_empty() && key.len() != 8 {
            return;
        }
        rows.push((index, key));
        rest = tail;
    }
    out.extend(0..rows.len() as u32);
    out.sort_unstable_by(|&i, &j| {
        let (a, x) = rows[i as usize];
        let (b, y) = rows[j as usize];
        if x.is_empty() || y.is_empty() {
            return x.is_empty().cmp(&y.is_empty()).then(a.cmp(&b));
        }
        let cmp = if numeric {
            let value = |s: &[u8]| f64::from_le_bytes(s.try_into().unwrap());
            let (u, v) = (value(x), value(y));
            u.partial_cmp(&v)
                .unwrap_or_else(|| u.is_nan().cmp(&v.is_nan()))
        } else {
            sort::natural_cmp_bytes(x, y)
        };
        let cmp = if descending { cmp.reverse() } else { cmp };
        cmp.then(a.cmp(&b))
    })
}

pub fn matches(input: &[u8], out: &mut Vec<u32>) {
    let mut parts = input.split(|&c| c == 0);
    let query = parts.next().unwrap_or_default();
    if query.is_empty() {
        return;
    }
    let mut folded = Vec::new();
    let mut within = Vec::new();
    for (index, name) in parts.enumerate() {
        if name.starts_with(query) {
            out.push(index as u32)
        } else if name
            .get(..query.len())
            .is_some_and(|s| s.eq_ignore_ascii_case(query))
        {
            folded.push(index as u32)
        } else if name
            .windows(query.len())
            .skip(1)
            .any(|s| s.eq_ignore_ascii_case(query))
        {
            within.push(index as u32)
        }
    }
    out.extend(folded);
    out.extend(within);
}
