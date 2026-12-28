# Orchid Reference Guide

Detailed notes on notebooks, compilation, Copilot skills, and vault layout.

## Notebook cells

Orchid reuses an available Jupyter kernel for each notebook and language. Without a kernel, a cell runs as a separate program and needs its own entry point when the language requires one. Fresh C and C++ cells use the folder's compiler settings. Orchid checks expanded headers and macros before reusing a binary. A build with extra linker inputs or diagnostics skips reuse.

## Compile to Executable

Press **⌘R** or click **Run** to build and run the current file. Orchid handles compilation automatically when needed and reuses eligible cached builds. JavaScript and TypeScript prefer regular Bun for interactive runs.

To save a separate executable, choose **File → Compile to Executable…** or search for **Compile to executable** in the command palette. Pick a destination in the Save dialog. Orchid saves the source, shows compiler output in the Build panel, and replaces the destination only after a successful build. The action leaves the program unstarted.

| Source | Build tools | Output |
| --- | --- | --- |
| C, C++ | Clang or cc / c++ | Native executable |
| Rust, Go, Zig | rustc or Cargo, go, zig | Native executable |
| Swift, Haskell, OCaml, Lean | swiftc, ghc, ocamlopt, lean and leanc | Native executable |
| C# file-based app | .NET 10 SDK or later with Native AOT | Native executable |
| JavaScript, TypeScript | Bun 1.5 or later with AOT | Native executable |
| Kotlin | kotlinc and Java | Runnable JAR |
| Java, Scala | Scala CLI and a JDK | Runnable JAR |

Native builds target the current machine and can depend on installed libraries. Run a JAR with `java -jar path/to/program.jar`. Export targets an individual program with an entry point. Projects with custom build steps may need their own build command.

## Copilot skills

Type `/` in Copilot to select a skill. Orchid looks for `<name>/SKILL.md` in `~/.config/devin/skills` and `~/.agents/skills` when the agent starts. Use letters, digits, hyphens or underscores in the folder name. Only invoke skills you trust. Restart Copilot to pick up new folders.

Choose `/textbook` on a converted textbook Markdown note (or attach it with `@`, optionally with the source PDF open beside it for verification) to audit and clean up headings, OCR mistakes, hyphen splits, figures, tables, callouts, and equation references. Orchid runs a read-only structural audit (`audit_textbook_note`) and safe mechanical cleanup (`fix_textbook_note`) before reviewing the remaining chapters. Inspect uncertain passages against the original PDF.

## Hidden files in a vault

Orchid keeps vault settings and CSS snippets in `.orchid/` at the vault root. Deleted items go to `.orchid/trash/` for seven days. The Trash view also shows entries from the older `.trash/` folder. Pasted images stay in `.attachments/` so existing links keep working.

Each book or course shares one environment per language across its chapters. For example, Python files and notebooks in `Books/Stats/` use `Books/Stats/.orchid/envs/python/`. Existing `.orchid-env/` directories stay in place because installed tools can store absolute paths. A locked folder carries its own `.orchid/locked` marker. Orchid also recognizes older `.orchid-locked` markers.

## Linux

On Linux, `sh scripts/install.sh` puts Orchid at `~/.local/bin/orchid`, run by the system's WebKitGTK. Videos on websites need GStreamer's plugins; on Arch: `pacman -S gst-plugins-base gst-plugins-good gst-plugins-bad gst-libav`. Translating and reading aloud need [uv](https://docs.astral.sh/uv/), which gets the translator and its voices the first time a language is used.

## Other development scripts

- `sh scripts/playwright-arch.sh`: once, on Arch Linux, installs Playwright's browser and the libraries it lacks there.
- `sh scripts/web-clicks.sh`: real clicks through the copilot over a website (after a macOS update).
- `ORCHID_DIST_BUILD=1 sh scripts/install.sh`: builds and installs a thin-LTO `/Applications/Orchid.app`.
