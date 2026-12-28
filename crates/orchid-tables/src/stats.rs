//! Column alignment inference, width calculation, and natural/numeric sorting.

use crate::NUMERIC_SHARE;

/// A table's columns, as its header and first rows show them.
#[derive(Clone)]
pub(crate) struct TableShape {
    pub(crate) headers: Vec<String>,
    pub(crate) columns: usize,
    pub(crate) numeric: Vec<bool>,
    pub(crate) widths: Vec<u32>,
}

impl TableShape {
    /// `sample` rows may be longer or shorter than the header.
    pub(crate) fn of(headers: Vec<String>, sample: &[Vec<String>]) -> TableShape {
        let longest = sample.iter().map(Vec::len).max().unwrap_or(0);
        let columns = headers.len().max(longest).max(1);
        let (numeric, widths) = compute_column_stats(&headers, columns, sample);
        TableShape {
            headers,
            columns,
            numeric,
            widths,
        }
    }
}

fn compute_column_stats(
    headers: &[String],
    columns: usize,
    sample: &[Vec<String>],
) -> (Vec<bool>, Vec<u32>) {
    let mut numeric = Vec::with_capacity(columns);
    let mut widths = Vec::with_capacity(columns);

    for c in 0..columns {
        let mut filled = 0usize;
        let mut nums = 0usize;
        let head_len = headers.get(c).map(|h| h.chars().count()).unwrap_or(0) + 3;
        let mut longest = head_len;

        for row in sample {
            let val = row.get(c).map(String::as_str).unwrap_or("");
            let first_line = val.split('\n').next().unwrap_or("");
            longest = longest.max(first_line.chars().count());
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                filled += 1;
                if is_number_str(trimmed) {
                    nums += 1;
                }
            }
        }
        numeric.push(filled > 0 && (nums as f64) >= (filled as f64) * NUMERIC_SHARE);
        widths.push(longest.clamp(5, 36) as u32);
    }

    (numeric, widths)
}

/// Matches `NUMBER = /^[-+]?(?:\d[\d,_]*)?(?:\.\d+)?(?:e[-+]?\d+)?%?$/i` + `/\d/`.
pub(crate) fn is_number_str(s: &str) -> bool {
    let bytes = s.as_bytes();
    let mut i = 0;
    let len = bytes.len();
    if i < len && (bytes[i] == b'+' || bytes[i] == b'-') {
        i += 1;
    }
    let mut has_digit = false;
    if i < len && bytes[i].is_ascii_digit() {
        has_digit = true;
        i += 1;
        while i < len && (bytes[i].is_ascii_digit() || bytes[i] == b',' || bytes[i] == b'_') {
            i += 1;
        }
    }
    if i < len && bytes[i] == b'.' {
        i += 1;
        let start = i;
        while i < len && bytes[i].is_ascii_digit() {
            has_digit = true;
            i += 1;
        }
        if i == start {
            return false;
        }
    }
    if !has_digit {
        return false;
    }
    if i < len && (bytes[i] == b'e' || bytes[i] == b'E') {
        i += 1;
        if i < len && (bytes[i] == b'+' || bytes[i] == b'-') {
            i += 1;
        }
        let start = i;
        while i < len && bytes[i].is_ascii_digit() {
            i += 1;
        }
        if i == start {
            return false;
        }
    }
    if i < len && bytes[i] == b'%' {
        i += 1;
    }
    i == len
}

pub(crate) fn parse_numeric(s: &str) -> f64 {
    if !s.bytes().any(|b| matches!(b, b',' | b'_' | b'%')) {
        return s.parse::<f64>().unwrap_or(f64::NAN);
    }
    if s.len() <= 64 {
        let mut buf = [0u8; 64];
        let mut n = 0usize;
        for &b in s.as_bytes() {
            if !matches!(b, b',' | b'_' | b'%') {
                buf[n] = b;
                n += 1;
            }
        }
        return std::str::from_utf8(&buf[..n])
            .ok()
            .and_then(|clean| clean.parse::<f64>().ok())
            .unwrap_or(f64::NAN);
    }
    let cleaned: String = s
        .chars()
        .filter(|&c| c != ',' && c != '_' && c != '%')
        .collect();
    cleaned.parse::<f64>().unwrap_or(f64::NAN)
}

const PAR_SORT_THRESHOLD: usize = 16_384;

#[derive(Debug)]
pub(crate) struct ComputedSort {
    pub order: Vec<usize>,
    pub non_null: usize,
    /// Contiguous `[start, end)` ranges (`end - start > 1`) in `order[..non_null]`
    /// with equal sort keys, so flipping asc <-> desc preserves ascending row-index
    /// tie-breaking in O(N) without re-reading or re-sorting.
    pub tie_runs: Vec<(usize, usize)>,
}

impl ComputedSort {
    pub(crate) fn identity(len: usize) -> Self {
        Self {
            order: (0..len).collect(),
            non_null: len,
            tie_runs: if len > 1 { vec![(0, len)] } else { Vec::new() },
        }
    }

    pub(crate) fn reversed(&self) -> Self {
        let mut order = Vec::with_capacity(self.order.len());
        order.extend(self.order[..self.non_null].iter().rev().copied());
        let mut tie_runs = Vec::with_capacity(self.tie_runs.len());
        for &(s, e) in self.tie_runs.iter().rev() {
            let ns = self.non_null - e;
            let ne = self.non_null - s;
            order[ns..ne].reverse();
            tie_runs.push((ns, ne));
        }
        order.extend_from_slice(&self.order[self.non_null..]);
        Self {
            order,
            non_null: self.non_null,
            tie_runs,
        }
    }

    pub(crate) fn estimated_bytes(&self) -> usize {
        self.order.len() * std::mem::size_of::<usize>()
            + self.tie_runs.len() * std::mem::size_of::<(usize, usize)>()
    }
}

pub(crate) fn collect_tie_runs<F>(len: usize, mut same_key: F) -> Vec<(usize, usize)>
where
    F: FnMut(usize, usize) -> bool,
{
    let mut runs = Vec::new();
    let mut i = 0;
    while i < len {
        let mut j = i + 1;
        while j < len && same_key(i, j) {
            j += 1;
        }
        if j - i > 1 {
            runs.push((i, j));
        }
        i = j;
    }
    runs
}

pub(crate) fn sort_indices_full<S: AsRef<str>>(values: &[S], descending: bool) -> ComputedSort {
    use rayon::prelude::*;
    let trimmed: Vec<&str> = values.iter().map(|v| v.as_ref().trim()).collect();
    let mut non_empty = Vec::with_capacity(values.len());
    let mut empty = Vec::new();
    let mut nums = 0usize;
    for (i, &v) in trimmed.iter().enumerate() {
        if v.is_empty() {
            empty.push(i);
        } else {
            non_empty.push(i);
            if is_number_str(v) {
                nums += 1;
            }
        }
    }
    let filled = non_empty.len();
    let numeric = filled > 0 && (nums as f64) >= (filled as f64) * NUMERIC_SHARE;
    let tie_runs;

    if numeric {
        let mut packed: Vec<(f64, usize)> = non_empty
            .iter()
            .map(|&i| (parse_numeric(trimmed[i]), i))
            .collect();
        if packed.len() >= PAR_SORT_THRESHOLD {
            if descending {
                packed.par_sort_unstable_by(|a, b| b.0.total_cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
            } else {
                packed.par_sort_unstable_by(|a, b| a.0.total_cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
            }
        } else if descending {
            packed.sort_unstable_by(|a, b| b.0.total_cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
        } else {
            packed.sort_unstable_by(|a, b| a.0.total_cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
        }
        tie_runs = collect_tie_runs(packed.len(), |i, j| {
            packed[i].0.total_cmp(&packed[j].0).is_eq()
        });
        non_empty.clear();
        non_empty.extend(packed.into_iter().map(|(_, i)| i));
    } else {
        // Pre-fold every non-empty cell to lowercase once in O(N) into one flat
        // byte buffer so the O(N log N) comparator never decodes UTF-8 or runs
        // Unicode to_lowercase() per comparison.
        let total_bytes: usize = non_empty.iter().map(|&i| trimmed[i].len()).sum();
        let mut folded = Vec::with_capacity(total_bytes);
        let mut spans = vec![(0usize, 0usize); values.len()];
        let mut any_digits = false;
        let mut utf8_buf = [0u8; 4];

        for &i in &non_empty {
            let s = trimmed[i];
            let start = folded.len();
            if s.is_ascii() {
                for &b in s.as_bytes() {
                    if b.is_ascii_digit() {
                        any_digits = true;
                    }
                    folded.push(b.to_ascii_lowercase());
                }
            } else {
                for c in s.chars() {
                    if c.is_ascii() {
                        let b = c as u8;
                        if b.is_ascii_digit() {
                            any_digits = true;
                        }
                        folded.push(b.to_ascii_lowercase());
                    } else {
                        for lc in c.to_lowercase() {
                            folded.extend_from_slice(lc.encode_utf8(&mut utf8_buf).as_bytes());
                        }
                    }
                }
            }
            spans[i] = (start, folded.len());
        }

        if any_digits {
            let cmp_fn = |&a: &usize, &b: &usize| {
                let (sa, ea) = spans[a];
                let (sb, eb) = spans[b];
                let cmp = orchid_api::sort::natural_cmp_bytes(&folded[sa..ea], &folded[sb..eb]);
                let ordered = if descending { cmp.reverse() } else { cmp };
                ordered.then_with(|| a.cmp(&b))
            };
            if non_empty.len() >= PAR_SORT_THRESHOLD {
                non_empty.par_sort_unstable_by(cmp_fn);
            } else {
                non_empty.sort_unstable_by(cmp_fn);
            }
            tie_runs = collect_tie_runs(non_empty.len(), |i, j| {
                let (sa, ea) = spans[non_empty[i]];
                let (sb, eb) = spans[non_empty[j]];
                orchid_api::sort::natural_cmp_bytes(&folded[sa..ea], &folded[sb..eb]).is_eq()
            });
        } else {
            let cmp_fn = |&a: &usize, &b: &usize| {
                let (sa, ea) = spans[a];
                let (sb, eb) = spans[b];
                let cmp = folded[sa..ea].cmp(&folded[sb..eb]);
                let ordered = if descending { cmp.reverse() } else { cmp };
                ordered.then_with(|| a.cmp(&b))
            };
            if non_empty.len() >= PAR_SORT_THRESHOLD {
                non_empty.par_sort_unstable_by(cmp_fn);
            } else {
                non_empty.sort_unstable_by(cmp_fn);
            }
            tie_runs = collect_tie_runs(non_empty.len(), |i, j| {
                let (sa, ea) = spans[non_empty[i]];
                let (sb, eb) = spans[non_empty[j]];
                folded[sa..ea] == folded[sb..eb]
            });
        }
    }

    let non_null = non_empty.len();
    non_empty.extend(empty);
    ComputedSort {
        order: non_empty,
        non_null,
        tie_runs,
    }
}
