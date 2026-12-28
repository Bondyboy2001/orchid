//! Deterministic synthetic vault generator for tests and performance budgets.
//! Same `(notes, seed)` always produces byte-identical vaults.
//!
//! Body text draws from a 3,000-word vocabulary with a Zipf distribution, like
//! real prose: `word(0)` ("orchid") is in nearly every note, `word(2000)` in few.

use std::fs;
use std::io;
use std::path::Path;

const WORDS: &[&str] = &[
    "orchid", "garden", "river", "signal", "matrix", "forest", "lantern", "harbor", "copper",
    "meadow", "quartz", "falcon", "ember", "glacier", "summit", "velvet", "canyon", "prism",
    "willow", "atlas", "beacon", "cipher", "delta", "echo", "fable", "granite", "horizon",
    "island", "jasmine", "kernel", "lattice", "mosaic", "nebula", "oasis", "pixel", "quiver",
];

/// All two letters long, so every rank spells a different word.
const SYLLABLES: &[&str] = &[
    "ka", "lo", "mi", "re", "ta", "vo", "si", "du", "pe", "or", "ch", "da", "ve", "no", "tr", "ma",
];
const VOCAB: usize = 3000;

/// The word with frequency rank `rank` (0 = most common). Ranks below 36 are
/// real words; the rest are made-up but pronounceable and unique.
pub fn word(rank: usize) -> String {
    if rank < WORDS.len() {
        return WORDS[rank].to_string();
    }
    let mut n = rank;
    let mut w = String::new();
    loop {
        w.push_str(SYLLABLES[n % SYLLABLES.len()]);
        n /= SYLLABLES.len();
        if n == 0 {
            break;
        }
    }
    w.push('x'); // never collides with a real word
    w
}

struct Zipf {
    words: Vec<String>,
    cumulative: Vec<f64>,
}

impl Zipf {
    fn new() -> Zipf {
        let words = (0..VOCAB).map(word).collect();
        let mut total = 0.0;
        let cumulative = (0..VOCAB)
            .map(|r| {
                total += 1.0 / (r as f64 + 1.0);
                total
            })
            .collect();
        Zipf { words, cumulative }
    }

    fn sample(&self, rng: &mut Rng) -> &str {
        let total = *self.cumulative.last().unwrap();
        let u = (rng.next() >> 11) as f64 / (1u64 << 53) as f64 * total;
        let i = self.cumulative.partition_point(|&c| c < u).min(VOCAB - 1);
        &self.words[i]
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GenStats {
    pub notes: usize,
    pub folders: usize,
    pub links: usize,
    pub bytes: usize,
}

/// xorshift64* — tiny, deterministic, no dependencies.
struct Rng(u64);

impl Rng {
    fn new(seed: u64) -> Rng {
        Rng(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1)
    }
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }
    fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }
    fn word(&mut self) -> &'static str {
        WORDS[self.below(WORDS.len())]
    }
}

fn folder_path(i: usize) -> String {
    if i.is_multiple_of(3) {
        format!("Folder {i:03}")
    } else {
        format!("Folder {:03}/Sub {i:03}", i / 3 * 3)
    }
}

/// Name of note `i`. Every 100th note reuses the previous note's name (in a
/// different folder) so the vault contains ambiguous link targets.
fn note_name(i: usize) -> String {
    let base = if i % 100 == 99 { i - 1 } else { i };
    format!("Note {base:05} {}", WORDS[base % WORDS.len()])
}

fn note_path(i: usize, folders: usize) -> String {
    format!("{}/{}.md", folder_path(i % folders), note_name(i))
}

pub fn generate(out: &Path, notes: usize, seed: u64) -> io::Result<GenStats> {
    let folders = (notes / 200).max(1);
    for f in 0..folders {
        fs::create_dir_all(out.join(folder_path(f)))?;
    }
    let mut rng = Rng::new(seed);
    let zipf = Zipf::new();
    let mut stats = GenStats {
        notes,
        folders,
        links: 0,
        bytes: 0,
    };
    for i in 0..notes {
        let text = note_text(i, notes, &mut rng, &zipf, &mut stats.links);
        stats.bytes += text.len();
        fs::write(out.join(note_path(i, folders)), text)?;
    }
    Ok(stats)
}

fn note_text(i: usize, notes: usize, rng: &mut Rng, zipf: &Zipf, links: &mut usize) -> String {
    let mut s = String::with_capacity(2400);
    if i % 5 < 2 {
        s.push_str(&format!(
            "---\ntags: [project, t{}]\naliases: [Alias {i:05}]\n---\n",
            rng.below(20)
        ));
    }
    s.push_str(&format!("# {}\n\n", note_name(i)));
    for p in 0..8usize {
        if p > 0 && p.is_multiple_of(3) {
            s.push_str(&format!("## Section {p}\n\n"));
        }
        for w in 0..40 {
            let roll = rng.below(100);
            if roll < 3 && notes > 1 {
                let target = rng.below(notes);
                if roll == 0 {
                    s.push_str(&format!("[[{}|{}]]", note_name(target), rng.word()));
                } else {
                    s.push_str(&format!("[[{}]]", note_name(target)));
                }
                *links += 1;
            } else if roll == 3 {
                s.push_str(&format!("#tag{}", rng.below(50)));
            } else {
                s.push_str(zipf.sample(rng));
            }
            s.push(if w == 39 { '.' } else { ' ' });
        }
        if p == 4 {
            s.push_str(&format!(" ^b{i}"));
        }
        s.push_str("\n\n");
    }
    if i.is_multiple_of(10) {
        s.push_str("```\n[[Not A Link]] #notatag\n```\n");
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deterministic_and_sized() {
        let a = tempfile_dir("a");
        let b = tempfile_dir("b");
        let sa = generate(&a, 300, 7).unwrap();
        let sb = generate(&b, 300, 7).unwrap();
        assert_eq!(sa, sb);
        assert_eq!(sa.folders, 1);
        let avg = sa.bytes / sa.notes;
        assert!((1500..3500).contains(&avg), "avg note size {avg}");
        let p = note_path(5, sa.folders);
        assert_eq!(fs::read(a.join(&p)).unwrap(), fs::read(b.join(&p)).unwrap());
        fs::remove_dir_all(a).unwrap();
        fs::remove_dir_all(b).unwrap();
    }

    #[test]
    fn vocabulary_is_unique_and_zipf_shaped() {
        let words: std::collections::HashSet<_> = (0..VOCAB).map(word).collect();
        assert_eq!(words.len(), VOCAB);
        let zipf = Zipf::new();
        let mut rng = Rng::new(1);
        let mut counts = vec![0usize; VOCAB];
        for _ in 0..100_000 {
            let w = zipf.sample(&mut rng);
            counts[zipf.words.iter().position(|x| x == w).unwrap()] += 1;
        }
        assert!(
            counts[0] > 10 * counts[100],
            "rank 0 is far more common than rank 100"
        );
    }

    #[test]
    fn has_ambiguous_names() {
        assert_eq!(note_name(98), note_name(99));
        assert_ne!(note_path(98, 7), note_path(99, 7));
    }

    fn tempfile_dir(tag: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("orchid-gen-test-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }
}
