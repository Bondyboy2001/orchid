"""Run private textbook fixtures once each, leaving inputs and baselines untouched."""

import argparse
from collections import Counter
from difflib import SequenceMatcher
import hashlib
import json
import os
import re
from pathlib import Path
import shutil
import subprocess
import time

ROOT = Path(__file__).resolve().parents[1]
_IMAGE_TAG_RE = re.compile(r"""<img\b(?:[^'">]|"[^"]*"|'[^']*')*>""", re.I)


def notebook_path(path):
    name = str(path).lower()
    return ".notebook" in name or ".ipynb" in name


def markdown_book_path(rel):
    name = rel.lower()
    parts = name.split("/")
    return (
        not notebook_path(name)
        and "\\" not in name and "\0" not in name
        and all(part not in ("", ".", "..") for part in parts)
        and name.endswith(".md") and parts[-1] != ".md"
        and (name.endswith((".book.md", ".textbook.md")) or bool({"books", "textbooks"}.intersection(parts)))
    )


def check_path(path):
    if notebook_path(path) or path.is_symlink():
        raise ValueError(f"Notebook or link excluded from textbook fixtures: {path}")
    if notebook_path(path.resolve()) or (path.is_file() and path.stat().st_nlink != 1):
        raise ValueError(f"Unsafe textbook fixture path: {path}")


def digest(path):
    check_path(path)
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def inventory(folder):
    return {
        str(f.relative_to(folder)): digest(f)
        for f in sorted(folder.rglob("*"))
        if f.is_file()
    }


def harness():
    command = [
        "cargo",
        "test",
        "--release",
        "-p",
        "orchid-app",
        "--lib",
        "--no-run",
        "--message-format=json",
    ]
    messages = subprocess.check_output(command, cwd=ROOT, text=True)
    for line in messages.splitlines():
        item = json.loads(line)
        if item.get("executable") and item["target"]["name"] == "orchid_app":
            return Path(item["executable"])
    raise RuntimeError("No Orchid test executable")


def fixture(directory):
    source = directory / "source"
    check_path(directory)
    check_path(source)
    items = sorted(source.rglob("*"))
    for item in items:
        check_path(item)
    files = [item for item in items if item.is_file()]
    notes = [item for item in files if item.name.lower().endswith(".md")]
    if len(notes) != 1 or not markdown_book_path(notes[0].relative_to(source).as_posix()):
        raise ValueError(f"{source} requires one Markdown book under Books/ or Textbooks/ or named *.book.md or *.textbook.md")
    note = notes[0]
    (pdf,) = (item for item in files if item.suffix.lower() == ".pdf")
    (baseline,) = (item for item in directory.iterdir() if item.suffix.lower() == ".md" and item.is_file())
    return dict(
        note=str(note.relative_to(source)),
        pdf=str(pdf.relative_to(source)),
        baseline=baseline.name,
        sha256=digest(baseline),
        files={str(item.relative_to(source)): digest(item) for item in files},
    )


def metrics(audit, report):
    s = audit["structure"]
    q = report["stats"]
    return dict(
        renderErrors=len(report["math"]["errors"]),
        syntaxErrors=q["syntaxErrors"],
        barePrompts=q["barePrompts"],
        untagged=s["untaggedCodeBlockCount"],
        brokenImages=len(audit["figures"]["brokenImages"]),
        brokenReferences=sum(
            len(audit["crossRefs"][k])
            for k in ("brokenFigureRefs", "brokenTableRefs", "brokenEqMentions")
        ),
        readingOrder=len(s["readingOrder"]),
        captionFlags=len(s["captionIssues"]),
        footnoteFlags=len(s["footnoteIssues"]),
        nativeFlags=len(report["native"]["review"]),
        htmlTables=len(s["htmlTables"]),
        detachedFootnotes=len(s.get("detachedFootnotes", [])),
        pdfUnmatched=q.get("unmatched", q["compared"] - q["matched"]),
        probableMargin=q.get("probableMargin", 0),
        withheld=q.get("withheld", 0),
    )


def chapter_changes(chapters):
    def indexed(rows):
        seen = Counter()
        for row in rows:
            name = " ".join(row["title"].casefold().split())
            seen[name] += 1
            yield (name, seen[name]), row

    previous = dict(indexed(chapters["reference"]))
    changes = []
    for key, row in indexed(chapters["after"]):
        old = previous.pop(key, None)
        if old is None:
            changes.append(dict(title=row["title"], line=row["line"], status="new chapter"))
            continue
        remaining = Counter(message for _, message in old["findings"])
        added = []
        for line, message in row["findings"]:
            if remaining[message]:
                remaining[message] -= 1
            else:
                added.append([line, message])
        delta = row["structural"] - old["structural"]
        if added or delta > 0:
            changes.append(dict(title=row["title"], line=row["line"], added=added, structuralDelta=delta))
    for row in previous.values():
        changes.append(dict(title=row["title"], status="missing chapter"))
    return changes


def score_cases(text, cases):
    """Score exact, independently reviewed excerpts. Never infer correctness from fewer warnings."""
    counts = Counter(correct=0, incorrect=0, missed=0, preserved=0, unnecessary=0)
    rows = []
    lines = Counter(text.splitlines())
    for case in cases:
        old, expected = case["before"], case["after"]
        if old == expected:
            outcome = "preserved" if lines[old] == 1 else "unnecessary"
        elif lines[old]:
            outcome = "missed" if not expected or not lines[expected] else "incorrect"
        elif expected is None:
            # A removed line counts only if the surrounding context survived.
            outcome = "correct" if case["context"] in text else "incorrect"
        else:
            outcome = "correct" if lines[expected] == 1 else "incorrect"
        counts[outcome] += 1
        rows.append(dict(case=case["id"], outcome=outcome))
    return dict(counts=dict(counts), cases=rows)


def repair_log(original, result, quality):
    changes = []
    before = original.splitlines(keepends=True)
    after = result.splitlines(keepends=True)
    report = quality["repairs"]
    confirmed = [row for row in report.get("repairs", []) if row["confidence"] != "review"]
    confirmed += [dict(before=a, after=b, page=p, reason="PDF-backed code correction",
                       confidence="source-confirmed") for a, b, p in report.get("evidence", [])]
    for row in report.get("fontEvidence", []):
        confirmed.append(dict(row, before=row["formula"],
                              after=row["formula"].replace(row["before"], row["after"], 1)))
    for op, a, b, c, d in SequenceMatcher(None, before, after).get_opcodes():
        if op == "equal":
            continue
        old, new = "".join(before[a:b]), "".join(after[c:d])
        evidence = [entry for entry in confirmed
                    if entry["before"] and entry["before"] in old
                    and (not entry["after"] or entry["after"] in new)]
        exact = next((e for e in evidence if e["before"] == old.rstrip("\n")
                      and e["after"] == new.rstrip("\n")), None)
        if exact:
            reason = exact["reason"]
        elif old.split() == new.split():
            reason = "Normalize whitespace"
        elif "[!figure]" in new or "[!table]" in new:
            reason = "Group or move captioned material"
        elif "[^" in new:
            reason = "Normalize footnotes and surrounding text"
        elif new.lstrip().startswith("#"):
            reason = "Normalize heading or section"
        elif chr(96)*3 in new or chr(96)*3 in old:
            reason = "Classify or repair code and surrounding text"
        else:
            reason = "Markdown cleanup, combined changes or moved passage"
        changes.append(dict(originalLine=a+1, resultLine=c+1, before=old, after=new,
                            reason=reason, page=exact["page"] if exact else None,
                            confidence="source-confirmed" if exact else
                            "deterministic" if old.split() == new.split() else "review",
                            evidence=evidence))
    return dict(changes=changes, sourceDecisions=confirmed,
                review=[r for r in report.get("repairs", []) if r["confidence"] == "review"])


def run(book, expected, folder, binary, checks=None):
    if fixture(book) != expected:
        raise ValueError(f"Fixture changed: {book}")
    folder.mkdir()
    fresh = folder / "input"
    shutil.copytree(book / "source", fresh)
    if inventory(fresh) != expected["files"]:
        raise ValueError("Copy verification failed")
    output = folder / "result"
    note = Path(expected["note"])
    baseline = book / expected["baseline"]
    env = {k: v for k, v in os.environ.items() if not k.startswith("ORCHID_BENCH_")}
    settings = dict(
        VAULT=fresh, NOTE=note, PDF=expected["pdf"], OUTPUT=output, PREVIOUS=baseline
    )
    env.update({"ORCHID_BENCH_" + k: str(v) for k, v in settings.items()})
    start = time.monotonic()
    with (folder / "benchmark.log").open("x") as log:
        result = subprocess.run(
            [binary, "benchmark_real_vault_book", "--ignored", "--nocapture"],
            cwd=ROOT / "app",
            env=env,
            stdout=log,
            stderr=log,
        )
    if inventory(fresh) != expected["files"] or fixture(book) != expected:
        raise ValueError("A fixture was modified")
    if not (output / "quality.json").exists():
        raise RuntimeError(f"Benchmark did not produce a report. See {folder / 'benchmark.log'}")

    def read(name):
        return json.loads((output / (name + ".json")).read_text())

    quality = read("quality")
    for stage in ("before", "after", "reference"):
        report = quality[stage]
        if not report.get("pdfAvailable") or report.get("unavailable") or report["math"].get("unavailable"):
            raise RuntimeError(f"Incomplete PDF, syntax or render checks for {stage} in {book}")
    stats = {
        key: metrics(read(audit), quality[key])
        for key, audit in [
            ("before", "before"),
            ("after", "after"),
            ("reference", "previous"),
        ]
    }
    artifact = folder / "book"
    shutil.copytree(fresh, artifact, ignore=shutil.ignore_patterns("*.[mM][dD]"))
    shutil.copyfile(output / note.name, artifact / note)
    text = (artifact / note).read_text()
    original = (fresh / note).read_text()
    tags = _IMAGE_TAG_RE.findall(original)
    if tags != _IMAGE_TAG_RE.findall(text):
        raise ValueError("Embedded HTML image tags changed")
    log = repair_log(original, text, quality)
    (output / "repair-log.json").write_text(json.dumps(log, indent=2, ensure_ascii=False))
    baseline_bytes = baseline.read_bytes()
    scored = None
    if checks:
        if checks["input"] != expected["files"][str(note)] or checks["pdf"] != expected["files"][expected["pdf"]]:
            raise ValueError("Review cases do not match the pinned export and PDF")
        scored = {name: score_cases(content, checks["cases"]) for name,content in
                  [("reference",baseline_bytes.decode()),("after",text)]}
        (output / "case-results.json").write_text(json.dumps(scored,indent=2))
    regressions = {
        k: n - stats["reference"][k]
        for k, n in stats["after"].items()
        if n > stats["reference"][k]
    }
    return dict(
        input=expected["files"][str(note)],
        reviewedCases={k:v["counts"] for k,v in scored.items()} if scored else None,
        output=digest(artifact / note),
        previous=expected["sha256"],
        seconds=round(time.monotonic() - start, 2),
        manualEdits=0,
        returnCode=result.returncode,
        changed=(artifact / note).read_bytes() != baseline_bytes,
        increasedFlags=regressions,
        chapterWarnings=chapter_changes(quality["chapters"]),
        pdf=expected["files"][expected["pdf"]],
        pdfCodeLines={key: [quality[key]["stats"][name] for name in ("matched", "compared")] for key in stats},
        pdfLayout={key: {name: quality[key]["stats"].get(name, 0)
                         for name in ("exact", "wrapped", "probableMargin", "unmatched")}
                   for key in stats},
        preservation=quality["repairs"]["preservation"],
        finalBodyRetention=quality.get("finalBodyRetention", quality["bodyRetention"]),
        removedOutputs=len(quality["repairs"].get("removedOutputs", [])),
        queued=quality["after"].get("queued"),
        fixMs=quality.get("fixMs"),
        pdfFontDataAvailable=quality.get("pdfFontDataAvailable"),
        imageCount=quality.get("imageCount"),
        htmlImageTags=len(tags),
        cachedSections=quality["after"]["native"]["reusedSections"],
        cachedFormulas=quality["after"]["math"]["reused"],
        **{
            k: quality[k]
            for k in ("bodyRetention", "rawRetention", "stable", "imagesPreserved")
        },
        **stats,
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("library", type=Path)
    parser.add_argument("run", type=Path, nargs="?")
    parser.add_argument(
        "--register",
        help="Register one Markdown book in source/Books/ or source/Textbooks/ or named *.book.md or *.textbook.md, plus a PDF and one baseline Markdown file",
    )
    parser.add_argument("--only", help="Run one registered book by its identifier")
    parser.add_argument("--binary", type=Path)
    parser.add_argument("--checks", type=Path, help="Digest-bound, independently reviewed cases, used only for scoring")
    args = parser.parse_args()
    check_path(args.library)
    library = args.library.resolve()
    manifest = library / "manifest.json"
    check_path(manifest)
    entries = json.loads(manifest.read_text()) if manifest.exists() else {}
    if args.only:
        if args.register or args.only not in entries:
            parser.error("--only requires a registered book and cannot be combined with --register")
        entries = {args.only: entries[args.only]}
    if args.register:
        key = args.register
        if key in entries or not key.isidentifier():
            parser.error("Expected a new book identifier")
        entries[key] = fixture(library / key)
        manifest.write_text(json.dumps(entries, indent=2) + "\n")
        return
    if not entries or not args.run:
        parser.error("A populated library and a new run path are required")
    check_path(args.run)
    folder = args.run.resolve()
    if folder.is_relative_to(library):
        parser.error("Keep outputs outside the library")
    folder.mkdir(parents=True, exist_ok=False)
    binary = args.binary.resolve() if args.binary else harness()
    checks = {}
    if args.checks:
        check_path(args.checks)
        checks = json.loads(args.checks.read_text())
        if not set(entries).issubset(checks):
            parser.error("Each selected book needs reviewed cases")
    results = {}
    for key, entry in entries.items():
        if not key.isidentifier():
            parser.error("Invalid book identifier")
        results[key] = run(library / key, entry, folder / key, binary, checks.get(key))
        (folder / "summary.json").write_text(json.dumps(results, indent=2) + "\n")
        print(key, results[key]["increasedFlags"], flush=True)
    if any(
        r["returnCode"]
        or (r["reviewedCases"] and any(r["reviewedCases"]["after"][k] for k in ("incorrect","unnecessary","missed")))
        or r["increasedFlags"]
        or r["chapterWarnings"]
        or not r["stable"]
        or not r["imagesPreserved"]
        for r in results.values()
    ):
        raise SystemExit("Review benchmark increases or failed checks in summary.json")


if __name__ == "__main__":
    main()
