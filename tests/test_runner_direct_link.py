"""Unit tests for send_direct_link_message in runner/bot_runner.py.

The runner module reads GitHub Actions env at import time, so the
function under test is extracted from the real source via AST and
exec'd with stub dependencies -- this tests the shipped code, not a
copy. Run: python3 -m unittest tests.test_runner_direct_link
(or: python3 tests/test_runner_direct_link.py)
"""
import ast
import unittest
from pathlib import Path

SRC = Path(__file__).resolve().parent.parent / "runner" / "bot_runner.py"


def load_helper():
    tree = ast.parse(SRC.read_text(encoding="utf-8"))
    fn = next(n for n in tree.body
              if isinstance(n, ast.FunctionDef) and n.name == "send_direct_link_message")
    ns = {"BOT_TOKEN": "test-token", "requests": None, "time": None}
    exec(compile(ast.Module(body=[fn], type_ignores=[]), str(SRC), "exec"), ns)
    return ns["send_direct_link_message"]


send_direct_link_message = load_helper()
LINK = "https://dl.example/dl/4102444800/sig/mfid/path/film.mp4"


class FakeResp:
    def __init__(self, data, status_code=200):
        self._data = data
        self.status_code = status_code

    def json(self):
        return self._data


class DirectLinkMessageTests(unittest.TestCase):
    def run_helper(self, responses):
        calls, sleeps = [], []

        def post(url, json=None, timeout=None):
            calls.append({"url": url, "json": json, "timeout": timeout})
            r = responses[min(len(calls) - 1, len(responses) - 1)]
            if isinstance(r, Exception):
                raise r
            return r

        mid, err = send_direct_link_message(
            777, "text <code>" + LINK + "</code>", LINK,
            post=post, sleep=sleeps.append)
        return mid, err, calls, sleeps

    def test_ok_first_try(self):
        mid, err, calls, sleeps = self.run_helper(
            [FakeResp({"ok": True, "result": {"message_id": 900}})])
        self.assertEqual((mid, err), (900, None))
        self.assertEqual(len(calls), 1)
        self.assertEqual(sleeps, [])
        payload = calls[0]["json"]
        self.assertEqual(payload["chat_id"], 777)
        self.assertTrue(payload["link_preview_options"]["is_disabled"])
        btn = payload["reply_markup"]["inline_keyboard"][0][0]
        self.assertEqual(btn, {"text": "⬇️ دانلود مستقیم", "url": LINK})

    def test_ok_false_is_not_swallowed_retries_then_succeeds(self):
        mid, err, calls, sleeps = self.run_helper([
            FakeResp({"ok": False, "description": "Bad Request: chat not found"}),
            FakeResp({"ok": True, "result": {"message_id": 901}}),
        ])
        self.assertEqual((mid, err), (901, None))
        self.assertEqual(len(calls), 2)
        self.assertEqual(len(sleeps), 1)

    def test_final_failure_returns_error_after_3_attempts(self):
        mid, err, calls, sleeps = self.run_helper([
            FakeResp({"ok": False, "description": "Bad Request: message is too long"}),
        ])
        self.assertIsNone(mid)
        self.assertEqual(err, "Bad Request: message is too long")
        self.assertEqual(len(calls), 3)
        self.assertEqual(len(sleeps), 2)

    def test_network_exception_retried_and_reported(self):
        mid, err, calls, _ = self.run_helper([ConnectionError("boom")])
        self.assertIsNone(mid)
        self.assertIn("ConnectionError", err)
        self.assertIn("boom", err)
        self.assertEqual(len(calls), 3)

    def test_retry_after_honored(self):
        mid, err, calls, sleeps = self.run_helper([
            FakeResp({"ok": False, "description": "Too Many Requests",
                      "parameters": {"retry_after": 7}}),
            FakeResp({"ok": True, "result": {"message_id": 902}}),
        ])
        self.assertEqual((mid, err), (902, None))
        self.assertIn(7, sleeps)




# ---- run_fixout: rebuild one output from stored file_id, no torrent ----
import asyncio
import html as html_mod
import tempfile
import time as time_mod
from pathlib import Path as _Path


def load_fixout(tmp):
    tree = ast.parse(SRC.read_text(encoding="utf-8"))
    fn = next(n for n in tree.body
              if isinstance(n, ast.AsyncFunctionDef) and n.name == "run_fixout")
    calls = {"download_media": [], "make_download_link": []}

    class FakeMsg:
        id = 555
        class photo:
            file_id = "SFID2"
        class video:
            file_id = "TFID2"

    class FakeClient:
        def __init__(self, *a, **kw):
            pass
        async def start(self):
            pass
        async def stop(self):
            pass
        async def download_media(self, fid, file_name=None, progress=None):
            calls["download_media"].append(fid)
            _Path(file_name).write_bytes(b"film-bytes")
            return file_name
        async def send_photo(self, **kw):
            return FakeMsg()
        async def send_video(self, **kw):
            return FakeMsg()

    def fake_make_download_link(job, fpath, store, hours, diagnostics=None):
        calls["make_download_link"].append(str(fpath))
        return {"direct_url": "https://dl.example/x.mp4",
                "direct_msg_id": 556, "direct_msg_error": None}

    def fake_sheet(fpath, info, name):
        sheet = _Path(tmp) / "sheet.jpg"
        sheet.write_bytes(b"jpg")
        return sheet, None

    ns = {
        "Client": FakeClient, "API_ID": 1, "API_HASH": "h", "BOT_TOKEN": "t",
        "WORK": _Path(tmp), "VIDEO_EXT": {".mp4", ".mkv"}, "Path": _Path,
        "html": html_mod, "time": time_mod,
        "send_stage": lambda job, text: None,
        "hook": lambda path, body: True,
        "probe_video": lambda p: {"duration": 60.0, "width": 1280, "height": 720},
        "fmt_ts": lambda s: "01:00", "human_size": lambda n: "1 MB",
        "make_contact_sheet": fake_sheet,
        "make_teaser": lambda p, info: None,
        "make_download_link": fake_make_download_link,
    }
    exec(compile(ast.Module(body=[fn], type_ignores=[]), str(SRC), "exec"), ns)
    return ns["run_fixout"], calls


class FixoutTests(unittest.TestCase):
    def test_direct_rebuild_from_file_id_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            run_fixout, calls = load_fixout(tmp)
            out = asyncio.run(run_fixout(
                {"chat_id": 777, "msg_id": 1, "fix_key": "direct",
                 "video_file_id": "VFID", "title": "Film"},
                store_chat="-100999", link_hours=0))
            self.assertEqual(calls["download_media"], ["VFID"])
            self.assertEqual(out["direct_url"], "https://dl.example/x.mp4")
            self.assertEqual(out["direct_msg_id"], 556)
            self.assertEqual(out["fix_key"], "direct")

    def test_screenshot_rebuild_from_file_id_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            run_fixout, calls = load_fixout(tmp)
            out = asyncio.run(run_fixout(
                {"chat_id": 777, "msg_id": 1, "fix_key": "screenshot",
                 "video_file_id": "VFID", "title": "Film"}))
            self.assertEqual(calls["download_media"], ["VFID"])
            self.assertEqual(out["screenshot_msg_id"], 555)
            self.assertEqual(out["screenshot_file_id"], "SFID2")

    def test_bad_key_or_missing_file_id_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            run_fixout, calls = load_fixout(tmp)
            with self.assertRaises(RuntimeError):
                asyncio.run(run_fixout({"chat_id": 1, "fix_key": "video",
                                        "video_file_id": "VFID"}))
            with self.assertRaises(RuntimeError):
                asyncio.run(run_fixout({"chat_id": 1, "fix_key": "direct",
                                        "video_file_id": ""}))
            self.assertEqual(calls["download_media"], [])


if __name__ == "__main__":
    unittest.main()
