"""Late auto-name in runner/bot_runner.py (Start before NB metadata).

Extracts nb_footer / apply_nb_update / wait_for_auto_name from the
real source via AST (module reads GitHub Actions env at import).
Run: python3 -m unittest tests.test_runner_late_name
"""
import ast
import asyncio
import html
import os
import time
import types
import unittest
from pathlib import Path

SRC = Path(__file__).resolve().parent.parent / "runner" / "bot_runner.py"
AUTO = "@Janfadaxxx Amalia Davis - Bratty Sis.mp4"


def load_helpers():
    tree = ast.parse(SRC.read_text(encoding="utf-8"))
    names = {"nb_footer", "apply_nb_update", "wait_for_auto_name"}
    fns = [n for n in tree.body
           if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))
           and n.name in names]
    assert {f.name for f in fns} == names
    ns = {"html": html, "os": os, "time": time, "asyncio": asyncio,
          "JOB_REF": None, "PROG_TITLE": "", "PROG_FOOTER": "",
          "hook_hb": lambda status: {}, "prog_set": lambda *a, **k: None,
          "prog_edit": lambda *a, **k: None}
    exec(compile(ast.Module(body=fns, type_ignores=[]), str(SRC), "exec"), ns)
    return ns


class LateNameTests(unittest.TestCase):
    def setUp(self):
        self.ns = load_helpers()
        self.job = {"nb_url": "https://www.naughtyblog.me/1/x.html",
                    "meta_status": "extracting", "meta_error": "",
                    "name_source": "auto", "custom_name": "",
                    "title": "BrattySis 26 12 18 Amalia Davis"}
        self.ns["JOB_REF"] = self.job

    def test_footer_exact_phrase_while_extracting(self):
        self.assertEqual(
            self.ns["nb_footer"](self.job),
            "🔎 شروع شد؛ اسم خودکار وقتی اطلاعات رسید روی فایل می‌نشیند.")

    def test_apply_nb_update_sets_auto_name(self):
        changed = self.ns["apply_nb_update"]({"nb": {
            "meta_status": "ok", "meta_error": "", "name_source": "auto",
            "custom_name": AUTO, "title": "Amalia Davis - Bratty Sis"}})
        self.assertTrue(changed)
        self.assertEqual(self.job["custom_name"], AUTO)
        self.assertEqual(self.ns["PROG_TITLE"],
                         "@Janfadaxxx Amalia Davis - Bratty Sis")
        self.assertIn("اسم خودکار روی فایل نشست", self.ns["PROG_FOOTER"])

    def test_apply_nb_update_manual_name_wins(self):
        self.job.update(name_source="manual", custom_name="اسم دستی من.mp4")
        changed = self.ns["apply_nb_update"]({"nb": {
            "meta_status": "ok", "name_source": "manual",
            "custom_name": AUTO, "title": "X"}})
        self.assertFalse(changed)
        self.assertEqual(self.job["custom_name"], "اسم دستی من.mp4")

    def test_footer_failure_default_name_diagnostic(self):
        self.job.update(meta_status="failed", meta_error="کپچا 403")
        foot = self.ns["nb_footer"](self.job)
        self.assertIn("اسم پیش‌فرض ماند", foot)
        self.assertIn("کپچا 403", foot)

    def test_wait_gate_polls_until_name_lands(self):
        calls = []

        def hook_hb(status):
            calls.append(status)
            if len(calls) >= 2:  # metadata lands on 2nd poll
                self.job.update(meta_status="ok", custom_name=AUTO)
            return {}

        self.ns["hook_hb"] = hook_hb
        self.ns["asyncio"] = types.SimpleNamespace(
            sleep=lambda s: asyncio.sleep(0))
        ok = asyncio.run(self.ns["wait_for_auto_name"](self.job, timeout=60))
        self.assertTrue(ok)
        self.assertEqual(self.job["custom_name"], AUTO)
        self.assertGreaterEqual(len(calls), 2)

    def test_wait_gate_manual_never_waits(self):
        self.job.update(name_source="manual", custom_name="اسم دستی من.mp4")
        self.ns["hook_hb"] = lambda status: self.fail("must not poll")
        ok = asyncio.run(self.ns["wait_for_auto_name"](self.job, timeout=60))
        self.assertTrue(ok)

    def test_wait_gate_failure_returns_false(self):
        def hook_hb(status):
            self.job.update(meta_status="failed", meta_error="کپچا")
            return {}

        self.ns["hook_hb"] = hook_hb
        self.ns["asyncio"] = types.SimpleNamespace(
            sleep=lambda s: asyncio.sleep(0))
        ok = asyncio.run(self.ns["wait_for_auto_name"](self.job, timeout=60))
        self.assertFalse(ok)
        self.assertEqual(self.job["custom_name"], "")


if __name__ == "__main__":
    unittest.main()
