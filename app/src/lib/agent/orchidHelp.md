<!-- What the copilot's `orchid_help` tool answers with. A `##` heading is a topic. **Bold** is only for a command's title (a test checks each is one); shortcuts are left out, as the tool lists them as the user has set them. -->

## notes
- Views: **Editing view** (live preview), **Reading view**, **Raw view**, and **Split view** (text beside its reading view). Buttons at the note's top right switch them; Undo and Redo are at its top left. **Lock file** keeps a note in reading view.
- `/` typed first on a line inserts: headings, checklist, code block, Python cell, math block, table, callouts, quote, divider, Mermaid diagram, Manim scene, link, embed, today's date, current time, footnote.
- Syntax: `[[note]]`, `[[note#heading]]`, `![[embed]]`, `==highlight==`, `%%comment%%`, footnotes, `- [ ]` tasks, `<details>`, inline HTML. ```` ```mermaid ````, ```` ```manim ````, ```` ```html ```` and ```` ```svg ```` blocks draw in place; the `<>` button shows their source.
- Maths: `$…$` and `$$…$$`, and also `\(…\)`, `\[…\]` and `\begin{align}` and the like on lines of their own; Format file turns brackets into dollars. `\label` with `\eqref`/`\ref` numbers and links equations. `\xymatrix{…}` commutative diagrams are drawn. `\newcommand`, `\def` or `\DeclareMathOperator` in any formula defines a command for the whole note. Hold ⌘ over a reference to a figure, table or equation, a citation or a footnote to preview it.
- Callouts: `> [!type] Title`, foldable with `-` (closed) or `+` (open) after the bracket, nested with `> >`. Types: note, abstract, info, todo, tip, success, question, warning, failure, danger, bug, example, quote, table, figure, definition, theorem, lemma, corollary, proposition, axiom, proof, remark, exercise, algorithm.
- Tags and properties go in a `---` … `---` block at the very top of the note, one `name: value` a line, shown as an outlined box. Clicking a link in it opens it; clicking anywhere else in the box shows its text to edit.
- **Format file** (⌘S, which also saves) is the only thing that formats: nothing does so by itself. It tidies spacing, joins paragraphs wrapped by hand or cut in two mid-sentence by a blank line (a word broken by a hyphen there is made whole), removes divider lines (`---`) and formats code blocks. A notebook always keeps one blank line at its top, to write on. **Insert code block**, **Paste as plain text**, **Fold all headings**, **Unfold all headings**, **Word count**.
- **Export as PDF** prints the note as reading view draws it, on white A4 pages, with its cells' outputs, to a PDF beside it (needs Google Chrome or Chromium). Exporting again replaces that PDF, but never another of the same name.
- **Note history** lists earlier versions of a file to compare and restore.
- Right-click a table for sorting, filtering, alignment, and adding or deleting rows and columns.

## notebooks
- `.notebook`, `.qmd` and `.Rmd` files hold cells between prose. **New notebook** asks for a language: Python, Julia, R, Rust, TypeScript, JavaScript, C++, C, Go, Java, Swift, Zig, Kotlin, Haskell, OCaml, C#, Scala or Lean. Code blocks in Markdown notes run too.
- Run a cell with its ▶ button or ⇧↵; output shows under it. **Run all cells**, **Stop running cells**, **Clear outputs**, **Restart sessions** (clears variables).
- Change a block's language, in a note or a notebook: the language's icon first in the row at its top right, or **Change block language…** with the cursor in it. Text is a block that never runs.
- Cells of a language share one kernel, in the order written. Running a cell in a notebook also re-runs the cells that depend on it.
- Slider: a line `#| slider: n 1..200` in a cell (`//|` where comments start `//`), optionally `step 5` and `= 50` for the start. Moving it re-runs what uses `n`.
- First line of a Python cell: `%%writefile name.py` writes a module and `%%error` marks a cell meant to fail.
- First line of a Rust cell: `%%package hello-package` makes the cell a whole Cargo package. Plain code is its `src/main.rs` if it has a `fn main`, else its `src/lib.rs`. For several files, start each with a line such as `-- lib.rs --`, `-- front_of_house.rs --`, `-- bin/main1.rs --` or `-- Cargo.toml --` (`src/` is assumed). `Cargo.toml` and the crates it uses are filled in; an own `-- Cargo.toml --` lists its crates itself. Its programs run under the cell, and other Rust cells use its library as `hello_package::…`, with no `:dep`. A later cell with the same name adds or replaces files.
- Environments are handled automatically on run (Python, Julia, R, Rust, C, C++): missing packages, crates, and libraries install themselves into `.orchid/envs/` when needed. There is nothing to set up.
- **Open as notebook** turns an `.ipynb` into a notebook; **Export as Jupyter notebook** goes back. **Import Pluto notebook** and **Export as Pluto notebook** do the same for Pluto.
- With a book's PDF in the pane beside: **Show in PDF beside**, **Next page in PDF beside**, **Previous page in PDF beside**.

## code
- **New source file** offers about 35 kinds. **Run file** builds if needed and runs it in a panel beside the text; **Compile to executable…** saves a program (Rust, C, C++, Go, Zig, Swift, Haskell, OCaml, Lean, C#, JS/TS; Kotlin, Java and Scala give a JAR).
- Completion and errors as you type for Python, Rust, C, C++, Go, Julia, JS/TS, Swift, Lua, Zig and Lean, where the language server is installed. In Rust, Python, Julia and R the list opens before a letter is typed where few names fit (Rust: `#[derive()]`, a `match`'s arms, a struct's fields, types, arguments; Python: `except`, `raise`, `@`, `import`, annotations, a call's keywords; Julia: `::`, `<:`, `@`, `throw(`, `using`, a call's keywords; R: `library(`, a call's arguments and their values, after `|>` and a ggplot's `+`). Hold ⌘ over a name for its documentation.
- **Format file** (⌘S) formats the code; **Outline** lists its symbols; **Find and replace** works in it.
- A Python file defining a Manim scene renders and plays beside the code.
- **Terminal** opens a terminal in a tab, in the open file's folder.

## lean
- `.lean` files show errors, warnings and goals live: hover inside a `by` block for the goal, hover `#eval` or `#check` for its result. `\alpha`-style abbreviations type Unicode. With no Lean installed, colours, abbreviations, the outline and completion (the file's own names, tactics, keywords) still work; running, errors, goals and "In English" need Lean.
- The "In English" button (top right) shows the file in plain mathematical English beside it: each theorem with its proof nested in it, translated by fixed rules, not AI. It is kept, so it is only redone after the file or its imports change.
- **Run file** and **Compile to executable…** work, inside a Lake project too.

## typesetting
- LaTeX (`.tex`) and Typst (`.typ`) show their PDF beside the text, updated as you type. Click a spot in the preview to go to its text, and the other way round.
- Typst is built in; LaTeX needs TeX Live installed.
- **Export as PDF** saves it. HTML files and notes export too.
- HTML and SVG files show a live preview.

## pdfs
- Tools in the toolbar: select, highlight text, freehand highlight, draw, erase, with colour, thickness and opacity. Highlights are saved in the PDF itself. Delete one with the eraser or by right-clicking it. **Clear all annotations** removes them all.
- Formulas in selected text copy as LaTeX: `$…$` in a line, `$$…$$` on their own. One Orchid can't read copies as plain characters, and now and then one comes out wrong, so check it against the page.
- The sidebar has its outline and an Annotations list. **Find in file** searches it. **Copy link to page** gives a link for a note.
- Right-click selected text for Ask Copilot, Explain, or (with a notebook beside) "Add to notebook beside", which adds the exercise as a cell.

## tables, drawings and media
- CSV and TSV files open as a table: edit cells, sort, filter, find. Parquet opens to view only.
- `.excalidraw` drawings: **New drawing**. Images, audio and video open in a tab.

## learning a language
- **New language** makes a file for one, such as `Spanish.language`: a table of words, with their translation, an example and notes. Type a word and its translation is filled in.
- A note in that language, in reading view: click a word for what it and its sentence mean, and add it to the words. Words added are marked in every note in that language. Select several words and right-click, “Look up in Spanish”. The speaker at the top right reads the note aloud.
- **Review words** asks the words due today (and up to 20 new ones), each as a gap in its example; words known are put off for longer each time (FSRS). “Review” at the file's top right does the same.
- “Write”, beside Words and Review, opens a note called “Spanish writing” to write in. “Correct” at its top right (**Correct writing**) sends its new or changed sentences to the copilot's model and shows what to change in the text, which stays as it was. Click a correction for why, then “Correct”, “Ignore” or “Add to Spanish”. Pressed with nothing new, it reads everything once more. The model misses some mistakes.
- Translation is macOS's own, on this Mac (macOS 26 or later); a language may need downloading in System Settings → General → Language & Region → Translation Languages. Better voices: System Settings → Accessibility → Spoken Content. On Linux, Orchid translates and reads aloud itself, also on this computer: it fetches what a language needs (25 to 45 MB, and 60 MB for its voice) the first time, for which `uv` must be installed. There is no voice for Japanese, Thai and a few others.
- The file is plain tab-separated text: one word a line, with columns `Word`, `Translation`, `Example`, `Notes`, and four more that keep the review dates. To add words for the user, add lines with the first four.

## websites
- **Open web viewer** browses in a tab, with an address bar. **Find in file** searches the page, as in a note. **New website** keeps a link to a site as a file.
- "Clip page to note" in the web viewer's toolbar saves the page as a Markdown note.

## finding and organising
- **Command palette** runs any command. **Go to file** also finds headings. **Search vault** searches every note and PDF, and replaces across notes, with undo.
- Sidebar (**Toggle sidebar**): Files, Search, Outline, Linked from (backlinks and unlinked mentions), Recent, and Annotations for a PDF.
- Tabs: **New tab**, **Close tab**, **Reopen closed tab**, **Go back**, **Go forward**. **Split right** moves the tab into a pane beside; dragging a tab does too. Right-click a file to open it in a new window or duplicate it; folders can have their own icon.
- **Today's daily note** opens or makes `daily notes/YYYY-MM-DD.md`. **Open tasks** lists every unfinished task across the vault.
- **Show broken links**, **Show unused images**, **Trash** (deleted files, kept 7 days), **Duplicate file**, **Copy file path**.
- **Open vault** switches folder; several windows can be open.
- A vault synced between machines (Syncthing): a note changed on both is merged by itself a few seconds after they sync, and the `sync-conflict` copy goes to the Trash; the other machine's text is in **Note history**. A PDF highlighted on both keeps both sets of highlights. A copy is left where there is nothing to merge by, or it is another kind of file (an image).

## copilot
- **Toggle copilot** shows it. It docks in the sidebar, floats, fills the window or opens in tabs: **Float or dock copilot**, **Full-screen copilot**, **New copilot tab**.
- Typed in the message box: `/new`, `/history`, `/undo` (takes back the last turn's edits), `/compact` (shortens a long chat for the agent), `/review` (checks a file). The user's own skills in `~/.agents/skills` and `~/.config/devin/skills` show there too.
- `@` attaches a file; images and PDFs can be pasted or dropped. Open files are sent along unless left out with their chip.
- **Ask Copilot** and **Explain selection** take the selected text. Replies can be copied, inserted in the note, or saved as a note; rewritten text can replace the selection.
- Each turn lists the files it changed, with diffs and undo. History groups chats by file.
- The model button picks a model and its effort. The default model is in Settings → Copilot, where each provider (Devin, opencode, Command Code, Antigravity, Codex, Claude) can be turned on or off. `.orchid/copilot.md` holds instructions followed in every chat.

## settings
- **Settings** has Editor (default view, line length, wrapping, completion, hover preview), Appearance (theme, zoom, fonts and sizes), Copilot, Vaults, Hotkeys (every shortcut can be changed) and System (which kernels, compilers and tools were found).
- **Change theme**: Obsidian, Neovim, Nocturne, Pine, Graphite, Dusk (book-style text for long reading), Cursor, Notion, GitHub, LaTeX (Computer Modern), Typewriter (Courier Prime); all dark, each with its own fonts, which can be changed; the font size is the same in all of them. **Change interface font**, **Change text font**, **Change code font**, **Change font size**, **Zoom in**, **Zoom out**, **Reset zoom**.
- CSS files in `.orchid/snippets/` restyle the app.
- **Check for updates**.
