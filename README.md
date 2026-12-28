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

- **Markdown notes** with live preview, wikilinks, backlinks, maths and Mermaid diagrams.
- **Executable notebooks** in Python, Julia, R, Rust, C/C++ and TypeScript on Jupyter kernels.
- **Typesetting and PDFs**: side-by-side Typst and LaTeX, and a native PDF viewer with highlights.
- **Code, data and sketches**: run source files, view CSV and Parquet tables, edit Excalidraw drawings.
- **Built-in Copilot**: an optional agent sidebar and local terminal.
- **Local-first**: plain files on disk, compatible with Git and Obsidian. No telemetry.

See the [Reference Guide](docs/GUIDE.md) for details.

## Development

```sh
bun install                   # install JS dependencies
QUICK=1 sh scripts/check.sh   # format, lint and unit tests
sh scripts/check.sh           # full suite with Playwright and the build
sh scripts/install.sh         # build and install the app
```

Built with [Tauri](https://tauri.app), [Rust](https://www.rust-lang.org), and [Svelte](https://svelte.dev). Licensed under [MIT](LICENSE).
