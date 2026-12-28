# Textbook regression benchmarks

- Save the one-shot harness's `quality.json` alongside the native audits. Compare `before`, `repairs` (the intermediate state after native cleanup), `after` and the optional read-only `reference`. Use the same PDF for all four. Report the numerator and denominator for normalized PDF line matches and syntax checks, with skips separate. Record confirmed false positives by category and line, and leave unreviewed candidates unscored. Never use the reference as fixer input. Check image markup, retention and dry-run stability independently.

## Regression library

Use `python3 scripts/benchmark-textbooks.py LIBRARY RUN` at the project root. Each library entry pins the export, PDF, assets and previous one-pass output by digest. Add unfamiliar books separately from development fixtures. Keep private exports outside the repository. Each run must be new. Compare current and previous outputs under the same audit rules, record new warnings separately from confirmed regressions, and retain the original counts even for known false positives. No manual corrections or writes to the library or live vault.

Use --only with the registered identifier to run a single fixture. Store each eligible book under its original book path in source/. Check the previous result digest and PDF digest before comparing. Examine chapterWarnings even when the book totals improve. Review flags are candidates, not confirmed errors. Report unavailable checks separately. A writing pass that fails the repeatability check must stay unsaved.

## Evidence and generalization

Use the same defaults on every eligible book. Never branch on a title, page number, variable name, exercise number, or benchmark answer. Before using PDF-based repairs, confirm that the companion is the matching edition. Keep the previous result, expected answers and case annotations outside the fixer input.

- **Deterministic** edits change unambiguous Markdown structure, such as duplicate markers with identical numbers. Preserve code literals, image markup, math delimiters and author-written prose.
- **Source-confirmed** edits require unique alignment and independent corroboration. For numbered exercises require the inner number or neighboring sequence to agree with the PDF. Remove a margin label only when its location and repeated prose agree. For tensor contractions require the same expression context, arguments, output indices and operand index sets, plus a valid Python parse. Recover matrix weight only when both the complete numeric matrix and actual PDF font support the change.
- **Review** covers uncertain derivative layouts, missing color context, conflicting identifiers, ambiguous numbering, and malformed code printed that way in the source. Show the passage and PDF page when available. Do not manufacture runnable code or silently standardize names.

Inspect quality.repairs and quality.fontEvidence for the prior text, replacement, confidence, reason and PDF page. A null replacement is a review item. An empty replacement removes a repeated label. Line references there are relative to the validation stage. In benchmarks use result/repair-log.json for the full original-to-result diff. Composite hunks require review even when some constituent edits have evidence.

For a scored comparison, pass --checks with a separate JSON file keyed by library identifier. Each entry pins the input and pdf SHA-256 digests and contains cases with id, before and after fields. Use unique complete lines. Identical before and after values are negative controls. A removed line needs a null after and an exact surviving context. Define cases from independent PDF review before running. Report correct, missed, incorrect, preserved and unnecessary counts from case-results.json. Unscored edits remain unverified. Include new warnings and unavailable coverage. Never present test-case accuracy as the whole-book error rate.

Keep at least one unfamiliar textbook separate from development. Run the same options on its untouched export and record safety rejections, missing validators and unsupported layouts as limitations. Keep synthetic stress cases separate from real-book results. Never retry or hand-edit a benchmark copy.

## PDF code comparison

Keep exact and wrapped matches separate in `pdfLayout`. The matched numerator includes both, plus `reformatted` lines that differ only in quotes, spacing, line breaks or trailing commas. Probable margin labels need review and count separately from unmatched lines. Inspect the page, code and label in `quality.json` and check `review-queue.json` for outstanding findings. Track detached footnotes separately from paired footnote issues.

## PDF word comparison

`words.differences` lists prose words that differ from the PDF where the surrounding words line up. Score it as correct, false or missed against the printed page, and count `typo` rows (the book's own misprints) separately. `wordsCompared` counts the prose words checked, not the words confirmed: a passage broken up by margin notes or maths has no aligned context. `exponentsUnread` lists equations whose exponents only the rendered page can confirm.

A difference with `lost` is a passage of the PDF that is nowhere in the note, with the number of words. Score it by deleting whole paragraphs from a checked note and counting those reported, and run it on notes known to be complete to count false alarms.

## Other typesetting

Two books made with TeX say little about the rest. Typeset one known-correct Markdown text in several ways (TeX with different maths and code fonts, XeTeX, LuaTeX, Typst, a browser's MathML and KaTeX), where every finding is a false alarm, then inject errors and count the misses. Keep a second text that was not looked at during development.

## PDF maths comparison

`maths` compares each formula with the PDF's glyphs. `matching` counts formulas that agree in symbols, weight and raised or lowered position; `differences` need review; `unread` and `inlineUnread` could not be aligned and are not verified. Score it by injecting one known error per formula and counting those flagged, those left in an unread list and those passed silently. The last number is the one that matters.

## PDF tables

`tables` compares each cell with the PDF's rows. `cells` and `matching` count the cells compared; `differences` lists changed, missing and swapped cells, `unread` the rows and `unplaced` the tables that could not be found, which are not verified. Score it by injecting a changed word, a changed number, changed code and two swapped cells into a checked note.

## Words beside maths

Findings with `beside: true` come from laying a line against its passage with each formula taking up the PDF's loose symbols. Score them apart from other words: drop or misspell the word next to a formula, and count every such finding on an untouched, checked note as a false alarm.

## Scanned pages

`pdf.scannedPages` lists page ranges whose text is a machine reading behind a picture. No maths or code there may match or be repaired. To test it, rasterise a checked PDF, add an OCR text layer, and require that the fixer changes no formula.

## PDF code characters

`code` compares each line of code with the characters the PDF sets in a fixed-width typeface. `lines` and `matching` count fenced lines; `differences` also covers inline code, lines missing from the note and missing backticks (`looks: true`, queued as P2). `unread` lines could not be aligned and are not verified. It is `null` when the PDF has no such typeface. When it is available it replaces the layout-text listing warnings, and blocks where every line matches are not parsed for syntax errors.

Score it by injecting known errors: a changed letter or digit, a dropped `&`, `;` or `mut`, a lost line, lost indentation and lost backticks. Check each miss against the glyphs first: words the book sets in italics are not code.

## Automatic pass and manual review

For each run, record `fixMs` for the first pass including source loading. The full harness also times audits, repeatability and artifact generation in `seconds`. The default pass links uniquely resolved chapter equation references and removes separately fenced generated results when the input and output agree. Use `remove_outputs: false` in the fixer or **Keep generated output blocks** in desktop review to preserve them. Retain examples needed by the explanation. The tool never runs book code.

Read `bodyRetention` at the 99.5% preservation check before output deletion. Compare `finalBodyRetention` and `rawRetention` against the actual saved text. Report `removedOutputs` separately. Check `pdfFontDataAvailable` independently of PDF text coverage. A readable text layer can coexist with unavailable font evidence. If the registered comparison file is byte-identical to the raw export, both use the same inferred input languages for validation.

Filter `result/review-queue.json` by `stage` before counting. The benchmark, review dialog and audit share the priority ordering and merge reasons by Markdown line. P0 covers content, P1 covers reading order and visuals, P2 covers references and structure, and P3 covers presentation. Use the page evidence to locate the source. A filename or nearby match supplies a hint. Inspect the page before editing. Blank pages in the queue mean no reliable location was found. Some audit categories limit their samples.

Run `cargo test --release -p orchid-app --lib -- textbook copilot_tools --test-threads=1` and `python3 -m unittest scripts/test_benchmark_textbooks.py`. Keep synthetic controls separate from real results. Check changed signs, indices and exponents against intact pairs, corrupted references and delimiters against clean lines, double list markers against legitimate sequences, and generated outputs against literal examples. Verify the manual tool in a temporary vault with preview, save and stale-revision rejection. A syntactically valid correction still requires source review.

## End-to-end manual benchmark

Start from a second set of fresh copies. Preserve each input hash and run the full cleanup skill against the disposable vault. Use the ignored `copilot_tools::textbook_benchmark_call` harness with `ORCHID_REVIEW_RUN` set to a private temporary directory containing `vault/` and a `request.json` object with `tool` and `args`. Archive `response.json` after every call. Set `ORCHID_BENCH_PAGES=1` on summary audits to request all successive offsets in the same process. Store the resulting `pages.json` before the next audit. Each write needs a fresh audit revision, an evidence-based plan, a verification description, and the preview ID from the matching preview.

Use `rawFindings` for the number of underlying flagged locations. Use the compact queue total for the number of review entries including groups. Expand `members` and compare the line and message multiset to a fresh full audit. Confirm cache hits on successive pages. Measure the full paginated call, including the first audit. Report additional preview time separately. For a fair comparison, score saved edits against the previous tasks and record newly discovered errors separately. Verify the saved text against the planned edits and compare all changed passages with the PDF. Keep blocked proposals in the report.

Keep the normalized body threshold at 99.5%, for the whole book and for each section. Read `lostWords` for the words behind any loss. For an accepted Python continuation with explicit paired source notices, the guard discounts only the confirmed notices, and reports the count in `printedContinuationPairs`. Inspect raw retention too. Greek spelling hints never change code or the exact PDF match numerator. They require a reviewer to check that definitions and uses agree. A confirmed structural change differs from grouping related review entries.
