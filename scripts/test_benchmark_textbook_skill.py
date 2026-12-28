import importlib.util
from pathlib import Path
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location(
    "benchmark_textbook_skill", ROOT / "scripts/benchmark-textbook-skill.py"
)
MOD = importlib.util.module_from_spec(SPEC)
assert SPEC and SPEC.loader
SPEC.loader.exec_module(MOD)


class BenchmarkTextbookSkillTests(unittest.TestCase):
    def test_check_links_detects_bounds_and_unencoded_spaces(self) -> None:
        reply = (
            "- [L10](Books/My%20Book.md#L10) · [p. 2](Books/.pdf/My%20Book.pdf#page=2)\n"
            "- [L999](Books/My%20Book.md#L999) · [p. 9](Books/.pdf/My%20Book.pdf#page=9)\n"
            "- [L5](Books/My Book.md#L5)\n"
        )
        res = MOD.check_links(reply, total_lines=50, total_pages=3)
        self.assertEqual(res["lineLinks"], 2)
        self.assertEqual(res["validLineLinks"], 1)
        self.assertEqual(res["pageLinks"], 2)
        self.assertEqual(res["validPageLinks"], 1)
        self.assertEqual(res["unencodedSpaceLinks"], 1)

    def test_score_synthetic_checks_negative_controls_and_fixes(self) -> None:
        raw = MOD.score_synthetic(MOD.SYNTHETIC_MARKDOWN, MOD.SYNTHETIC_CHECKS)
        self.assertEqual(raw["counts"]["preserved"], 3)
        self.assertEqual(raw["counts"]["unnecessary"], 0)
        self.assertEqual(raw["counts"]["correct"], 0)

        # Mutating the printed source typo fails the negative control.
        broken = MOD.SYNTHETIC_MARKDOWN.replace("stabel", "stable")
        bad = MOD.score_synthetic(broken, MOD.SYNTHETIC_CHECKS)
        self.assertEqual(bad["counts"]["unnecessary"], 1)

    def test_synthetic_fixture_builds_valid_png_and_decoy(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            vault = MOD.build_synthetic_fixture(Path(tmp))
            self.assertTrue((vault / MOD.SYNTHETIC_NOTE_REL).is_file())
            self.assertTrue((vault / MOD.SYNTHETIC_PDF_REL).is_file())
            self.assertTrue((vault / MOD.SYNTHETIC_IMG_REL).read_bytes().startswith(b"\x89PNG\r\n\x1a\n"))
            self.assertTrue((vault / MOD.SYNTHETIC_DECOY_REL).is_file())

    def test_math_and_code_fixtures_compile_with_typst(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            math_vault = MOD.build_synthetic_math_fixture(root / "math")
            self.assertTrue((math_vault / MOD.SYNTHETIC_MATH_NOTE_REL).is_file())
            self.assertTrue((math_vault / MOD.SYNTHETIC_MATH_PDF_REL).is_file())
            code_vault = MOD.build_synthetic_code_fixture(root / "code")
            self.assertTrue((code_vault / MOD.SYNTHETIC_CODE_NOTE_REL).is_file())
            self.assertTrue((code_vault / MOD.SYNTHETIC_CODE_PDF_REL).is_file())

    def test_load_skill_body_keeps_repair_for_join_and_convert(self) -> None:
        body = MOD.load_skill_body_for_arm(
            "optimized",
            "/textbook review chapter 2 and join split code blocks",
            "BASE",
            "BENCH",
            "CORE",
            "REPAIR",
            "BENCH",
        )
        self.assertIn("REPAIR", body)


if __name__ == "__main__":
    unittest.main()
