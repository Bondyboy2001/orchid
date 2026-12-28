import json
from pathlib import Path
import runpy
import tempfile
import unittest
from unittest.mock import patch

benchmark = runpy.run_path(str(Path(__file__).with_name("benchmark-textbooks.py")))


class BookFixtures(unittest.TestCase):
    def test_shared_paths(self):
        cases = benchmark["ROOT"] / "app/src/lib/agent/skills/textbook/book-paths.json"
        for path, expected in json.loads(cases.read_text()).items():
            with self.subTest(path=path):
                self.assertEqual(benchmark["markdown_book_path"](path), expected)

    def test_invalid_sources_fail_before_hashing_or_copying(self):
        for name in ["notes.md", "Books/study.notebook.md", "Books/Study.NOTEBOOK", "work.ipynb", "link.png", "hard.png"]:
            with self.subTest(name=name), tempfile.TemporaryDirectory() as tmp:
                book = Path(tmp)
                source = book / "source"
                (source / "Books").mkdir(parents=True)
                (book / "previous.md").write_text("original")
                (source / "Intro.pdf").write_bytes(b"%PDF")
                target = source / name
                if not name.endswith(".md"):
                    (source / "Books/Intro.md").write_text("# Introduction")
                if name == "link.png":
                    target.symlink_to(book / "previous.md")
                elif name == "hard.png":
                    target.hardlink_to(book / "previous.md")
                else:
                    target.write_text("skip")
                with patch.object(Path, "open", side_effect=AssertionError("opened file")), \
                     patch("shutil.copytree", side_effect=AssertionError("copied file")), \
                     self.assertRaises(ValueError):
                    benchmark["run"](book, {}, book / "output", None)

    def test_chapter_regression_cannot_hide_behind_a_book_total(self):
        old = [
            dict(title="Introduction", line=1, structural=1, findings=[[4, "syntax"]]),
            dict(title="Models", line=20, structural=0, findings=[]),
        ]
        new = [
            dict(title="Introduction", line=1, structural=0, findings=[]),
            dict(title="Models", line=22, structural=1, findings=[[23, "syntax"]]),
        ]
        flags = benchmark["chapter_changes"]({"reference": old, "after": new})
        self.assertEqual([row["title"] for row in flags], ["Models"])
        self.assertEqual(flags[0]["added"], [[23, "syntax"]])
        old[0]["findings"][0][0] = 7
        self.assertFalse(benchmark["chapter_changes"]({"reference": old, "after": old}))

    def test_scoring_counts_only_reviewed_passages(self):
        cases = [
            dict(id="a", before="one", after="fixed"),
            dict(id="b", before="two", after="repair"),
            dict(id="c", before="three", after="lost"),
            dict(id="d", before="four", after="four"),
            dict(id="e", before="five", after="five"),
        ]
        result = benchmark["score_cases"]("fixed\ntwo\nwrong\nfour\nother", cases)
        self.assertEqual(result["counts"], dict(correct=1, missed=1, incorrect=1, preserved=1, unnecessary=1))

    def test_missing_margin_line_requires_matching_surroundings(self):
        case = dict(id="label", before="label", after=None, context="start\n\nend")
        score = benchmark["score_cases"]
        self.assertEqual(score("start\n\nend", [case])["counts"]["correct"], 1)
        self.assertEqual(score("start", [case])["counts"]["incorrect"], 1)
