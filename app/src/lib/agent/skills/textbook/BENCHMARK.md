# Textbook Benchmarking Rules

## Modes
- **One-shot:** Audit before and after one mechanical write attempt on a fresh copy. No manual edits.
- **End-to-end:** Full cleanup on isolated copies. Keep raw, automatic, and final revisions; log every preview, refusal, and save.

## Isolation & Integrity
- Separate originals, working copies, and the live vault. Never call `open_in_orchid` on benchmark copies.
- Require byte-identical raw exports and matching relative assets; report missing inputs.
- No preprocessing, cleaned substitutes, hand edits, or retries on failed copies (convert only as a separate explicit task).
- Separate dev and unseen books. Use every page; count refusals in the denominator and never replace failures.
- For blind tests freeze titles, source hashes, runner, options, skill, and sample positions before inspecting outputs; never enable `bullet_paragraphs: true` unless locked in options.

## Scoring & Reporting
- Report inputs, outputs, options, retention (`bodyRetention`, `rawRetention`, `finalRawRetention`, and harness `finalBodyRetention`), repeatability (`stable`), and image preservation (`imagesPreserved`).
- Score before, after, and reference outputs with the same auditor; separate inherited defects, repaired locations, new warnings/errors, and reclassified findings (queue reduction alone is not accuracy).
- Report `maths` (`total`, `matching`, `differences`, `unread`, `inlineUnread`), `code` (`lines`, `matching`, `differences`, `unread`), `tables` (`total`, `cells`, `matching`, `differences`, `unread`, `unplaced`), `pdf.scannedPages`, and listing stats (exact, wrapped, probable-margin, unmatched; `listingCompared`, `listingExact`, `listingMathDelimiters`, `listingDifferences`, `protectedNumbers`). Mark zero-comparison rows unverified.
