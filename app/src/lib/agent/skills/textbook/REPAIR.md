## Manual Repair Protocol

**Never mix code retags, split code joins, and ordinary text edits in one batch.** Combine overlapping edits; batch ≤20 disjoint PDF-confirmed edits. Leave uncertain or oversized changes unresolved.

1. **Preview:** `repair_textbook_passages(path, revision, plan, verification, edits, dry_run: true)`. Provide scope in `plan` and PDF evidence + post-write check in `verification`. Each edit requires 1-based `line`, unique nonblank `before` starting on that line, distinct nonblank `after` (each ≤4096 UTF-8 bytes), 1-based physical `page`, and `reason`. Anchor deletions or repeated text with unchanged context.
2. **Check:** Verify returned PDF, `verified` count, and `preservation`. On refusal, log the reason, stop the batch, and re-audit; if one item in a multi-edit batch failed, isolate/drop that edit instead of abandoning unrelated confirmed edits. Replan only with new evidence.
3. **Save:** Identical inputs with `dry_run: false` and `preview_id` from `previewId`; require `readBack: true`. Any change to revision, PDF, edits, plan, or verification needs a fresh preview.
4. **Re-audit after every saved batch** that shifts lines and before closing (zero `lineDelta` can hide offsetting shifts). Chain batches via `newRevision` only when every edit preserves line counts and anchors still match. Verify each saved edit against its PDF page.

## Specialized Recipes

| Recipe | Rule |
| --- | --- |
| **Missing graphics** | Confirm omission with `extract_pdf_figure(preview_only: true)`, save a loose padded normalized `crop` (titles/axes/legends/panels), inspect the PNG, then insert `markdown` in place of `[Paste Figure N here]` (or under `# Figures` when grouped). Keep plain `[Paste Figure N here]` if unavailable. Only *adding* verified `.attachments/` images is allowed (never edit/delete existing ones or add images in retag/join batches). |
| **Lost passages** | Insert in one edit whose `after` starts or ends with unchanged `before`, outside any listing. Only this recipe may add whole fenced blocks; all other edits must preserve existing fences. |
| **Algorithm callouts** | Convert OCR'd algorithm tables under `Algorithm` headings and pseudocode blocks (brace-delimited `Repeat`/`Loop`/`While`/`For ... { ... }` or indented numbered pseudocode with `Input:`/`Output:`/`Require:`/`Ensure:`) to `> [!algorithm]` callouts using rendered PDF evidence for indentation/weight. |
| **Code retagging** | Separate source-confirmed batch matching whole opening ```` ``` ```` lines (no `~~~`; nonempty body). Accepts parsed languages (including fragments) plus `text`, `console`, `json`, `yaml`, `toml`, `html`, `css`, `diff`, `pseudocode`, etc. (rejection errors list accepted tags). |
| **Split code continuations** | Verify both PDF pages; submit a single-edit batch (`edits.len() == 1`) starting on the first opening fence line (no surrounding prose) replacing both complete adjacent same-language fences across whitespace or a printed continuation notice (e.g. `(continues on next page)\n\n(continued from previous page)` or `(continued)`), preserving lines/blanks in order, adjusting leading indent only, without introducing syntax errors (and strictly reducing Python syntax errors). |
