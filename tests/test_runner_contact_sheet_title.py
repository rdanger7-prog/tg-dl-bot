"""Contact-sheet title helpers extracted from shipped runner source via AST.

Regression test for Persian film titles rendering reversed on the
screenshot sheet: with libraqm present, Pillow does shaping + bidi
itself, so shape_text must hand it logical-order text untouched.
"""
import ast
import re
import unittest
from pathlib import Path
from types import SimpleNamespace

SRC = Path(__file__).resolve().parent.parent / "runner" / "bot_runner.py"
tree = ast.parse(SRC.read_text(encoding="utf-8"))
fns = [n for n in tree.body if isinstance(n, ast.FunctionDef)
       and n.name in ("load_font", "shape_text", "fit_display_title")]


def load_helpers(raqm=True, existing=()):
    reshaped = []
    ns = {
        "os": SimpleNamespace(path=SimpleNamespace(
            exists=lambda p: p in existing,
            expanduser=lambda p: p.replace("~", "/home/runner", 1),
        )),
        "re": re,
        "features": SimpleNamespace(check=lambda name: raqm and name == "raqm"),
        "arabic_reshaper": SimpleNamespace(
            reshape=lambda s: reshaped.append(s) or f"<reshaped>{s}"),
        "get_display": lambda s: f"<display>{s}",
        "ImageFont": SimpleNamespace(
            truetype=lambda path, size: (path, size),
            load_default=lambda: ("default", None),
        ),
    }
    exec(compile(ast.Module(body=fns, type_ignores=[]), str(SRC), "exec"), ns)
    return ns, reshaped


class FakeDraw:
    """Width = 10px per character, like a monospace font."""

    def textbbox(self, xy, text, font=None):
        return (0, 0, len(text) * 10, 40)


MIXED = "@Janfadaxxx hejabirani - این یک عنوان فارسی است"
PERSIAN = "این یک عنوان فارسی برای فیلم است"
ENGLISH = "@Janfadaxxx someactor - An English Title"


class ShapeTextTests(unittest.TestCase):
    def test_raqm_gets_logical_text_untouched(self):
        ns, reshaped = load_helpers(raqm=True)
        self.assertEqual(ns["shape_text"](MIXED), MIXED)
        self.assertEqual(ns["shape_text"](PERSIAN), PERSIAN)
        self.assertEqual(reshaped, [])  # no pre-shaping -> no double bidi

    def test_without_raqm_falls_back_to_reshaper(self):
        ns, reshaped = load_helpers(raqm=False)
        self.assertEqual(ns["shape_text"](PERSIAN),
                         f"<display><reshaped>{PERSIAN}")
        self.assertEqual(reshaped, [PERSIAN])

    def test_english_never_reshaped(self):
        for raqm in (True, False):
            ns, reshaped = load_helpers(raqm=raqm)
            self.assertEqual(ns["shape_text"](ENGLISH), ENGLISH)
            self.assertEqual(reshaped, [])


class FitTitleTests(unittest.TestCase):
    def test_short_titles_pass_through(self):
        ns, _ = load_helpers(raqm=True)
        for title in (ENGLISH, PERSIAN, MIXED):
            self.assertEqual(
                ns["fit_display_title"](FakeDraw(), title, None, 10000), title)

    def test_long_persian_truncates_logical_end(self):
        ns, _ = load_helpers(raqm=True)
        long_title = "@Janfadaxxx actor - " + "عنوان فارسی خیلی طولانی " * 10
        fitted = ns["fit_display_title"](FakeDraw(), long_title, None, 600)
        # Keeps the logical start (channel + beginning of the Persian
        # title), cuts the logical end, ellipsis last in logical order.
        self.assertTrue(fitted.startswith("@Janfadaxxx actor - عنوان فارسی"))
        # Ellipsis + RLM: without the mark, bidi parks the neutral
        # ellipsis at the visual start of the Persian run.
        self.assertTrue(fitted.endswith("…\u200f"))
        self.assertLessEqual(len(fitted) * 10, 600)

    def test_long_english_truncates_with_plain_ellipsis(self):
        ns, _ = load_helpers(raqm=True)
        fitted = ns["fit_display_title"](
            FakeDraw(), "@Janfadaxxx actor - " + "Very Long Title " * 10,
            None, 600)
        self.assertTrue(fitted.endswith("…"))
        self.assertNotIn("\u200f", fitted)

    def test_empty_title_falls_back(self):
        ns, _ = load_helpers(raqm=True)
        self.assertEqual(
            ns["fit_display_title"](FakeDraw(), "  ", None, 600), "فیلم")


class LoadFontTests(unittest.TestCase):
    def test_workflow_font_dir_is_checked(self):
        # runner.yml downloads Vazirmatn into ~/.fonts
        ns, _ = load_helpers(
            existing={"/home/runner/.fonts/Vazirmatn-Bold.ttf"})
        self.assertEqual(ns["load_font"](38, bold=True),
                         ("/home/runner/.fonts/Vazirmatn-Bold.ttf", 38))

    def test_dejavu_fallback_when_no_vazirmatn(self):
        ns, _ = load_helpers(
            existing={"/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"})
        self.assertEqual(
            ns["load_font"](38, bold=True),
            ("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf", 38))


if __name__ == "__main__":
    unittest.main()
