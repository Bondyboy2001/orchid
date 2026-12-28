//! A bundled sample vault so first-time users can explore Orchid's Markdown,
//! executable notebooks, live typesetting, PDFs, tables, Excalidraw drawings,
//! runnable code, and web pages in seconds without touching their
//! own files.

use std::fmt::Write as _;
use std::path::Path;

use orchid_api::{CmdError, CmdResult};
use tauri::{AppHandle, Manager, Runtime};

use crate::commands::{blocking, open_in_app};
use crate::shell::{Shell, VaultInfo};

const WELCOME_MD: &str = include_str!("../sample_vault/Welcome.md");

const TEXT_FILES: &[(&str, &str)] = &[
    (
        "Notes/Markdown Showcase.md",
        include_str!("../sample_vault/Notes/Markdown Showcase.md"),
    ),
    (
        "Notes/Shortcuts & Features.md",
        include_str!("../sample_vault/Notes/Shortcuts & Features.md"),
    ),
    (
        "Notebooks/Notebook Demo.notebook",
        include_str!("../sample_vault/Notebooks/Notebook Demo.notebook"),
    ),
    (
        "Notebooks/Quarto Analysis.qmd",
        include_str!("../sample_vault/Notebooks/Quarto Analysis.qmd"),
    ),
    (
        "Notebooks/R Markdown Demo.Rmd",
        include_str!("../sample_vault/Notebooks/R Markdown Demo.Rmd"),
    ),
    (
        "Notebooks/Jupyter Sample.ipynb",
        include_str!("../sample_vault/Notebooks/Jupyter Sample.ipynb"),
    ),
    (
        "Typesetting/Typesetting.typ",
        include_str!("../sample_vault/Typesetting/Typesetting.typ"),
    ),
    (
        "Typesetting/Paper.tex",
        include_str!("../sample_vault/Typesetting/Paper.tex"),
    ),
    (
        "Data/Planets.csv",
        include_str!("../sample_vault/Data/Planets.csv"),
    ),
    (
        "Data/Benchmarks.tsv",
        include_str!("../sample_vault/Data/Benchmarks.tsv"),
    ),
    (
        "Drawings/Architecture.excalidraw",
        include_str!("../sample_vault/Drawings/Architecture.excalidraw"),
    ),
    (
        "Web/Interactive Card.html",
        include_str!("../sample_vault/Web/Interactive Card.html"),
    ),
    (
        "Web/Orchid Diagram.svg",
        include_str!("../sample_vault/Web/Orchid Diagram.svg"),
    ),
    (
        "Code/fibonacci.py",
        include_str!("../sample_vault/Code/fibonacci.py"),
    ),
    (
        "Code/hello.ts",
        include_str!("../sample_vault/Code/hello.ts"),
    ),
];

const CITIES_PARQUET: &[u8] = include_bytes!("../../src/lib/table/fixtures/cities.parquet");
const ORCHID_LOGO_PNG: &[u8] = include_bytes!("../icons/128x128@2x.png");

const V1_WELCOME_MD: &str = r#"# Welcome to Orchid

Orchid is a fast, native workspace where **Markdown notes**, **executable notebooks**, **PDF papers**, and **Typst / LaTeX** live together as plain files on disk.

> [!tip] Already use Obsidian?
> You can open any existing Obsidian vault directly in Orchid (`⇧⌘O`). Orchid understands `[[wikilinks]]`, callouts, math, tags, and frontmatter without modifying your `.obsidian/` folder.

## Explore this vault

- [[Notebook Demo]] — an executable `.notebook` file running on real Jupyter kernels (Python, Julia, R, Rust, C++, TypeScript).
- [[Typesetting.typ]] — a live-previewed Typst document with math and instant compile.

## Markdown & Math

Inline math renders natively via MathML: $e^{i\pi} + 1 = 0$, and display equations work out of the box:

$$
\int_{-\infty}^{\infty} e^{-x^2}\,dx = \sqrt{\pi}
$$

- [x] Open the sample vault
- [ ] Press `⌘P` (or `Ctrl+P`) to open the Command Palette
- [ ] Press `⌘O` (or `Ctrl+O`) to jump between files with Quick Open
- [ ] Open Settings (`⌘,`) to pick a theme, fonts, or check installed tooling

## Custom CSS Snippets

Drop any `.css` file into `.orchid/snippets/` inside your vault to customize typography, colors, or layout—Orchid loads them automatically when the vault opens.
"#;

const V1_NOTEBOOK_DEMO: &str = r#"---
language: python
---

# Notebook Demo

Code blocks in a `.notebook` file run directly on a real Jupyter kernel. Click **Run** on a cell (or press `⇧Enter`) to execute it.

```python
import math

values = [round(math.sin(x * math.pi / 4), 4) for x in range(5)]
print("sin(k * pi / 4):", values)
```

```python
# State persists across cells in the same kernel session
total = sum(values)
print(f"Sum = {total:.4f}")
```
"#;

const V1_TYPESETTING_TYP: &str = r#"#set page(margin: 2cm)
#set text(size: 11pt)

= Live Typesetting in Orchid

Edit this `.typ` file and watch the preview update as you type.

== Energy–Momentum Relation

$ E^2 = (p c)^2 + (m_0 c^2)^2 $

Orchid also supports LaTeX (`.tex`) with SyncTeX jump-to-source when a TeX distribution is installed.
"#;

fn write_if_missing(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if path.exists() {
        return Ok(());
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(path, bytes)
}

fn pdf_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '(' => out.push_str("\\("),
            ')' => out.push_str("\\)"),
            c if c.is_ascii() => out.push(c),
            _ => out.push(' '),
        }
    }
    out
}

fn pdf_text_stream(lines: &[(&str, f32, f32, f32, &str)]) -> Vec<u8> {
    let mut s = String::new();
    // Subtle header rule
    s.push_str("0.42 0.16 0.85 rg\n72 730 468 2 re f\n");
    s.push_str("0.08 0.09 0.12 rg\n");
    for (font, size, x, y, text) in lines {
        let _ = writeln!(
            s,
            "BT /{font} {size} Tf {x} {y} Td ({}) Tj ET",
            pdf_escape(text)
        );
    }
    s.into_bytes()
}

/// Build a deterministic, valid 2-page PDF with searchable text and outlines.
fn build_sample_pdf() -> Vec<u8> {
    let page1_stream = pdf_text_stream(&[
        (
            "F2",
            20.0,
            72.0,
            744.0,
            "Orchid: Plain-File Research Workspace",
        ),
        (
            "F1",
            11.0,
            72.0,
            704.0,
            "Page 1 of 2  -  Overview & Searchable PDF Indexing",
        ),
        (
            "F1",
            11.5,
            72.0,
            668.0,
            "Orchid indexes PDF text directly into the vault search engine so you can find",
        ),
        (
            "F1",
            11.5,
            72.0,
            650.0,
            "papers, citations, and figures alongside your Markdown notes and notebooks.",
        ),
        ("F2", 13.0, 72.0, 612.0, "Key PDF Capabilities"),
        (
            "F1",
            11.5,
            84.0,
            590.0,
            "- Fast native rendering with text selection and inline annotations.",
        ),
        (
            "F1",
            11.5,
            84.0,
            572.0,
            "- Document outline in the left sidebar (Cmd+Shift+I) using PDF bookmarks.",
        ),
        (
            "F1",
            11.5,
            84.0,
            554.0,
            "- Copy a link to any page, or paste a quote with an automatic page reference.",
        ),
        (
            "F1",
            11.5,
            84.0,
            536.0,
            "- Keep a PDF open beside your note and flip pages from the keyboard.",
        ),
        ("F2", 13.0, 72.0, 496.0, "Formats Supported in This Vault"),
        (
            "F3",
            10.5,
            84.0,
            474.0,
            "Notes:      .md, .qmd, .Rmd, Daily Notes",
        ),
        (
            "F3",
            10.5,
            84.0,
            456.0,
            "Notebooks:  .notebook, .ipynb, Pluto .jl export",
        ),
        (
            "F3",
            10.5,
            84.0,
            438.0,
            "Typeset:    .typ (Typst), .tex (LaTeX + SyncTeX)",
        ),
        ("F3", 10.5, 84.0, 420.0, "Data:       .csv, .tsv, .parquet"),
        (
            "F3",
            10.5,
            84.0,
            402.0,
            "Visuals:    .excalidraw, .svg, .html, .png",
        ),
    ]);

    let page2_stream = pdf_text_stream(&[
        (
            "F2",
            20.0,
            72.0,
            744.0,
            "Deep Links, Quotes & Split Reading",
        ),
        (
            "F1",
            11.0,
            72.0,
            704.0,
            "Page 2 of 2  -  Working Side-by-Side with Papers",
        ),
        (
            "F1",
            11.5,
            72.0,
            668.0,
            "You reached this page directly via a wikilink with a #page=2 fragment:",
        ),
        (
            "F3",
            11.0,
            84.0,
            646.0,
            "[[Documents/Orchid Overview.pdf#page=2|Orchid Overview, p. 2]]",
        ),
        ("F2", 13.0, 72.0, 608.0, "Reading Beside a Note"),
        (
            "F1",
            11.5,
            72.0,
            586.0,
            "Open any Markdown note alongside a PDF pane with Split Right (Cmd+\\).",
        ),
        (
            "F1",
            11.5,
            72.0,
            568.0,
            "Use Opt+Shift+Cmd+Down and Opt+Shift+Cmd+Up while typing in your note",
        ),
        (
            "F1",
            11.5,
            72.0,
            550.0,
            "to turn pages in the adjacent PDF without leaving the editor.",
        ),
        ("F2", 13.0, 72.0, 512.0, "Annotations & Highlights"),
        (
            "F1",
            11.5,
            72.0,
            490.0,
            "Select text in this PDF to highlight, add notes, or copy a formatted quote",
        ),
        (
            "F1",
            11.5,
            72.0,
            472.0,
            "that links straight back to the exact page in your Markdown notes.",
        ),
    ]);

    let mut pdf = Vec::with_capacity(4096);
    pdf.extend_from_slice(b"%PDF-1.4\n%\xE2\xE3\xCF\xD3\n");

    let mut offsets = vec![0usize];
    let push_obj = |pdf: &mut Vec<u8>, offsets: &mut Vec<usize>, id: usize, body: &[u8]| {
        offsets.push(pdf.len());
        pdf.extend_from_slice(format!("{id} 0 obj\n").as_bytes());
        pdf.extend_from_slice(body);
        if !body.ends_with(b"\n") {
            pdf.push(b'\n');
        }
        pdf.extend_from_slice(b"endobj\n");
    };

    push_obj(
        &mut pdf,
        &mut offsets,
        1,
        b"<< /Type /Catalog /Pages 2 0 R /Outlines 8 0 R >>",
    );
    push_obj(
        &mut pdf,
        &mut offsets,
        2,
        b"<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
    );
    push_obj(
        &mut pdf,
        &mut offsets,
        3,
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R /F2 6 0 R /F3 7 0 R >> >> /Contents 11 0 R >>",
    );
    push_obj(
        &mut pdf,
        &mut offsets,
        4,
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R /F2 6 0 R /F3 7 0 R >> >> /Contents 12 0 R >>",
    );
    push_obj(
        &mut pdf,
        &mut offsets,
        5,
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    );
    push_obj(
        &mut pdf,
        &mut offsets,
        6,
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>",
    );
    push_obj(
        &mut pdf,
        &mut offsets,
        7,
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>",
    );
    push_obj(
        &mut pdf,
        &mut offsets,
        8,
        b"<< /Type /Outlines /First 9 0 R /Last 10 0 R /Count 2 >>",
    );
    push_obj(
        &mut pdf,
        &mut offsets,
        9,
        b"<< /Title (1. Orchid: Plain-File Research Workspace) /Parent 8 0 R /Next 10 0 R /Dest [3 0 R /XYZ 0 792 0] >>",
    );
    push_obj(
        &mut pdf,
        &mut offsets,
        10,
        b"<< /Title (2. Deep Links, Quotes & Split Reading) /Parent 8 0 R /Prev 9 0 R /Dest [4 0 R /XYZ 0 792 0] >>",
    );

    let mut s1 = format!("<< /Length {} >>\nstream\n", page1_stream.len()).into_bytes();
    s1.extend_from_slice(&page1_stream);
    s1.extend_from_slice(b"\nendstream");
    push_obj(&mut pdf, &mut offsets, 11, &s1);

    let mut s2 = format!("<< /Length {} >>\nstream\n", page2_stream.len()).into_bytes();
    s2.extend_from_slice(&page2_stream);
    s2.extend_from_slice(b"\nendstream");
    push_obj(&mut pdf, &mut offsets, 12, &s2);

    let xref_pos = pdf.len();
    let count = offsets.len();
    pdf.extend_from_slice(format!("xref\n0 {count}\n0000000000 65535 f \n").as_bytes());
    for &off in &offsets[1..] {
        pdf.extend_from_slice(format!("{off:010} 00000 n \n").as_bytes());
    }
    pdf.extend_from_slice(
        format!("trailer\n<< /Size {count} /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n")
            .as_bytes(),
    );
    pdf
}

fn seed_all_assets(dir: &Path) -> std::io::Result<()> {
    for (rel, content) in TEXT_FILES {
        write_if_missing(&dir.join(rel), content.as_bytes())?;
    }
    write_if_missing(&dir.join("Data/Cities.parquet"), CITIES_PARQUET)?;
    write_if_missing(&dir.join("Media/Orchid Logo.png"), ORCHID_LOGO_PNG)?;
    write_if_missing(
        &dir.join("Documents/Orchid Overview.pdf"),
        &build_sample_pdf(),
    )?;
    Ok(())
}

fn normalize_v1_checkboxes(text: &str) -> String {
    text.trim_end()
        .replace("- [x] ", "- [ ] ")
        .replace("- [X] ", "- [ ] ")
}

fn is_v1_welcome(text: &str) -> bool {
    normalize_v1_checkboxes(text) == normalize_v1_checkboxes(V1_WELCOME_MD)
}

/// Seed `dir` with the sample vault files if `Welcome.md` does not already
/// exist, or upgrade an untouched v1 sample vault in place. User edits in the
/// sample vault are always preserved across reopens.
pub fn seed_sample_vault(dir: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let welcome = dir.join("Welcome.md");
    if !welcome.exists() {
        std::fs::write(&welcome, WELCOME_MD)?;
        seed_all_assets(dir)?;
        return Ok(());
    }

    if std::fs::read_to_string(&welcome)
        .ok()
        .is_some_and(|text| is_v1_welcome(&text))
    {
        std::fs::write(&welcome, WELCOME_MD)?;
        for (old_name, v1_content) in [
            ("Notebook Demo.notebook", V1_NOTEBOOK_DEMO),
            ("Typesetting.typ", V1_TYPESETTING_TYP),
        ] {
            let old_path = dir.join(old_name);
            if std::fs::read_to_string(&old_path).ok().as_deref() == Some(v1_content) {
                let _ = std::fs::remove_file(old_path);
            }
        }
        seed_all_assets(dir)?;
    }
    Ok(())
}

/// If `root` is the built-in Sample Vault under app data, ensure it is seeded
/// (or upgraded from an untouched v1 Sample Vault) before opening.
pub fn maybe_seed_sample_vault<R: Runtime>(app: &AppHandle<R>, root: &Path) {
    let Ok(data) = app.path().app_data_dir() else {
        return;
    };
    let sample_dir = data.join("Sample Vault");
    let matches = root == sample_dir
        || (root.exists()
            && sample_dir.exists()
            && std::fs::canonicalize(root).ok() == std::fs::canonicalize(&sample_dir).ok());
    if matches {
        let _ = seed_sample_vault(root);
    }
}

/// Create (if needed) and open the built-in sample vault under app data.
#[tauri::command]
pub async fn open_sample_vault<R: Runtime>(app: AppHandle<R>) -> CmdResult<VaultInfo> {
    blocking(move || {
        let data = app
            .path()
            .app_data_dir()
            .map_err(|e| CmdError::Io(e.to_string()))?;
        let dir = data.join("Sample Vault");
        seed_sample_vault(&dir).map_err(|e| CmdError::Io(e.to_string()))?;
        let shell = app.state::<Shell>();
        let vault = open_in_app(&app, &shell, &dir, true)?;
        crate::commands::reset_transient_state(&app);
        Ok(VaultInfo::of(vault.root()))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use orchid_core::{Vault, VaultOptions};
    use orchid_run::notebook::convert::parse_jupyter;

    const EXPECTED_PATHS: &[&str] = &[
        "Welcome.md",
        "Notes/Markdown Showcase.md",
        "Notes/Shortcuts & Features.md",
        "Notebooks/Notebook Demo.notebook",
        "Notebooks/Quarto Analysis.qmd",
        "Notebooks/R Markdown Demo.Rmd",
        "Notebooks/Jupyter Sample.ipynb",
        "Typesetting/Typesetting.typ",
        "Typesetting/Paper.tex",
        "Documents/Orchid Overview.pdf",
        "Data/Planets.csv",
        "Data/Benchmarks.tsv",
        "Data/Cities.parquet",
        "Drawings/Architecture.excalidraw",
        "Web/Interactive Card.html",
        "Web/Orchid Diagram.svg",
        "Code/fibonacci.py",
        "Code/hello.ts",
        "Media/Orchid Logo.png",
    ];

    #[test]
    fn seeds_and_preserves_edits() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("Sample Vault");
        seed_sample_vault(&root).unwrap();

        for rel in EXPECTED_PATHS {
            assert!(root.join(rel).exists(), "missing sample file: {rel}");
        }

        // Subsequent calls must not overwrite user edits.
        std::fs::write(root.join("Welcome.md"), "custom").unwrap();
        std::fs::write(root.join("Notes/Markdown Showcase.md"), "edited note").unwrap();
        seed_sample_vault(&root).unwrap();
        assert_eq!(
            std::fs::read_to_string(root.join("Welcome.md")).unwrap(),
            "custom"
        );
        assert_eq!(
            std::fs::read_to_string(root.join("Notes/Markdown Showcase.md")).unwrap(),
            "edited note"
        );
    }

    #[test]
    fn upgrades_unedited_v1_sample_vault() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("Sample Vault");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("Welcome.md"), V1_WELCOME_MD).unwrap();
        std::fs::write(root.join("Notebook Demo.notebook"), V1_NOTEBOOK_DEMO).unwrap();
        std::fs::write(root.join("Typesetting.typ"), V1_TYPESETTING_TYP).unwrap();

        seed_sample_vault(&root).unwrap();

        assert_eq!(
            std::fs::read_to_string(root.join("Welcome.md")).unwrap(),
            WELCOME_MD
        );
        assert!(!root.join("Notebook Demo.notebook").exists());
        assert!(!root.join("Typesetting.typ").exists());
        for rel in EXPECTED_PATHS {
            assert!(root.join(rel).exists(), "missing upgraded file: {rel}");
        }
    }

    #[test]
    fn upgrades_v1_sample_vault_with_toggled_checkboxes() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("Sample Vault");
        std::fs::create_dir_all(&root).unwrap();
        let ticked = V1_WELCOME_MD.replace("- [ ] Press `⌘P`", "- [x] Press `⌘P`");
        std::fs::write(root.join("Welcome.md"), ticked.trim_end()).unwrap();
        std::fs::write(root.join("Notebook Demo.notebook"), V1_NOTEBOOK_DEMO).unwrap();
        std::fs::write(root.join("Typesetting.typ"), "// custom edit\n").unwrap();

        seed_sample_vault(&root).unwrap();

        assert_eq!(
            std::fs::read_to_string(root.join("Welcome.md")).unwrap(),
            WELCOME_MD
        );
        assert!(!root.join("Notebook Demo.notebook").exists());
        assert_eq!(
            std::fs::read_to_string(root.join("Typesetting.typ")).unwrap(),
            "// custom edit\n"
        );
        for rel in EXPECTED_PATHS {
            assert!(root.join(rel).exists(), "missing upgraded file: {rel}");
        }
    }

    #[test]
    fn generated_files_are_valid() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("Sample Vault");
        seed_sample_vault(&root).unwrap();

        // Jupyter notebook parses cleanly with expected language and saved outputs.
        let ipynb = std::fs::read_to_string(root.join("Notebooks/Jupyter Sample.ipynb")).unwrap();
        let parsed_nb = parse_jupyter(&ipynb).unwrap();
        assert_eq!(parsed_nb.language, "python");
        assert!(parsed_nb.cells.len() >= 2);

        // Excalidraw JSON is valid v2 scene with elements.
        let scene_text =
            std::fs::read_to_string(root.join("Drawings/Architecture.excalidraw")).unwrap();
        let excalidraw: serde_json::Value = serde_json::from_str(&scene_text).unwrap();
        assert_eq!(excalidraw["type"], "excalidraw");
        let elements = excalidraw["elements"].as_array().unwrap();
        assert!(!elements.is_empty());

        // PDF starts with %PDF-1.4 and contains xref and %%EOF.
        let pdf = std::fs::read(root.join("Documents/Orchid Overview.pdf")).unwrap();
        assert!(pdf.starts_with(b"%PDF-1.4"));
        let pdf_str = String::from_utf8_lossy(&pdf);
        assert!(pdf_str.contains("xref"));
        assert!(pdf_str.contains("%%EOF"));

        // Parquet starts and ends with PAR1.
        let parquet = std::fs::read(root.join("Data/Cities.parquet")).unwrap();
        assert!(parquet.starts_with(b"PAR1"));
        assert!(parquet.ends_with(b"PAR1"));

        // PNG starts with PNG signature.
        let png = std::fs::read(root.join("Media/Orchid Logo.png")).unwrap();
        assert!(png.starts_with(b"\x89PNG\r\n\x1a\n"));

        // Vault opens cleanly with zero dead links and zero unused images.
        let cache = dir.path().join("cache");
        let vault = Vault::open(&root, &cache, VaultOptions::default()).unwrap();
        let health = vault.link_health().unwrap();
        assert!(
            health.dead_links.is_empty(),
            "unexpected dead links: {:?}",
            health.dead_links
        );
        assert!(
            health.unused_images.is_empty(),
            "unexpected unused images: {:?}",
            health.unused_images
        );
    }
}
