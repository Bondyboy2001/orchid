//! Performance budget check: run it after changes that could make
//! indexing, opening, switching or search slower.
//!
//!   cargo run --release -p orchid-core --example budget -- 50000
//!
//! Generates a synthetic vault, then measures first index, warm open, quick
//! switcher and search against the spec budgets. Exits 1 if any budget fails.

use std::ops::ControlFlow;
use std::process::ExitCode;
use std::time::{Duration, Instant};

use orchid_core::{DeleteMode, Vault, VaultEvent, VaultOptions};

struct Check {
    name: String,
    took: Duration,
    budget: Duration,
}

fn main() -> ExitCode {
    let notes: usize = std::env::args()
        .nth(1)
        .and_then(|n| n.parse().ok())
        .unwrap_or(10_000);
    let work = tempfile::tempdir().expect("tempdir");
    let (vault_dir, cache_dir) = (work.path().join("vault"), work.path().join("cache"));

    let t = Instant::now();
    let stats = orchid_gen::generate(&vault_dir, notes, 42).expect("generate");
    println!(
        "generated {} notes / {} links / {} MB in {:.1?}",
        stats.notes,
        stats.links,
        stats.bytes / 1_048_576,
        t.elapsed()
    );

    let sync_opts = VaultOptions {
        watch: false,
        background: false,
        delete_mode: DeleteMode::Permanent,
    };
    let full_budget = if notes <= 10_000 {
        Duration::from_secs(2)
    } else {
        Duration::from_secs(10)
    };
    let mut checks = Vec::new();

    let t = Instant::now();
    drop(Vault::open(&vault_dir, &cache_dir, sync_opts).expect("open"));
    checks.push(Check {
        name: format!("first full index ({notes} notes)"),
        took: t.elapsed(),
        budget: full_budget,
    });

    let t = Instant::now();
    let vault = Vault::open(
        &vault_dir,
        &cache_dir,
        VaultOptions {
            background: true,
            ..sync_opts
        },
    )
    .expect("open");
    let tree = vault.tree().expect("tree");
    checks.push(Check {
        name: format!("warm open -> tree ({} entries)", tree.len()),
        took: t.elapsed(),
        budget: Duration::from_millis(300),
    });
    while !vault.is_ready() {
        std::thread::sleep(Duration::from_millis(5));
    }
    checks.push(Check {
        name: "warm open -> reconciled".into(),
        took: t.elapsed(),
        budget: Duration::from_secs(2),
    });

    let mut worst = Duration::ZERO;
    let typed = "note 0042 orch";
    for end in 1..=typed.len() {
        let t = Instant::now();
        std::hint::black_box(vault.quick_switch(&typed[..end], 50));
        worst = worst.max(t.elapsed());
    }
    checks.push(Check {
        name: "quick switcher, worst keystroke".into(),
        took: worst,
        budget: Duration::from_millis(16),
    });

    let w = orchid_gen::word;
    let typical = [
        w(150),
        w(900),
        format!("{} {}", w(300), w(1200)),
        w(500)[..4].to_string(),
        "Note 00042".to_string(),
        "zzzz".to_string(),
    ];
    let common = [w(0), format!("{} {}", w(1), w(2)), w(0)[..2].to_string()];
    let worst_first_hit = |queries: &[String]| {
        let mut worst = Duration::ZERO;
        for q in queries {
            let t = Instant::now();
            vault
                .search(q, 50, |_| ControlFlow::Break(()))
                .expect("search");
            worst = worst.max(t.elapsed());
        }
        worst
    };
    checks.push(Check {
        name: "search first hit, typical queries".into(),
        took: worst_first_hit(&typical),
        budget: Duration::from_millis(50),
    });
    checks.push(Check {
        name: "search first hit, word in ~every note".into(),
        took: worst_first_hit(&common),
        budget: Duration::from_millis(150),
    });

    // Creating a note re-resolves links that may now point at it.
    let mut took: Vec<Duration> = (0..21)
        .map(|i| {
            let t = Instant::now();
            vault
                .create(&format!("budget/new {i}.md"), "see [[Note 00001]]")
                .expect("create");
            t.elapsed()
        })
        .collect();
    took.sort();
    checks.push(Check {
        name: "create a note (median)".into(),
        took: took[took.len() / 2],
        budget: Duration::from_millis(50),
    });

    // A save while a first index runs (another cache dir, so it starts over)
    // must not wait for the whole index.
    drop(vault);
    let vault = Vault::open(
        &vault_dir,
        &work.path().join("cache-2"),
        VaultOptions {
            background: true,
            ..sync_opts
        },
    )
    .expect("open");
    let events = vault.subscribe();
    while !matches!(
        events.recv().expect("event"),
        VaultEvent::IndexProgress { done, total } if done < total
    ) {}
    let path = vault
        .tree()
        .expect("tree")
        .into_iter()
        .find(|e| e.path.ends_with(".md"))
        .expect("a note")
        .path;
    let note = vault.read(&path).expect("read");
    let t = Instant::now();
    vault
        .write(&path, &format!("{}\nsaved", note.text), &note.hash)
        .expect("write");
    let took = t.elapsed();
    checks.push(Check {
        name: format!(
            "save during first index{}",
            if vault.is_ready() {
                " (index ended first!)"
            } else {
                ""
            }
        ),
        took,
        budget: Duration::from_millis(250),
    });
    drop(vault);

    let mut failed = false;
    println!("\n{:<44} {:>10} {:>10}  result", "check", "took", "budget");
    for c in &checks {
        let ok = c.took <= c.budget;
        failed |= !ok;
        println!(
            "{:<44} {:>10.1?} {:>10.1?}  {}",
            c.name,
            c.took,
            c.budget,
            if ok { "PASS" } else { "FAIL" }
        );
    }
    if failed {
        ExitCode::FAILURE
    } else {
        ExitCode::SUCCESS
    }
}
