# Changelog

All notable changes to Orchid are documented in this file.

## [Unreleased]

### Added
- Quick access above the file tree: today's note, open tasks and pinned files.
- Go to file also finds headings, with a preview of the note.
- Search and replace across all notes, with undo. Results show the section they are in and draw their maths.
- Tags and properties shown above a note and edited in place, with the note's folder path.
- A property that is a web link opens on a ⌘-click, or a click in reading view.
- "Linked from" shows the sentence around each link.
- Website links kept as files.
- Find in a website works as in a note: the same bar, with a count, Match case, Whole word and Regex, and every match highlighted.
- Matching brackets are highlighted in code blocks, as in source files.
- Hold ⌥ over a name in code to read its documentation, in notebook cells, notes and source files.
- Languages: a `Spanish.language` file keeps the words you're learning. Click a word in a Spanish note, in reading view, to see what it means and add it; review the words due each day; hear any word or note read aloud. Translation is offline: macOS's own (macOS 26 or later), or on Linux Firefox's translator and Piper's voices, fetched the first time a language is used. Write in the language too: Correct marks the mistakes in your text, each with its reason, using the copilot's model.
- Themes can follow the system's light or dark look.
- The textbook skill checks tables, scanned pages and the words beside maths.
- A Lean file can be read in English beside its text, proofs included, by fixed rules (no AI). It is kept for next time, outside the vault.

### Changed
- Formatting a note puts the `$$`s of a math block, and the `\tag` and `\label` after its formula, on lines of their own, and the rows of a wide matrix one to a line. Stray spaces at the ends of lines go; two spaces, a line break, stay. Every bullet becomes a `-`, and a space before a comma goes.
- Switches between views, tools and alignments are bare icons and words: no fill around them, the chosen one in the accent colour. Buttons, menu items, tabs and list rows gain no fill under the pointer either: their words or icon change colour.
- Tables in notes centre their columns, unless a column is given another alignment.
- A note changed on two machines before they synced is made one again: both machines' changes go in it, and Syncthing's `sync-conflict` copy goes to the Trash. Where both changed the same lines the note's stay, and the other text is in Note history.
- When a word is looked up in a language being learned, the next sentence is translated ahead, so a word in it shows its card sooner.
- A clipped page no longer starts with its title, which is the note's name. Its authors and link are properties.
- On Linux, Orchid opens in about half the time (584 → 319 ms), and draws as often as the screen does, 240 times a second on a 240 Hz one, where it stopped at 60.
- Orchid's window takes less memory: about 15 MB less with a notebook just opened, about 30 MB less after using it.
- An open PDF takes about 90 MB less memory once you stop on a page, and scrolls a little more steadily.
- The Typst and LaTeX preview keeps fewer pages drawn, and 30 seconds after the last edit a LaTeX file keeps one TeX ready, not three (about 85 MB less with pdfLaTeX, 350 with XeLaTeX).
- The Copilot's agent stops after 10 minutes unused, or 5 minutes in the background, and starts again when you go back to the message box, in the same chat: about 70–100 MB less with Devin, about 380–425 with opencode. Not while it is working or a command it started still runs.
- The Terminal takes about 15 MB less while open, and gives back about 45 MB more once you leave its tab. Going back and forth no longer adds to it each time.
- A drawing takes about 35 MB less memory, gives back nearly all of it when you leave it, and no longer takes 50 to 90 MB more each time it is opened again. Zooming in on many shapes takes about half as much.
- After 30 seconds in the background, Orchid's pages give back memory they can do without.
- A note or notebook with Rust starts rust-analyzer when you first click or type in a Rust block, not when it opens: about 330 MB less memory while only reading.
- Rust suggestions and docs in notes, and in Rust files outside a project, take about 40% less memory (320 → 195 MB). `std::arch` functions are offered only where the file already mentions `arch::`.
- After 5 minutes in the background, Orchid stops checking open Lean files (about 550 MB each with Mathlib) and checks them again when you come back. Their errors stay shown.
- A website tab you haven't looked at for 10 minutes gives back its memory, and loads again where it was when you return to it. Not one with something typed in it, partway through a film, playing sound, downloading, or that came of a form you sent.
- That now really happens (the page never answered while hidden, so its tab stayed awake), and takes the pages kept for Back with it, about 70 MB each. A website tab closed while another is on screen, and a page clipped by its address, no longer leave their memory in use.
- On Linux too, website tabs you haven't looked at for 10 minutes give back their memory.
- The empty web page kept ready for the next website goes after 5 minutes unused: about 25 MB less.
- Note history no longer keeps versions of files in `node_modules`.
- The Copilot's chat history is grouped by file: the open file's chats first, the other files folded. A file's chats can be deleted at once.
- Search results stay while you type, until the new ones arrive.
- A Rust cell that doesn't compile shows its error sooner.
- The code in a long note or notebook is coloured about half a second sooner when it opens, and when you scroll or jump to a part not seen yet.
- The pop-ups over code, documentation and errors alike, are in the code's text size.
- A failing Rust, C, C++, Julia, R or TypeScript cell marks the number of every line its errors point at, as Python cells do.
- The Copilot knows all of Orchid: asked how something in the app works, it reads the app's own guide, with your shortcuts as you have set them.
- The Copilot's instructions are shorter and sent after your message, so “this” always means the open file; it runs a cell again after fixing it.
- The Copilot's links to PDFs in hidden `.pdf` folders open.
- The Copilot's chat stays at its end after a message sent while scrolling, and stays put when you scroll up during a reply.
- When the Copilot runs a whole notebook, it sees what each failed block said and its line, however many there are.
- The Copilot sees every chapter of a long book's outline, and code in search results as it's written.
- The Copilot is sent each page of a long PDF once in a chat, and only what changed in a note it edited or you typed in.
- In a long note or notebook, the Copilot is sent the lines around your cursor, so it answers without reading the file first.
- Less on screen: file counts on folders, exit codes on cell output, view items in right-click menus and symbols in the / menu are gone. "+ Add" beside tags, Replace in search and the Copilot's context use show when they are needed. The less used buttons over the file tree are in a menu.
- Buttons, files and links no longer have hover pop-ups. What is left says something the screen does not: errors, counts, web addresses, and names and cells that are cut off.
- New look: files are cards, coloured by kind of file, with four themes.
- Redesigned the Copilot.
- More even spacing across the app.
- Clearing all outputs no longer asks first.
- Formatting a note fixes the spaces around inline code.
- After an update, Lean's “In English” is prepared in the background, so the first one no longer waits for it.
- A Lean file that imports Mathlib is ready in about 5 seconds instead of 26 when macOS no longer has Mathlib in memory, from the second time on. On Linux the same goes from about 11 seconds to 3.5, and a file that imports only Lean's own library from 2.7 to 0.8.
- A Lean file that imports Mathlib uses about 1.1 GB less memory; on Linux, any Lean file takes about 260 MB less.
- Lean gets its suggestions ready as soon as a file is checked, so the first list no longer waits for it to go through all of Mathlib.
- Opening a Lean file that imports Mathlib, and getting its first suggestions, no longer waits as long when the system no longer has Mathlib in memory, from the second time on.

### Fixed
- With a vault open on two machines, one no longer writes over the reading places, settings, icons and locked notes the other kept. They are read again when you come back to the window.
- A word looked up has the dictionary form it has in its own sentence ("se casa" is "casar"), not in the first one it was met in.
- Editing a list property keeps values with a comma in them whole ("Smith, John" became two), and a list with such a value, or one with a `#`, can be edited.
- Search no longer says "No matches" after its PDFs filter was used and the next search finds only notes.
- Properties that start with a comment, or a name like `índice`, are shown as properties.
- The copilot's agent, once stopped to save memory, no longer starts again by itself when Orchid is slow to finish opening.
- A preview filling the whole tab can be dragged back to show the text. The sidebar's edge was in the way.
- A notebook cell, code block or selected text attached to a Copilot message is shown on the message once sent. Only its file was.
- A clipped paper keeps every entry of its index (ones like "interactions" were left out), and its "see …" links go to the entry in the note. No empty References heading is left when the sources are footnotes.
- Files dragged in from Finder are added again: onto a note, a folder or the window. They were ignored.
- A website opened from its link file stays as you left it while you look at another tab. It was loaded again at each switch, back at its first page.
- On Linux, a website's download is reported once, by the tab it came from, and Back and Forward are dimmed when there is nowhere to go.
- A Rust cell that panics names its line again with the newest Rust kernel.
- On Linux, the Copilot's agent stops when unused, as on a Mac.
- On Linux, Ctrl+Shift+[ and Ctrl+Shift+] fold and unfold every heading, as the palette says, where they did one section (now Ctrl+Alt+[ and ]). Home and End in a table cell go past its hidden Markdown marks. Notices about shortcuts say Ctrl, not ⌘.
- A list opened under a resting mouse (⌘O, fonts, icons) no longer selects the row that happens to be under it.
- On Linux with an NVIDIA card, videos on websites play; they crashed the page.
- Lean's “In English” helper stops after five minutes unused, instead of keeping Mathlib in memory until Orchid quits.
- Renaming a folder or file by its capitals only no longer leaves a second copy in the file tree.
- Rust cells no longer fail when Cargo is set up to use sccache.
- A program's output that is cut at the size limit always says so.
- Scanned PDFs with JPEG 2000, JBIG2 or fax pictures show their pages. They were blank.
- Text selected over a page break in a PDF can be highlighted, and a right-click anywhere in it keeps the selection.
- The Copilot gets all of the text selected in a PDF, not only the pages drawn.
- ⌘F straight after typing no longer keeps the note from being tidied.
- Select all in a PDF selects the PDF's text only, not the toolbar and the rest of the window, and copies every page.
- A PDF restored at launch no longer opens blank, and closed PDFs free their memory sooner.
- LaTeX previews pick up changes to files the preamble reads.
- Formatting a note leaves its lists as far in as Tab put them. Under a paragraph, they went back to the margin.
- Tab in a quote or callout indents its text instead of ending it, and Enter ends or renumbers a list indented under a paragraph.
- Formatting no longer makes text between a list and a `---` a heading, or puts blank lines around maths in a list.
- The Copilot keeps its newest reply in view as the reply's maths and diagrams draw.
- Running a command or closing a menu no longer sometimes moves the caret to the top of the note.
- In a narrow pane, the New tab page and a notebook's bar are no longer cut off.
- Light theme: counts, tags and matched words are easier to read.

## [0.1.1] - 2026-12-21

### Changed
- Prepared desktop packaging for direct downloads (ad-hoc signed macOS builds, signed Tauri auto-updates).
- Added desktop bundle metadata (publisher, category, copyright, descriptions, minimum macOS version 11.0).
- Aligned `app/package.json` version with `app/src-tauri/tauri.conf.json` and `app/src-tauri/Cargo.toml`.
- Reorganized `README.md` with download, first-launch, auto-update, privacy, and release instructions.
