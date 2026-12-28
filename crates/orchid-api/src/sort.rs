//! Natural ordering comparison (digit runs compared numerically).

use std::cmp::Ordering;

/// Compare UTF-8 strings with ASCII digit runs ordered numerically (`"3.9" < "3.14"`).
pub fn natural_cmp(a: &str, b: &str) -> Ordering {
    natural_cmp_bytes(a.as_bytes(), b.as_bytes())
}

/// Compare UTF-8 byte slices with ASCII digit runs ordered numerically.
/// Leading zeros in a digit run do not affect value (`"07" == "7"`).
pub fn natural_cmp_bytes(a: &[u8], b: &[u8]) -> Ordering {
    let mut i = 0;
    let mut j = 0;
    while i < a.len() && j < b.len() {
        if a[i].is_ascii_digit() && b[j].is_ascii_digit() {
            let (na, next_i) = take_digits(a, i);
            let (nb, next_j) = take_digits(b, j);
            i = next_i;
            j = next_j;
            match na.len().cmp(&nb.len()).then_with(|| na.cmp(nb)) {
                Ordering::Equal => continue,
                ord => return ord,
            }
        }
        match a[i].cmp(&b[j]) {
            Ordering::Equal => {
                i += 1;
                j += 1;
            }
            ord => return ord,
        }
    }
    (i < a.len()).cmp(&(j < b.len()))
}

fn take_digits(bytes: &[u8], mut i: usize) -> (&[u8], usize) {
    let start = i;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    let mut trimmed = start;
    while trimmed < i && bytes[trimmed] == b'0' {
        trimmed += 1;
    }
    (&bytes[trimmed..i], i)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sorts_versions_and_numbers_naturally() {
        assert_eq!(natural_cmp("3.9", "3.14"), Ordering::Less);
        assert_eq!(natural_cmp("row2", "row10"), Ordering::Less);
        assert_eq!(natural_cmp("007", "7"), Ordering::Equal);
        assert_eq!(
            natural_cmp(
                "999999999999999999999999999999999999999",
                "1000000000000000000000000000000000000000"
            ),
            Ordering::Less
        );
    }
}
