use std::path::PathBuf;
use std::process::ExitCode;

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let (Some(out), Some(n)) = (args.first(), args.get(1).and_then(|n| n.parse().ok())) else {
        eprintln!("usage: orchid-gen <out-dir> <notes> [seed]");
        return ExitCode::from(2);
    };
    let seed = args.get(2).and_then(|s| s.parse().ok()).unwrap_or(42);
    match orchid_gen::generate(&PathBuf::from(out), n, seed) {
        Ok(s) => {
            println!(
                "generated {} notes in {} folders, {} links, {} KB",
                s.notes,
                s.folders,
                s.links,
                s.bytes / 1024
            );
            ExitCode::SUCCESS
        }
        Err(e) => {
            eprintln!("orchid-gen: {e}");
            ExitCode::FAILURE
        }
    }
}
