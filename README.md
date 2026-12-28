<div align="center">
  <img src="app/src-tauri/icons/icon.png" alt="Orchid logo" width="88" height="88" />
  <h1>Orchid</h1>
  <p><strong>Local-first notes, executable notebooks, LaTeX/Typst typesetting, and PDF viewer.</strong></p>

  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-4f7c6c?style=flat-square" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Linux-8a7f70?style=flat-square" alt="Platforms" />
  </p>

  <p>
    <a href="#features">Features</a> ·
    <a href="docs/GUIDE.md">Guide</a> ·
    <a href="CHANGELOG.md">Changelog</a> ·
    <a href="#development">Development</a>
  </p>
</div>

<br />

<p align="center">
  <img src="docs/screenshot.jpg" alt="Orchid showing a Markdown note with MathML equations and Mermaid diagram beside a Python notebook" width="100%" />
</p>

## Features

- **Markdown notes** — Live preview, Reading & Split views, Obsidian callouts, wikilinks, backlinks, footnotes, MathML equations, Mermaid diagrams, and tags and properties you edit in place.
- **Finding things** — Go to any file or heading (`⌘O`), search and replace across every note (`⇧⌘F`), and jump to today's note or open tasks from the command palette.
- **Executable notebooks** — Run Python, Julia, R, Rust, C/C++, TypeScript, and JavaScript cells on persistent Jupyter kernels (`.notebook`, `.qmd`, `.Rmd`, `.ipynb`).
- **Typesetting & PDFs** — Side-by-side Typst and LaTeX compilation, fast native PDF viewer with highlights, search, outlines, and quoting.
- **Languages** — Read notes in a language you're learning: click a word to translate it offline and keep it, review what's due each day, and have your own writing corrected.
- **Code, data & sketches** — Run & compile source files (`⌘R`), view CSV/TSV/Parquet tables, edit Excalidraw drawings, browse the web in a tab, and keep website links as files.
- **Built-in Copilot & skills** — Optional agent sidebar, local terminal, and textbook cleanup workflow.
- **Local-first & private** — Plain files on disk compatible with Git and Obsidian. Zero telemetry.

See the full **[Reference Guide](docs/GUIDE.md)** for notebook details, compilation targets, Copilot skills, and vault layout.

## Development

```sh
bun install                                # install JS dependencies
QUICK=1 sh scripts/check.sh                # fmt, svelte-check, clippy, cargo test, vitest
sh scripts/check.sh                        # full suite incl. Playwright E2E and Vite build
sh scripts/playwright-arch.sh              # once, on Arch Linux: Playwright's browser and the libraries it lacks there
sh scripts/web-clicks.sh                   # real clicks through the copilot over a website (after a macOS update)
ORCHID_DIST_BUILD=1 sh scripts/install.sh  # build & install thin-LTO /Applications/Orchid.app
```

On Linux, `sh scripts/install.sh` puts Orchid at `~/.local/bin/orchid`, run by the system's WebKitGTK. Videos on websites need GStreamer's plugins; on Arch: `pacman -S gst-plugins-base gst-plugins-good gst-plugins-bad gst-libav`. Translating and reading aloud need [uv](https://docs.astral.sh/uv/), which gets the translator and its voices the first time a language is used.

Built with [Tauri](https://tauri.app), [Rust](https://www.rust-lang.org), and [Svelte](https://svelte.dev). Licensed under [MIT](LICENSE).
