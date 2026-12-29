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

    async def fake_make_download_link(app, job, fpath, store, hours, diagnostics=None, on_progress=None):
        calls["make_download_link"].append(str(fpath))
        return {"direct_url": "https://dl.example/x.mp4",
                "direct_msg_id": 556, "direct_msg_error": None}

    def fake_sheet(fpath, info, name, on_progress=None):
        sheet = _Path(tmp) / "sheet.jpg"
        sheet.write_bytes(b"jpg")
        return sheet, None

    ns = {
        "Client": FakeClient, "API_ID": 1, "API_HASH": "h", "BOT_TOKEN": "t",
        "WORK": _Path(tmp), "VIDEO_EXT": {".mp4", ".mkv"}, "Path": _Path,
        "html": html_mod, "time": time_mod,
        "send_stage": lambda job, text, **kw: None,
        "prog_set": lambda *a, **kw: None,
        "prog_done": lambda *a, **kw: None,
        "OUTPUTS_CURRENT": {},
        "hook": lambda path, body: True,
        "probe_video": lambda p: {"duration": 60.0, "width": 1280, "height": 720},
        "fmt_ts": lambda s: "01:00", "human_size": lambda n: "1 MB",
        "make_contact_sheet": fake_sheet,
        "make_teaser": lambda p, info: None,
        "direct_via_client": fake_make_download_link,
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




# ---- 4-line progress rendering + real-percentage hooks ----
import html as _html
import json as _json
import math as _math
import tempfile as _tempfile
import urllib.parse as _urlparse
from concurrent.futures import ThreadPoolExecutor as _TPE


def load_prog():
    tree = ast.parse(SRC.read_text(encoding="utf-8"))
    wanted = {"_prog_waiting", "prog_reset", "prog_bar", "nb_footer",
              "render_progress_text", "parse_ffmpeg_progress"}
    nodes = []
    for n in tree.body:
        if isinstance(n, ast.Assign) and getattr(n.targets[0], "id", "") == "PROG_DEFS":
            nodes.append(n)
        elif isinstance(n, ast.FunctionDef) and n.name in wanted:
            nodes.append(n)
    ns = {"html": _html, "KIND": "tr", "PROG": {}, "PROG_ENABLED": False,
          "PROG_TITLE": "", "PROG_DETAIL": "", "OUTPUTS_CURRENT": {},
          "PROG_FOOTER": "", "JOB_REF": None}
    exec(compile(ast.Module(body=nodes, type_ignores=[]), str(SRC), "exec"), ns)
    return ns


class ProgressRenderTests(unittest.TestCase):
    def test_four_lines_all_states(self):
        ns = load_prog()
        state = ns["prog_reset"]({"kind": "tr", "title": "Film"})
        text = ns["render_progress_text"](state, "Film", header="🕒 <b>در صف انتظار...</b>")
        self.assertIn("📸 اسکرین‌شات: ⏳ در انتظار <code>[░░░░░░░░░░░░] 0%</code>", text)
        self.assertIn("🎞 تیزر: ⏳ در انتظار", text)
        self.assertIn("🎬 فیلم: ⏳ در انتظار", text)
        self.assertIn("🔗 لینک مستقیم: ⏳ در انتظار", text)
        state["video"] = {"state": "active", "pct": 42, "stage": "🧲 در حال دانلود تورنت"}
        state["screenshot"] = {"state": "active", "pct": None, "stage": "در حال ارسال اسکرین‌شات"}
        state["teaser"] = {"state": "done", "pct": 100, "stage": ""}
        state["direct"] = {"state": "error", "pct": None, "stage": "ساخت لینک مستقیم ناموفق بود"}
        text = ns["render_progress_text"](state, "Film")
        self.assertIn("🎬 فیلم: 🔄 🧲 در حال دانلود تورنت <code>[█████░░░░░░░] 42%</code>", text)
        shot = [l for l in text.splitlines() if "اسکرین‌شات" in l][0]
        self.assertEqual(shot, "📸 اسکرین‌شات: 🔄 در حال ارسال اسکرین‌شات")  # no fake %
        self.assertIn("🎞 تیزر: ✅ آماده <code>[████████████] 100%</code>", text)
        self.assertIn("🔗 لینک مستقیم: ❌ خطا", text)

    def test_prog_reset_prev_and_only_empty(self):
        ns = load_prog()
        prev = {"screenshot_msg_id": 11, "teaser_msg_id": 12,
                "direct_url": "https://dl.example/x.mp4", "direct_msg_id": 409}
        # only=[] -> rebuild none of screenshot/teaser/direct, film only
        state = ns["prog_reset"]({"kind": "tr", "title": "F",
                                  "prev_outputs": prev, "only_outputs": []})
        self.assertEqual(state["screenshot"]["state"], "done")
        self.assertEqual(state["teaser"]["state"], "done")
        self.assertEqual(state["direct"]["state"], "done")
        self.assertEqual(state["video"]["state"], "waiting")
        # fixout: stored film line is done, target waiting
        state = ns["prog_reset"]({"kind": "fixout", "fix_key": "teaser",
                                  "title": "F", "prev_outputs": prev})
        self.assertEqual(state["video"]["state"], "done")
        self.assertEqual(state["teaser"]["state"], "done")  # prev ready wins

    def test_ffmpeg_progress_parse(self):
        ns = load_prog()
        self.assertEqual(ns["parse_ffmpeg_progress"]("out_time_ms=15000000", 30), 50.0)
        self.assertIsNone(ns["parse_ffmpeg_progress"]("frame=10", 30))
        self.assertIsNone(ns["parse_ffmpeg_progress"]("out_time_ms=15000000", 0))


class DirectLinkChunkProgressTests(unittest.TestCase):
    def test_chunk_percentage_is_real(self):
        tree = ast.parse(SRC.read_text(encoding="utf-8"))
        fn = next(n for n in tree.body
                  if isinstance(n, ast.FunctionDef) and n.name == "make_download_link")
        seq = [0]

        def fake_bot_call(method, data=None, files=None):
            seq[0] += 1
            if method == "sendDocument":
                return {"document": {"file_id": f"F{seq[0]}", "file_size": 10},
                        "message_id": 100 + seq[0]}
            return {"file_path": f"path/{seq[0]}"}

        ns = {
            "math": _math, "CHUNK": 10, "MiB": 1, "Path": _Path, "ThreadPoolExecutor": _TPE,
            "bot_call": fake_bot_call, "human_size": lambda n: f"{n} B",
            "send_direct_link_message": lambda chat, text, link: (900, None),
            "hook": lambda path, body: True,
            "dl_sig": lambda mfid, exp: "sig", "b64url": lambda s: "b64",
            "BASE": "https://dl.example", "DL_BASE": "https://dl.example",
            "NEVER_SEC": 4102444800,
            "json": _json, "html": _html, "time": time_mod,
            "urllib": type("U", (), {"parse": _urlparse}),
        }
        build = next(n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == '_build_direct')
        exec(compile(ast.Module(body=[fn, build], type_ignores=[]), str(SRC), "exec"), ns)
        with _tempfile.TemporaryDirectory() as tmp:
            fpath = _Path(tmp) / "film.mp4"
            fpath.write_bytes(b"x" * 25)  # 3 chunks of 10
            import threading
            stop = threading.Event()
            stop.set()
            with self.assertRaises(RuntimeError):
                ns['_build_direct']({'chat_id': 777}, fpath, '-100999', 0, None, None, stop)
            self.assertEqual(seq[0], 0)
            pcts = []
            info = ns["make_download_link"](
                {"chat_id": 777}, fpath, "-100999", 0,
                on_progress=pcts.append)
            self.assertEqual(pcts, [25.0, 50.0, 75.0, 100.0])  # adaptive 8-byte parts
            ns['MiB'] = 2  # 10-byte cap now applies
            pcts.clear()
            info = ns['make_download_link']({'chat_id': 777}, fpath, '-100999', 0, on_progress=pcts.append)
            self.assertEqual(len(pcts), 3)
            self.assertAlmostEqual(pcts[0], 100 / 3)
            self.assertEqual(pcts[-1], 100.0)
            self.assertTrue(info["direct_url"].startswith("https://dl.example/dl/"))
            self.assertEqual(info["direct_msg_id"], 900)


class ClientUpload(unittest.TestCase):
    def test_client_bridge(self):
        from types import SimpleNamespace
        fn = next(n for n in ast.parse(SRC.read_text()).body if getattr(n, 'name', '') == 'direct_via_client')
        def build(*args, sender):
            return sender('sendDocument', {}, {'document': ('0000.bin', b'abc', 'application/octet-stream')})
        async def send_document(**kw):
            self.assertEqual(kw['chat_id'], -100999)
            self.assertTrue(kw['disable_notification'])
            self.assertEqual(kw['document'].read(), b'abc')
            return SimpleNamespace(id=12, document=SimpleNamespace(file_id='fid', file_size=3))
        ns = {'make_download_link': build}
        exec(compile(ast.Module(body=[fn], type_ignores=[]), 'bridge', 'exec'), ns)
        result = asyncio.run(ns['direct_via_client'](SimpleNamespace(send_document=send_document), {}, 'film', '-100999', 0))
        self.assertEqual(result['document']['file_id'], 'fid')
        self.assertEqual(result['message_id'], 12)


if __name__ == "__main__":
    unittest.main()
