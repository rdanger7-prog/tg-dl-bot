"""Restart button (شروع مجدد) in runner/bot_runner.py.

Extracts job_keyboard / hb_payload / hook from the real source via
AST (module reads GitHub Actions env at import).
Run: python3 -m unittest tests.test_runner_restart
"""
import ast
import unittest
from pathlib import Path

SRC = Path(__file__).resolve().parent.parent / "runner" / "bot_runner.py"


def load_helpers():
    tree = ast.parse(SRC.read_text(encoding="utf-8"))
    names = {"job_keyboard", "hb_payload", "hook"}
    fns = [n for n in tree.body
           if isinstance(n, ast.FunctionDef) and n.name in names]
    assert {f.name for f in fns} == names
    captured = {}

    class FakeResp:
        ok = True

        def json(self):
            return {"stop": False}

    class FakeRequests:
        @staticmethod
        def post(url, json=None, headers=None, timeout=None):
            captured["url"] = url
            captured["json"] = json
            captured["headers"] = headers
            return FakeResp()

    ns = {
        "JOB_ID": "abc123", "KIND": "tr", "ATTEMPT": 2,
        "JOB_PHASE": "downloading", "PROG": {}, "PROG_ENABLED": True,
        "OUTPUTS_CURRENT": {}, "BASE": "https://worker.example",
        "RUNNER_KEY": "rk", "requests": FakeRequests,
        "_captured": captured,
    }
    exec(compile(ast.Module(body=fns, type_ignores=[]), str(SRC), "exec"), ns)
    return ns


def callbacks(ns):
    rows = ns["job_keyboard"]()["inline_keyboard"]
    return [b["callback_data"] for row in rows for b in row]


class RestartKeyboardTests(unittest.TestCase):
    def setUp(self):
        self.ns = load_helpers()

    def test_restart_and_cancel_while_downloading(self):
        self.assertEqual(callbacks(self.ns),
                         ["restart:abc123", "cancel:abc123"])

    def test_cancel_only_while_processing(self):
        self.ns["JOB_PHASE"] = "processing"
        self.assertEqual(callbacks(self.ns), ["cancel:abc123"])

    def test_cancel_only_when_video_done(self):
        self.ns["PROG"] = {"video": {"state": "done", "pct": 100, "stage": ""}}
        self.assertEqual(callbacks(self.ns), ["cancel:abc123"])

    def test_cancel_only_for_fixout_and_tolink(self):
        for kind in ("fixout", "tolink", "mprobe", "sprobe"):
            self.ns["KIND"] = kind
            self.assertEqual(callbacks(self.ns), ["cancel:abc123"], kind)

    def test_restart_for_all_download_kinds(self):
        for kind in ("tr", "st", "dl", "yt", "tw"):
            self.ns["KIND"] = kind
            self.assertEqual(callbacks(self.ns),
                             ["restart:abc123", "cancel:abc123"], kind)

    def test_hb_payload_carries_phase(self):
        self.assertEqual(self.ns["hb_payload"]("downloading")["phase"],
                         "downloading")
        self.ns["JOB_PHASE"] = "processing"
        self.assertEqual(self.ns["hb_payload"]("uploading")["phase"],
                         "processing")

    def test_hook_carries_attempt_generation(self):
        self.ns["hook"]("/hook/hb", {"status": "downloading"})
        sent = self.ns["_captured"]["json"]
        self.assertEqual(sent["id"], "abc123")
        self.assertEqual(sent["attempt"], 2)
        self.assertEqual(sent["status"], "downloading")


if __name__ == "__main__":
    unittest.main()
