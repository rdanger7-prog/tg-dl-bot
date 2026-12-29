#!/usr/bin/env python3
import asyncio
import base64
import copy
import hashlib
import html
import inspect
import json
import math
import os
import re
import secrets
import shutil
import subprocess
import sys
import time
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import arabic_reshaper
import requests
from bidi.algorithm import get_display
from PIL import Image, ImageDraw, ImageFont, ImageOps, features
from pyrogram import Client
from pyrogram.types import InlineKeyboardButton, InlineKeyboardMarkup

# ---------------- Config from GitHub Actions ----------------
with open(os.environ["GITHUB_EVENT_PATH"], encoding="utf-8") as f:
    PAYLOAD = json.load(f).get("client_payload") or {}

JOB_ID = str(PAYLOAD["id"])
KIND = str(PAYLOAD["kind"])
# Runner generation: «شروع مجدد» bumps it in the worker, so hooks
# from this (old) runner are answered stop and it exits instead of
# duplicating outputs. Old dispatches without attempt count as 1.
ATTEMPT = int(PAYLOAD.get("attempt") or 1)
BASE = str(PAYLOAD["base"]).rstrip("/")
DL_BASE = str(PAYLOAD.get("dl_base") or BASE).rstrip("/")
RUN_ID = os.environ.get("GITHUB_RUN_ID", "0")

BOT_TOKEN = os.environ["BOT_TOKEN"]
API_ID = int(os.environ["API_ID"])
API_HASH = os.environ["API_HASH"]
RUNNER_KEY = os.environ["RUNNER_KEY"]

WORK = Path(os.environ.get("RUNNER_TEMP", "/tmp")) / f"job_{JOB_ID}"
WORK.mkdir(parents=True, exist_ok=True)

MiB = 1024 * 1024
CHUNK = 19 * MiB
DOWNLOAD_PART = 1 * MiB
NEVER_SEC = 4102444800

VIDEO_EXT = {".mp4", ".mkv", ".mov", ".webm", ".avi", ".m4v", ".flv", ".ts", ".mpeg", ".mpg"}
AUDIO_EXT = {".mp3", ".m4a", ".flac", ".ogg", ".wav", ".aac", ".opus"}
KNOWN_EXT = VIDEO_EXT | AUDIO_EXT | {
    ".jpg", ".jpeg", ".png", ".webp", ".gif", ".zip", ".rar", ".7z", ".tar", ".gz",
    ".apk", ".exe", ".pdf", ".epub", ".txt", ".srt", ".iso",
}
MIME_EXT = {
    "video/mp4": ".mp4", "video/x-matroska": ".mkv", "video/webm": ".webm",
    "video/quicktime": ".mov", "video/x-msvideo": ".avi", "audio/mpeg": ".mp3",
    "audio/mp4": ".m4a", "image/jpeg": ".jpg", "image/png": ".png",
    "application/zip": ".zip", "application/pdf": ".pdf",
}


# ---------------- Worker & Telegram Helpers ----------------
def hook(path, body):
    try:
        r = requests.post(
            BASE + path,
            json={"id": JOB_ID, "attempt": ATTEMPT, **body},
            headers={"X-Runner-Key": RUNNER_KEY},
            timeout=25,
        )
        return r.json() if r.ok else {}
    except Exception:
        return {}


def bot_call(method, data=None, files=None, tries=5):
    last = ""
    for _ in range(tries):
        try:
            r = requests.post(f"https://api.telegram.org/bot{BOT_TOKEN}/{method}", data=data, files=files, timeout=(180 if files and method == "sendDocument" else 30, 600))
            j = r.json()
            if j.get("ok"):
                return j["result"]
            retry = (j.get("parameters") or {}).get("retry_after")
            last = j.get("description", str(j))[:200]
            if retry:
                time.sleep(retry + 1)
                continue
        except Exception as e:
            last = type(e).__name__ + (" (timeout)" if "timed out" in str(e).lower() else "")
        time.sleep(3)
    raise RuntimeError(f"Telegram {method} failed: {last}")


def human_size(n):
    n = float(n or 0)
    for u in ("B", "KB", "MB", "GB", "TB"):
        if n < 1024 or u == "TB":
            return f"{n:.0f} {u}" if u == "B" else f"{n:.2f} {u}"
        n /= 1024


def video_file_size(msg, fpath=None):
    """Authoritative film size in bytes: Telegram's file_size on the
    sent video, else the local file. 0 when unknown (never guessed)."""
    try:
        n = int(getattr(getattr(msg, "video", None), "file_size", 0) or 0)
    except (TypeError, ValueError):
        n = 0
    if n > 0:
        return n
    try:
        return int(Path(fpath).stat().st_size) if fpath else 0
    except OSError:
        return 0


def fmt_time(sec):
    sec = max(0, int(sec or 0))
    h, m, s = sec // 3600, (sec % 3600) // 60, sec % 60
    return f"{h}:{m:02d}:{s:02d}"


def progress_bar(pct, length=16):
    pct = max(0.0, min(100.0, float(pct or 0)))
    filled = int(round(length * pct / 100))
    return "█" * filled + "░" * (length - filled)


def safe_filename(name, mime="", fallback_ext=""):
    name = re.sub(r'[\\/:*?"<>|\x00-\x1f\r\n]', "_", str(name or "")).strip(" .") or "file"
    stem, ext = os.path.splitext(name)
    if ext.lower() not in KNOWN_EXT:
        guess = fallback_ext if fallback_ext.lower() in KNOWN_EXT else MIME_EXT.get((mime or "").lower(), "")
        if guess:
            stem, ext = name, guess
    return (stem[:140].strip() or "file") + ext


# ---- 4-line output progress (screenshot / teaser / film / direct) ----
# Same message the worker created; edited in place, never spammed.
# pct is only ever a real measured value (download/upload bytes,
# sheet frames, teaser ffmpeg time, direct-link chunks); stages
# without a real percentage render honest stage text, no fake %.
PROG_DEFS = [
    ("screenshot", "📸", "اسکرین‌شات"),
    ("teaser", "🎞", "تیزر"),
    ("video", "🎬", "فیلم"),
    ("direct", "🔗", "لینک مستقیم"),
]
PROG = {}
PROG_ENABLED = False
PROG_TITLE = ""
PROG_DETAIL = ""
PROG_FOOTER = ""
JOB_REF = None
PROG_LAST_EDIT = [0.0]
OUTPUTS_CURRENT = {}
# 'downloading' while fetching from the source (restart allowed),
# 'processing' once outputs are being built/uploaded (restart would
# duplicate them, so the button disappears and the worker refuses).
JOB_PHASE = "downloading"


def _prog_waiting():
    return {"state": "waiting", "pct": 0, "stage": ""}


def prog_reset(job):
    """Initial 4-line state from carried-over outputs / fix target."""
    global PROG, PROG_ENABLED, PROG_TITLE, PROG_DETAIL, OUTPUTS_CURRENT
    global PROG_FOOTER, JOB_REF, JOB_PHASE
    JOB_REF = job
    kind = job.get("kind") or KIND
    JOB_PHASE = "processing" if kind in ("fixout", "tolink") else "downloading"
    PROG_ENABLED = kind in ("tr", "st", "dl", "yt", "tw", "fixout")
    PROG_TITLE = job.get("custom_name") or job.get("title") or "فیلم"
    PROG_DETAIL = ""
    PROG_FOOTER = nb_footer(job)
    prev = job.get("prev_outputs") or {}
    OUTPUTS_CURRENT = {k: v for k, v in prev.items() if v not in (None, "")}
    # [] is meaningful: rebuild none of screenshot/teaser/direct
    # (only the film). None/absent means a normal full job.
    only = set(job["only_outputs"]) if isinstance(job.get("only_outputs"), list) else None
    fix_key = job.get("fix_key") if kind == "fixout" else ""
    ready = {
        "screenshot": bool(prev.get("screenshot_msg_id") or prev.get("screenshot_file_id")),
        "teaser": bool(prev.get("teaser_msg_id") or prev.get("teaser_file_id")),
        "video": bool(prev.get("video_msg_id") or prev.get("video_file_id")),
        "direct": bool(str(prev.get("direct_url") or "").startswith("https://")
                       and prev.get("direct_msg_id")),
    }
    PROG = {}
    for key, _emoji, _label in PROG_DEFS:
        if ready[key] or (fix_key and key == "video") or \
                (only is not None and key != "video" and key not in only):
            PROG[key] = {"state": "done", "pct": 100, "stage": ""}
        elif key == "direct" and str(prev.get("direct_url") or "").startswith("https://"):
            PROG[key] = {"state": "warn", "pct": None, "stage": "لینک آماده‌ست؛ پیامش نیست"}
        else:
            PROG[key] = _prog_waiting()
    return PROG


def nb_footer(job):
    """Persian NaughtyBlog/name line for the status message."""
    if not job or not job.get("nb_url"):
        return ""
    manual = job.get("name_source") == "manual"
    status = job.get("meta_status") or ""
    if status == "extracting":
        if manual:
            return "🔎 اطلاعات NaughtyBlog هنوز در راهه؛ اسم دستی تو روی فایل می‌نشیند و برنده می‌ماند."
        return "🔎 شروع شد؛ اسم خودکار وقتی اطلاعات رسید روی فایل می‌نشیند."
    if status == "failed":
        err = str(job.get("meta_error") or "")[:200]
        diag = f" (<code>{html.escape(err)}</code>)" if err else ""
        if manual:
            return (f"⚠️ استخراج اطلاعات NaughtyBlog ناموفق بود{diag}؛ "
                    "اسم دستی تو سر جاش می‌ماند و پیش‌نمایش با دکمه‌ی «🔁 تلاش دوباره» توی پست‌ساز کامل می‌شود.")
        return (f"⚠️ استخراج اطلاعات NaughtyBlog ناموفق بود{diag}؛ "
                "اسم پیش‌فرض ماند و پیش‌نمایش با دکمه‌ی «🔁 تلاش دوباره» توی پست‌ساز کامل می‌شود.")
    if status == "ok" and not manual and job.get("custom_name"):
        return f"✏️ اسم خودکار روی فایل نشست: <code>{html.escape(str(job['custom_name']))}</code>"
    if status == "ok" and manual:
        return "✏️ اسم دستی تو برنده ماند."
    return ""


def apply_nb_update(resp):
    """Apply a late NaughtyBlog name/failure from a heartbeat reply.

    Mutates the live job dict so every later stage (sheet, teaser,
    rename-before-upload, direct-link manifest) uses the auto name
    even though Start was tapped before metadata arrived. A manual
    name always wins. Returns True when the filename changed.
    """
    global PROG_TITLE, PROG_FOOTER
    nb = (resp or {}).get("nb") if isinstance(resp, dict) else None
    if not nb or JOB_REF is None:
        return False
    changed = False
    if nb.get("meta_status"):
        JOB_REF["meta_status"] = nb["meta_status"]
    if "meta_error" in nb:
        JOB_REF["meta_error"] = nb.get("meta_error") or ""
    if nb.get("name_source"):
        JOB_REF["name_source"] = nb["name_source"]
    if (nb.get("custom_name") and JOB_REF.get("name_source") != "manual"
            and JOB_REF.get("custom_name") != nb["custom_name"]):
        JOB_REF["custom_name"] = nb["custom_name"]
        if nb.get("title"):
            JOB_REF["title"] = nb["title"]
        PROG_TITLE = os.path.splitext(str(nb["custom_name"]))[0]
        changed = True
    PROG_FOOTER = nb_footer(JOB_REF)
    return changed


def prog_bar(pct, length=12):
    pct = max(0.0, min(100.0, float(pct or 0)))
    filled = int(round(length * pct / 100))
    return "█" * filled + "░" * (length - filled)


def render_progress_text(state, title, header="", footer="", detail=""):
    lines = []
    if header:
        lines.append(header)
    lines.append(f"🎬 <b>{html.escape(str(title or 'فیلم')[:120])}</b>")
    lines.append("━━━━━━━━━━━━━━━━━━")
    for key, emoji, label in PROG_DEFS:
        st = state.get(key) or _prog_waiting()
        head = f"{emoji} {label}:"
        stage = html.escape(str(st.get("stage") or ""))
        if st.get("state") == "done":
            lines.append(f"{head} ✅ آماده <code>[{prog_bar(100)}] 100%</code>")
        elif st.get("state") == "active" and st.get("pct") is not None:
            pct = max(0.0, min(100.0, float(st.get("pct") or 0)))
            lines.append(f"{head} 🔄 {stage or 'در حال پردازش'} "
                         f"<code>[{prog_bar(pct)}] {round(pct)}%</code>")
        elif st.get("state") == "active":
            lines.append(f"{head} 🔄 {stage or 'در حال پردازش…'}")
        elif st.get("state") == "error":
            lines.append(f"{head} ❌ خطا" + (f" ({stage})" if stage else ""))
        elif st.get("state") == "warn":
            lines.append(f"{head} ⚠️ {stage or 'ناقص'}")
        elif st.get("state") == "na":
            lines.append(f"{head} ➖ ندارد")
        else:
            lines.append(f"{head} ⏳ در انتظار <code>[{prog_bar(0)}] 0%</code>")
    if detail:
        lines.append(detail)
    if footer:
        lines.append(footer.lstrip("\n"))
    return "\n".join(lines)


def hb_payload(status):
    body = {"status": status, "phase": JOB_PHASE}
    if PROG_ENABLED:
        body["prog"] = {k: dict(v) for k, v in PROG.items()}
        if OUTPUTS_CURRENT:
            body["outputs"] = dict(OUTPUTS_CURRENT)
    return body


def hook_hb(status):
    resp = hook("/hook/hb", hb_payload(status))
    apply_nb_update(resp)
    return resp


def job_keyboard():
    """Progress-message buttons. «شروع مجدد» only while the source
    download is still running; processing/upload keeps cancel only,
    matching the worker-side guard."""
    cancel = {"text": "❌ لغو", "callback_data": f"cancel:{JOB_ID}",
              "style": "danger"}
    video_done = (PROG.get("video") or {}).get("state") == "done"
    if KIND in ("tr", "st", "dl", "yt", "tw") and JOB_PHASE == "downloading" \
            and not video_done:
        return {"inline_keyboard": [[
            {"text": "🔁 شروع مجدد", "callback_data": f"restart:{JOB_ID}",
             "style": "primary"},
            cancel]]}
    return {"inline_keyboard": [[cancel]]}


def prog_edit(job, header="", footer="", buttons=True, force=False):
    if not PROG_ENABLED or not job.get("msg_id"):
        return
    now = time.time()
    if not force and now - PROG_LAST_EDIT[0] < 2.0:
        return
    PROG_LAST_EDIT[0] = now
    payload = {
        "chat_id": job["chat_id"], "message_id": job["msg_id"],
        "parse_mode": "HTML",
        "text": render_progress_text(
            PROG, PROG_TITLE, header,
            "\n".join(x for x in [footer, PROG_FOOTER] if x), PROG_DETAIL),
    }
    if buttons:
        payload["reply_markup"] = job_keyboard()
    try:
        requests.post(f"https://api.telegram.org/bot{BOT_TOKEN}/editMessageText",
                      json=payload, timeout=15)
    except Exception:
        pass


def prog_set(job, key, state, stage="", pct=None, header="", footer="",
             force=True, hb=False, detail=None):
    global PROG_DETAIL
    if not PROG_ENABLED:
        return
    PROG[key] = {"state": state, "pct": pct, "stage": stage}
    if detail is not None:
        PROG_DETAIL = detail
    prog_edit(job, header, footer, force=force)
    if hb:
        hook_hb("uploading" if key in ("video", "direct") and state == "active"
                else "downloading")


def prog_done(job, key):
    prog_set(job, key, "done", "", 100, detail="")


def prog_error(job, key, stage=""):
    prog_set(job, key, "error", stage, None, detail="")


def prog_mark_active_error():
    marked = False
    for key, _e, _l in PROG_DEFS:
        st = PROG.get(key) or _prog_waiting()
        if st.get("state") == "active":
            PROG[key] = {"state": "error", "pct": None, "stage": st.get("stage") or ""}
            marked = True
    if not marked and (PROG.get("video") or {}).get("state") == "waiting":
        PROG["video"] = {"state": "error", "pct": None, "stage": ""}


def edit_progress(chat_id, msg_id, title, stage, done, total, speed, peers=None,
                  key="video", approx_total=False):
    """Real transfer progress on the film line (+ detail line).
    Legacy full-message render only when 4-line progress is off
    (file->link). total=0 means unknown: stage text, no fake %."""
    pct = (done * 100 / total) if total > 0 else None
    rem = max(0, total - done) if total > 0 else 0
    eta_sec = (rem / speed) if (speed > 0 and rem > 0) else 0
    if PROG_ENABLED:
        job = {"chat_id": chat_id, "msg_id": msg_id}
        total_txt = (("~" if approx_total else "") + human_size(total)) if total else "نامشخص"
        detail = (f"📦 <code>{human_size(done)} / {total_txt}</code> • "
                  f"⚡ <code>{human_size(speed)}/s</code> • "
                  f"⏳ <code>{human_size(rem) if total else 'نامشخص'}</code> • "
                  f"⏱ <code>{fmt_time(eta_sec) if speed > 0 and total else '--:--:--'}</code>")
        if peers is not None:
            detail += f" • 👥 <code>{peers}</code>"
        stage_clean = stage.replace("...", "").replace("…", "").strip()
        prog_set(job, key, "active", stage_clean, pct, detail=detail, force=False)
        return
    bar = progress_bar(pct or 0)
    lines = [
        f"<b>{stage}</b>",
        f"📄 <code>{title[:80]}</code>",
        f"<code>[{bar}] {(pct or 0):.1f}%</code>",
        f"📦 حجم کل: <code>{human_size(total) if total else 'نامشخص'}</code>",
        f"⬇️ انجام‌شده: <code>{human_size(done)}</code>",
        f"⏳ باقی‌مانده: <code>{human_size(rem) if total else 'نامشخص'}</code>",
        f"⚡ سرعت: <code>{human_size(speed)}/s</code>",
        f"⏱ زمان تخمینی: <code>{fmt_time(eta_sec) if speed > 0 and total else '--:--:--'}</code>",
    ]
    if peers is not None:
        lines.append(f"👥 همتاها (Peers): <code>{peers}</code>")
    try:
        requests.post(
            f"https://api.telegram.org/bot{BOT_TOKEN}/editMessageText",
            json={
                "chat_id": chat_id,
                "message_id": msg_id,
                "parse_mode": "HTML",
                "text": "\n".join(lines),
                "reply_markup": job_keyboard(),
            },
            timeout=15,
        )
    except Exception:
        pass


def send_stage(job, text, key=None, stage=None):
    """Stage transition on the same progress message. With key/stage
    it moves that output's line; without, legacy stage message."""
    if PROG_ENABLED and key:
        prog_set(job, key, "active", stage or "", None, detail="", hb=True)
        return
    try:
        requests.post(
            f"https://api.telegram.org/bot{BOT_TOKEN}/editMessageText",
            json={
                "chat_id": job["chat_id"], "message_id": job["msg_id"],
                "parse_mode": "HTML", "text": text,
                "reply_markup": job_keyboard(),
            },
            timeout=15,
        )
    except Exception:
        pass
    hook_hb("downloading")


def notify(job, text):
    try:
        requests.post(
            f"https://api.telegram.org/bot{BOT_TOKEN}/sendMessage",
            json={"chat_id": job["chat_id"], "parse_mode": "HTML", "text": text},
            timeout=15,
        )
    except Exception:
        pass


def write_cookies_file(cookies_text):
    if not cookies_text:
        return []
    p = WORK / "cookies.txt"
    p.write_text(cookies_text, encoding="utf-8")
    os.chmod(p, 0o600)
    return ["--cookies", str(p)]


# ---------------- YouTube & X (Twitter) Probe & Download ----------------
def est_size(f, dur):
    s = f.get("filesize") or f.get("filesize_approx")
    if s:
        return int(s)
    tbr = f.get("tbr")
    return int(tbr * 125 * dur) if (tbr and dur) else 0


def run_mprobe(url, cookies_text):
    cmd = [sys.executable, "-m", "yt_dlp", "--no-playlist", "--no-warnings", "-J"] + write_cookies_file(cookies_text) + ["--", url]
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=180, errors="replace")
    except subprocess.TimeoutExpired:
        hook("/hook/probe_done", {"error": "زمان بررسی لینک تمام شد."})
        return

    if r.returncode != 0:
        errs = [l for l in r.stderr.splitlines() if "ERROR" in l]
        msg = re.sub(r"^ERROR:\s*(\[[^\]]+\]\s*)?", "", errs[-1] if errs else r.stderr[-250:])
        if re.search(r"sign in|not a bot|login|cookie", msg, re.I):
            msg += "\n💡 راه حل: از /admin ← مدیریت کوکی، فایل cookies.txt را آپلود کنید."
        hook("/hook/probe_done", {"error": msg[:350]})
        return

    try:
        info = json.loads(r.stdout)
    except Exception:
        hook("/hook/probe_done", {"error": "اطلاعات ویدیو خوانده نشد."})
        return

    if info.get("entries"):
        info = next((e for e in info["entries"] if e), info)

    dur = float(info.get("duration") or 0)
    fmts = info.get("formats") or []
    auds = [f for f in fmts if f.get("vcodec") == "none" and f.get("acodec") not in (None, "none")]
    best_audio = max(auds, key=lambda f: f.get("abr") or f.get("tbr") or 0) if auds else None
    best_audio_sz = est_size(best_audio, dur) if best_audio else 0

    print(f"[sprobe] yt-dlp formats={len(fmts)} dur={dur}", flush=True)
    vids = {}
    for f in fmts:
        if f.get("vcodec") == "none":
            continue
        h = int(f.get("height") or 0)
        if not h:
            m = re.search(r"(\d{3,4})p", str(f.get("format_note") or f.get("format") or ""))
            h = int(m.group(1)) if m else 0
        if not h:
            print(f"[sprobe] discard format id={f.get('format_id')} proto={f.get('protocol')} "
                  f"vcodec={f.get('vcodec')} height={f.get('height')}", flush=True)
            continue
        sc = (1 if f.get("ext") == "mp4" else 0, f.get("tbr") or 0)
        if h not in vids or sc > vids[h][0]:
            vids[h] = (sc, f)

    options = []
    for h in sorted(vids.keys(), reverse=True)[:8]:
        f = vids[h][1]
        sz = est_size(f, dur)
        muxed = f.get("acodec") not in (None, "none")
        if not muxed and best_audio:
            sz += best_audio_sz
            fmt_spec = f"{f['format_id']}+{best_audio['format_id']}/best"
        else:
            fmt_spec = f"{f['format_id']}/best"
        sz_txt = f" • {human_size(sz)}" if sz > 0 else ""
        options.append({
            "btn": f"🎬 {h}p{sz_txt}",
            "label": f"{h}p",
            "format": fmt_spec,
            "mode": "video",
        })

    if best_audio:
        asz = f" • {human_size(best_audio_sz)}" if best_audio_sz > 0 else ""
        options.append({
            "btn": f"🎵 فقط صدا MP3{asz}",
            "label": "MP3",
            "format": "ba/b",
            "mode": "audio",
        })

    if not options:
        options.append({"btn": "🎬 بهترین کیفیت", "label": "Best", "format": "bv*+ba/b", "mode": "video"})

    hook("/hook/probe_done", {
        "title": (info.get("title") or "Video")[:150],
        "duration": fmt_time(dur) if dur else "",
        "options": options,
    })


def download_with_ytdlp(job, cookies_text):
    out_dir = WORK / "yt_out"
    out_dir.mkdir(parents=True, exist_ok=True)
    opts = job.get("opts") or {}
    mode = opts.get("mode", "video")
    fmt = opts.get("format") or ("ba/b" if mode == "audio" else "bv*+ba/b")

    tmpl = "YTPROG|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s"
    cmd = [
        sys.executable, "-m", "yt_dlp", "--no-playlist", "--newline", "--no-colors", "--no-warnings",
        "--ignore-config", "--user-agent", STREAM_UA,
        "--progress", "--progress-template", f"download:{tmpl}",
        "-f", fmt, "-P", str(out_dir), "-o", "%(title).120B.%(ext)s",
        "-N", "4", "--retries", "10", "--fragment-retries", "10",
    ]
    if mode == "audio":
        cmd += ["-x", "--audio-format", "mp3"]
    else:
        cmd += ["--merge-output-format", "mp4"]
    cmd += write_cookies_file(cookies_text) + ["--", job["url"]]

    p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1, errors="replace")
    last_ui, last_hb = 0.0, 0.0
    last_err = ""
    for raw in p.stdout:
        line = raw.strip()
        if line.startswith("YTPROG|"):
            parts = line.split("|")
            def _f(x):
                try:
                    v = float(x)
                    return v if v == v else 0.0
                except Exception:
                    return 0.0
            dl = _f(parts[1]) if len(parts) > 1 else 0
            exact = _f(parts[2]) if len(parts) > 2 else 0
            tot = exact or (_f(parts[3]) if len(parts) > 3 else 0)
            sp = _f(parts[4]) if len(parts) > 4 else 0
            now = time.time()
            if now - last_hb >= 15:
                r = hook_hb("downloading")
                if r.get("stop"):
                    p.kill()
                    sys.exit(0)
                last_hb = now
            if now - last_ui >= 4:
                edit_progress(job["chat_id"], job["msg_id"], job["title"],
                              "در حال دانلود ویدیو", dl, tot, sp,
                              approx_total=not exact)
                last_ui = now
        elif line.startswith("ERROR:"):
            last_err = line

    rc = p.wait()
    if rc != 0:
        raise RuntimeError(last_err or f"yt-dlp failed (code {rc})")

    files = sorted([f for f in out_dir.rglob("*") if f.is_file() and f.stat().st_size > 0], key=lambda x: -x.stat().st_size)
    return files


# ---------------- Stream Analysis & Download (📡) ----------------
# Adapted from Carter's Lagor panel: a hidden browser on the GitHub runner
# opens the page, captures media requests (HLS/DASH/file), then each quality
# is enriched with resolution + size (exact for files, ~estimated for HLS
# from bandwidth x duration). Worker hides everything <= 20 MB.
STREAM_UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
             "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
MEDIA_RE = re.compile(r"\.(m3u8|mpd|mp4|m4v|webm|mkv|mov|flv)(?:$|[?#&;/])", re.I)
SEG_RE = re.compile(r"\.(ts|m4s|aac|mp3|vtt|srt|jpg|jpeg|png|gif|webp)(\?|#|$)|/seg[-_]?\d|chunk[-_]?\d", re.I)


def size_txt(size, approx=False):
    return ("~" if approx and size else "") + human_size(size) if size else "حجم نامشخص"


def stream_option(label, size, approx, spec):
    return {
        "btn": f"📡 {label} • {size_txt(size, approx)}",
        "label": label,
        "size": int(size or 0),
        "approx": bool(approx),
        "size_txt": size_txt(size, approx),
        "spec": spec,
    }


def http_size(url, headers=None):
    """Real file size via a 1-byte Range GET (Lagor format_sizes port).
    Some extractors (e.g. PornHub mp4) report no filesize/tbr at all."""
    try:
        h = dict(headers or {})
        h.setdefault("User-Agent", STREAM_UA)
        h["Range"] = "bytes=0-0"
        r = requests.get(url, headers=h, timeout=15, stream=True)
        cr, cl, st = r.headers.get("Content-Range", ""), r.headers.get("Content-Length"), r.status_code
        r.close()
        m = re.search(r"/(\d+)$", cr)
        if st == 206 and m:
            return int(m.group(1))
        if st == 200 and cl and int(cl) > 100_000:
            return int(cl)
    except Exception:
        pass
    return 0


def ytdlp_stream_options(url, cookies_text, diag=None):
    """Fast path: yt-dlp generic/specific extractor. Returns (title, dur, options).
    Args mirror Lagor's probe_ytdlp exactly (browser UA + --ignore-config);
    without the UA some extractors (PornHub) get blocked/age-gated pages.
    PornHub's extractor also downloads with impersonate=True, which needs
    the curl-cffi extra installed on the runner (workflow pip line)."""
    cmd = [sys.executable, "-m", "yt_dlp", "-J", "--no-warnings", "--no-playlist",
           "--ignore-config", "--user-agent", STREAM_UA] \
        + write_cookies_file(cookies_text) + ["--", url]
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=75, errors="replace")
        if r.returncode != 0:
            err1 = ((r.stderr or "").strip().splitlines() or [""])[-1][:160]
            print(f"[sprobe] yt-dlp rc={r.returncode} err={err1}", flush=True)
            if diag is not None:
                diag.append(f"yt-dlp: rc={r.returncode} {err1}")
            return "", 0, []
        info = json.loads(r.stdout)
    except Exception as e:
        print(f"[sprobe] yt-dlp probe exception: {e}", flush=True)
        if diag is not None:
            diag.append(f"yt-dlp: {type(e).__name__}")
        return "", 0, []
    if info.get("entries"):
        info = next((e for e in info["entries"] if e), info)
    dur = float(info.get("duration") or 0)
    fmts = info.get("formats") or []
    auds = [f for f in fmts if f.get("vcodec") == "none" and f.get("acodec") not in (None, "none")]
    best_audio = max(auds, key=lambda f: f.get("abr") or f.get("tbr") or 0) if auds else None
    best_audio_sz = est_size(best_audio, dur) if best_audio else 0
    print(f"[sprobe] yt-dlp formats={len(fmts)} dur={dur}", flush=True)
    if diag is not None:
        diag.append(f"yt-dlp: formats={len(fmts)}")
    vids = {}
    for f in fmts:
        if f.get("vcodec") == "none":
            continue
        h = int(f.get("height") or 0)
        if not h:
            m = re.search(r"(\d{3,4})p", str(f.get("format_note") or f.get("format") or ""))
            h = int(m.group(1)) if m else 0
        if not h:
            print(f"[sprobe] discard format id={f.get('format_id')} proto={f.get('protocol')} "
                  f"vcodec={f.get('vcodec')} height={f.get('height')}", flush=True)
            continue
        sc = (1 if f.get("ext") == "mp4" else 0, f.get("tbr") or 0)
        if h not in vids or sc > vids[h][0]:
            vids[h] = (sc, f)
    # Sizes first: formats with no filesize/tbr (PornHub mp4) would get
    # size=0 and be hidden by the Worker's >20MB filter; probe the real
    # size with a Range request like Lagor does.
    heights = sorted(vids.keys(), reverse=True)[:10]
    sz_map = {h: est_size(vids[h][1], dur) for h in heights}
    want = {h: vids[h][1] for h in heights
            if not sz_map[h] and (vids[h][1].get("url") or "").startswith("http")
            and "m3u8" not in (vids[h][1].get("protocol") or "")
            and "dash" not in (vids[h][1].get("protocol") or "")}
    if want:
        try:
            with ThreadPoolExecutor(max_workers=8) as ex:
                probed = dict(zip(want.keys(), ex.map(
                    lambda f: http_size(f["url"], f.get("http_headers")), want.values())))
            for h, b in probed.items():
                if b:
                    sz_map[h] = b
        except Exception:
            pass
    options = []
    for h in heights:
        f = vids[h][1]
        sz = sz_map[h]
        approx = not f.get("filesize") and h not in want
        if f.get("acodec") in (None, "none") and best_audio:
            sz += best_audio_sz
            fmt = f"{f.get('format_id')}+{best_audio.get('format_id')}/best"
        else:
            fmt = f"{f.get('format_id')}/best"
        # Prefer the format's OWN direct stream URL: re-running yt-dlp on the
        # page URL at download time can fail in the extractor (e.g. xhamster
        # KeyError('videoModel')) even though probing worked.
        direct = f.get("url") or ""
        proto = (f.get("protocol") or "").lower()
        hdrs = dict(f.get("http_headers") or {})
        if direct and ("m3u8" in proto or ".m3u8" in direct):
            spec = {"type": "hls", "url": direct, "duration": dur, "headers": hdrs}
            if f.get("acodec") in (None, "none") and best_audio and best_audio.get("url"):
                spec["audio_url"] = best_audio["url"]
        elif direct and ("dash" in proto or ".mpd" in direct):
            spec = {"type": "dash", "url": direct, "duration": dur, "headers": hdrs}
        elif direct and proto not in ("mhtml",):
            spec = {"type": "file", "url": direct, "duration": dur, "headers": hdrs}
            if f.get("acodec") in (None, "none") and best_audio and best_audio.get("url"):
                spec = {"type": "mux", "url": direct, "audio_url": best_audio["url"],
                        "duration": dur, "headers": hdrs}
        else:
            spec = {"type": "ytdlp", "url": url, "format": fmt, "duration": dur}
        options.append(stream_option(f"{h}p", sz, approx, spec))
        print(f"[sprobe] keep {h}p size={sz} type={spec['type']} proto={proto}", flush=True)
    return (info.get("title") or "")[:150], dur, options


def parse_hls_master(text, base):
    variants, lines = [], [x.strip() for x in text.splitlines()]
    for i, l in enumerate(lines):
        if l.startswith("#EXT-X-STREAM-INF"):
            m = re.search(r"RESOLUTION=\d+x(\d+)", l)
            bw = re.search(r"(?<![-A-Z])BANDWIDTH=(\d+)", l)
            avg = re.search(r"AVERAGE-BANDWIDTH=(\d+)", l)
            uri = next((x for x in lines[i + 1:] if x and not x.startswith("#")), None)
            if uri:
                variants.append({
                    "height": int(m.group(1)) if m else 0,
                    "bandwidth": int(bw.group(1)) if bw else 0,
                    "avg": int(avg.group(1)) if avg else 0,
                    "url": urllib.parse.urljoin(base, uri),
                })
    return variants


def hls_duration(text):
    return sum(float(x) for x in re.findall(r"#EXTINF:([\d.]+)", text))


def sniff_stream(url, diag=None):
    """Hidden-browser capture (Lagor approach, simplified). Returns (cands, title, cookie_header)."""
    from playwright.sync_api import sync_playwright
    found, order = {}, []
    resp_map, frame_of = {}, {}
    stats = {"responses": 0, "play": False, "gate": False, "html_hits": 0, "attempts": 0}
    first_found, first_stream = [None], [None]

    def kind_of(u, ct=""):
        u, ct = u.lower(), ct.lower()
        if ".m3u8" in u or "mpegurl" in ct:
            return "hls"
        if ".mpd" in u or "dash+xml" in ct:
            return "dash"
        return "file"

    def add(u, headers, ct=""):
        if not u or u.startswith(("blob:", "data:")) or u in found or len(found) >= 40:
            return
        if SEG_RE.search(u) or "mp2t" in ct or "iso.segment" in ct:
            return
        k = kind_of(u, ct)
        found[u] = {"url": u, "headers": headers, "kind": k}
        order.append(u)
        if first_found[0] is None:
            first_found[0] = time.time()
        if k != "file" and first_stream[0] is None:
            first_stream[0] = time.time()

    def hdrs(req):
        h = {}
        try:
            rh = req.headers
            for k in ("referer", "origin", "user-agent"):
                if rh.get(k):
                    h[k] = rh[k]
            if "referer" not in h and req.frame:
                h["referer"] = req.frame.url
        except Exception:
            pass
        return h

    title, cookie_header = "", ""
    with sync_playwright() as p:
        args = ["--no-sandbox", "--disable-dev-shm-usage", "--mute-audio",
                "--autoplay-policy=no-user-gesture-required"]
        try:
            browser = p.chromium.launch(headless=True, channel="chrome", args=args)
            if diag is not None:
                diag.append("browser: system Chrome")
        except Exception as e:
            if diag is not None:
                diag.append(f"browser: chrome failed ({type(e).__name__}), trying chromium")
            browser = p.chromium.launch(headless=True, args=args)
            if diag is not None:
                diag.append("browser: playwright chromium")
        try:
            ctx = browser.new_context(user_agent=STREAM_UA, ignore_https_errors=True,
                                      viewport={"width": 1366, "height": 768}, locale="en-US")
            page = ctx.new_page()
            _host = urllib.parse.urlparse(url).netloc.lower()
            if "pornhub" in _host:
                # Same age-gate cookies yt-dlp's PornHub extractor sets;
                # without them the player may never load behind the modal.
                try:
                    ctx.add_cookies([
                        {"name": n, "value": v, "domain": "." + _host.split(":")[0].removeprefix("www."),
                         "path": "/"}
                        for n, v in (("age_verified", "1"), ("accessAgeDisclaimerPH", "1"),
                                     ("accessAgeDisclaimerUK", "1"), ("accessPH", "1"),
                                     ("platform", "pc"))])
                except Exception:
                    pass
            ctx.on("page", lambda pg: pg.close() if pg is not page else None)
            ctx.route("**/*", lambda r: r.abort() if r.request.resource_type in ("image", "font")
                      else r.continue_())

            def on_request(req):
                try:
                    if MEDIA_RE.search(req.url) or req.resource_type == "media":
                        add(req.url, hdrs(req))
                        frame_of.setdefault(req.url, req.frame)
                except Exception:
                    pass

            def on_response(resp):
                stats["responses"] += 1
                try:
                    ct = resp.headers.get("content-type", "")
                    if kind_of(resp.url, ct) == "hls" and (resp.url in found or MEDIA_RE.search(resp.url) or "mpegurl" in ct.lower()):
                        resp_map[resp.url] = resp
                    if any(x in ct.lower() for x in ("mpegurl", "dash+xml", "video/")) and resp.url not in found:
                        add(resp.url, hdrs(resp.request), ct)
                        frame_of.setdefault(resp.url, resp.request.frame)
                except Exception:
                    pass

            page.on("request", on_request)
            page.on("response", on_response)
            try:
                page.goto(url, wait_until="domcontentloaded", timeout=45000)
            except Exception:
                pass
            orig_host = urllib.parse.urlparse(url).netloc
            GATE_JS = """() => { let n=0;
              const words = ['accept','agree','i am 18','i\'m 18','over 18','18 or older','enter','continue','yes','ok','got it','allow all','i confirm','تأیید','ورود','قبول'];
              document.querySelectorAll('button,a,[role=button],input[type=button],input[type=submit]').forEach(e=>{
                try { const t=(e.innerText||e.value||'').trim().toLowerCase();
                  if (t && t.length<40 && words.some(w=>t===w||t.startsWith(w))) { e.click(); n++; } } catch(err){} });
              return n; }"""
            def dismiss_gates():
                for fr in list(page.frames):
                    try:
                        if fr.evaluate(GATE_JS):
                            stats["gate"] = True
                    except Exception:
                        pass
            start, clicks = time.time(), 0
            PLAY = [".vjs-big-play-button", ".jw-icon-display", ".jw-display-icon-container",
                    ".plyr__control--overlaid", ".fp-play", ".mejs__overlay-button",
                    "button[aria-label*='play' i]", "[class*='play-button']", "[class*='playButton']",
                    "[class*='btn-play']", "[class*='bigPlay']", ".mgp_bigPlay",
                    "[id*='play']", ".play", "video"]
            stats["attempts"] = 1
            while True:
                el = time.time() - start
                if el > 30:
                    if not found and stats["attempts"] == 1:
                        # Flaky pages (age/consent gate, slow player): one
                        # reload attempt, only when nothing was captured.
                        stats["attempts"] = 2
                        clicks, start = 0, time.time()
                        try:
                            page.reload(wait_until="domcontentloaded", timeout=30000)
                        except Exception:
                            try:
                                page.goto(url, wait_until="domcontentloaded", timeout=30000)
                            except Exception:
                                pass
                        continue
                    break
                if first_stream[0] and time.time() - first_stream[0] > 6 and el > 8:
                    break
                if first_found[0] and time.time() - first_found[0] > 15 and el > 14:
                    break
                if clicks < 6 and el > 2 + clicks * 5:
                    clicks += 1
                    dismiss_gates()
                    for fr in list(page.frames):
                        try:
                            fr.evaluate("() => document.querySelectorAll('video,audio').forEach(v=>{try{v.muted=true;const p=v.play();if(p&&p.catch)p.catch(()=>{});}catch(e){}})")
                        except Exception:
                            pass
                        if not first_stream[0]:
                            for sel in PLAY:
                                try:
                                    h = fr.query_selector(sel)
                                    if h and h.is_visible():
                                        h.click(timeout=1500, force=True)
                                        stats["play"] = True
                                        break
                                except Exception:
                                    pass
                    try:
                        if not first_stream[0] and urllib.parse.urlparse(page.url).netloc != orig_host:
                            page.goto(url, wait_until="domcontentloaded", timeout=30000)
                    except Exception:
                        pass
                try:
                    page.wait_for_timeout(500)
                except Exception:
                    break
            for fr in list(page.frames):
                try:
                    for src in fr.evaluate(
                            "() => [...document.querySelectorAll('video,video source')]"
                            ".map(e => e.currentSrc || e.src).filter(Boolean)") or []:
                        add(src, {"referer": fr.url})
                except Exception:
                    pass
            # Scan page/frame HTML for stream URLs embedded in player config
            # JSON (e.g. PornHub flashvars mediaDefinitions): playlists are
            # always scanned (the player may never request them before a
            # play click that the gate blocked); mp4 only when nothing was
            # captured, to avoid junk preview files.
            _scan_ext = "m3u8|mpd|mp4" if not found else "m3u8|mpd"
            for fr in list(page.frames):
                try:
                    html = fr.content() or ""
                except Exception:
                    continue
                html = html.replace("\\/", "/").replace("&amp;", "&")
                _origin = ""
                try:
                    _pu = urllib.parse.urlparse(fr.url)
                    _origin = f"{_pu.scheme}://{_pu.netloc}" if _pu.netloc else ""
                except Exception:
                    pass
                for m in re.finditer(r"https?://[^\s\"\'<>]+?\.(?:" + _scan_ext + r")(?:\?[^\s\"\'<>]*)?", html):
                    u = m.group(0)
                    if u not in found and not SEG_RE.search(u):
                        stats["html_hits"] += 1
                        add(u, {"referer": fr.url, **({"origin": _origin} if _origin else {})})
            try:
                title = page.title() or ""
            except Exception:
                pass
            if diag is not None:
                diag.append(f"sniff: host={urllib.parse.urlparse(page.url).netloc} "
                            f"title={(title or '-')[:40]!r} responses={stats['responses']} "
                            f"play={'yes' if stats['play'] else 'no'} "
                            f"gate={'yes' if stats['gate'] else 'no'} "
                            f"html_hits={stats['html_hits']} attempts={stats['attempts']}")
            bodies = {}
            for u, r in list(resp_map.items())[:40]:
                try:
                    if r.ok:
                        t = r.text()
                        if "#EXTM3U" in t:
                            bodies[u] = t
                except Exception:
                    pass
            for mu, mt in list(bodies.items()):
                if "#EXT-X-STREAM-INF" not in mt:
                    continue
                missing = [v["url"] for v in parse_hls_master(mt, mu) if v["url"] not in bodies][:12]
                if not missing:
                    continue
                fr = frame_of.get(mu) or page.main_frame
                try:
                    texts = fr.evaluate("async (urls) => Promise.all(urls.map(async (u) => { try { const r = await fetch(u, {cache:'no-store'}); return r.ok ? await r.text() : ''; } catch(e) { return ''; } }))", missing) or []
                except Exception:
                    texts = []
                for vu, t in zip(missing, texts):
                    if t and "#EXTM3U" in t:
                        bodies[vu] = t
            for u in order:
                found[u]["body"] = bodies.get(u, "")
                found[u]["bodies"] = bodies
            try:
                cookie_header = "; ".join(f"{c['name']}={c['value']}" for c in ctx.cookies())[:3000]
            except Exception:
                pass
        finally:
            browser.close()
    return [found[u] for u in order], title, cookie_header


def req_headers(headers, cookie=""):
    out = {"User-Agent": (headers or {}).get("user-agent") or STREAM_UA}
    if (headers or {}).get("referer"):
        out["Referer"] = headers["referer"]
    if (headers or {}).get("origin"):
        out["Origin"] = headers["origin"]
    if cookie:
        out["Cookie"] = cookie
    return out


def ffprobe_stream(url, headers):
    """height/duration/bitrate of a stream URL, or {}."""
    cmd = ["ffprobe", "-v", "quiet", "-print_format", "json", "-show_format", "-show_streams"]
    hdr = "".join(f"{k}: {v}\r\n" for k, v in headers.items())
    if hdr:
        cmd += ["-headers", hdr]
    cmd += [url]
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=60, errors="replace")
        info = json.loads(r.stdout or "{}")
    except Exception:
        return {}
    fmt = info.get("format") or {}
    vids = [s for s in info.get("streams") or [] if s.get("codec_type") == "video"]
    return {
        "height": max((int(s.get("height") or 0) for s in vids), default=0),
        "duration": float(fmt.get("duration") or 0),
        "bitrate": int(fmt.get("bit_rate") or 0),
        "size": int(fmt.get("size") or 0),
    }


def enrich_stream_candidates(cands, cookie):
    options, seen = [], set()
    child_urls = set()
    for c in cands:
        if c.get("body") and "#EXT-X-STREAM-INF" in c["body"]:
            child_urls |= {v["url"] for v in parse_hls_master(c["body"], c["url"])}
    cands = [c for c in cands if c["url"] not in child_urls] or cands
    for c in cands:
        headers = req_headers(c.get("headers"), cookie)
        spec_base = {"headers": headers}
        try:
            if c["kind"] == "hls":
                # Prefer playlist text captured by the browser itself (Lagor):
                # re-fetching tokenized m3u8 URLs with plain requests often 403s.
                txt = c.get("body") or ""
                base = c["url"]
                if not txt:
                    r = requests.get(c["url"], headers=headers, timeout=15)
                    if not r.ok:
                        # Keep it as an unknown-size option (download uses
                        # ffmpeg with the same headers) instead of reporting
                        # "nothing found" for a real stream.
                        if ("HLS", 0) not in seen:
                            seen.add(("HLS", 0))
                            options.append(stream_option("HLS", 0, True,
                                {"type": "hls", "url": c["url"], "duration": 0, **spec_base}))
                        continue
                    txt, base = r.text, r.url
                if "#EXTM3U" not in txt:
                    continue
                if "method=sample-aes" in txt.lower():
                    continue  # DRM
                variants = parse_hls_master(txt, base)
                if variants:
                    # duration from the best variant playlist
                    best = max(variants, key=lambda v: (v["height"], v["bandwidth"]))
                    dur = 0
                    vt = (c.get("bodies") or {}).get(best["url"], "")
                    if vt:
                        dur = hls_duration(vt)
                    else:
                        try:
                            rv = requests.get(best["url"], headers=headers, timeout=15)
                            if rv.ok:
                                dur = hls_duration(rv.text)
                        except Exception:
                            pass
                    for v in sorted(variants, key=lambda x: -x["height"])[:10]:
                        rate = v["avg"] or v["bandwidth"]
                        size = int(rate / 8 * dur) if rate and dur else 0
                        label = f"{v['height']}p" if v["height"] else "HLS"
                        key = (label, size)
                        if key in seen:
                            continue
                        seen.add(key)
                        options.append(stream_option(label, size, True,
                            {"type": "hls", "url": v["url"], "duration": dur, **spec_base}))
                else:
                    dur = hls_duration(txt)
                    probe = ffprobe_stream(c["url"], headers)
                    size = int(probe["bitrate"] / 8 * (dur or probe["duration"])) if probe.get("bitrate") else 0
                    label = f"{probe['height']}p" if probe.get("height") else "HLS"
                    options.append(stream_option(label, size, True,
                        {"type": "hls", "url": c["url"], "duration": dur or probe.get("duration", 0), **spec_base}))
            elif c["kind"] == "dash":
                r = requests.get(c["url"], headers=headers, timeout=20)
                if not r.ok:
                    if ("DASH", 0) not in seen:
                        seen.add(("DASH", 0))
                        options.append(stream_option("DASH", 0, True,
                            {"type": "dash", "url": c["url"], "duration": 0, **spec_base}))
                    continue
                dur_m = re.search(r'mediaPresentationDuration="PT(?:(\d+)H)?(?:(\d+)M)?([\d.]+)S"', r.text)
                dur = 0
                if dur_m:
                    dur = int(dur_m.group(1) or 0) * 3600 + int(dur_m.group(2) or 0) * 60 + float(dur_m.group(3) or 0)
                reps = re.findall(r'<Representation[^>]*bandwidth="(\d+)"[^>]*(?:height="(\d+)")?', r.text)
                for bw, h in sorted(reps, key=lambda x: -int(x[0]))[:10]:
                    size = int(int(bw) / 8 * dur) if dur else 0
                    label = f"{h}p" if h else "DASH"
                    if (label, size) in seen:
                        continue
                    seen.add((label, size))
                    options.append(stream_option(label, size, True,
                        {"type": "dash", "url": c["url"], "duration": dur, **spec_base}))
            else:  # direct file captured by the browser
                size = 0
                try:
                    rh = requests.head(c["url"], headers=headers, timeout=20, allow_redirects=True)
                    size = int(rh.headers.get("content-length") or 0)
                    if not size:
                        rg = requests.get(c["url"], headers={**headers, "Range": "bytes=0-0"},
                                          timeout=20, stream=True)
                        m = re.search(r"/(\d+)$", rg.headers.get("content-range", ""))
                        size = int(m.group(1)) if m else 0
                        rg.close()
                except Exception:
                    pass
                probe = ffprobe_stream(c["url"], headers) if size > 5 * MiB else {}
                if not size:
                    size = probe.get("size", 0)
                label = f"{probe['height']}p" if probe.get("height") else "فایل ویدیویی"
                if (label, size) in seen:
                    continue
                seen.add((label, size))
                options.append(stream_option(label, size, False,
                    {"type": "file", "url": c["url"], "duration": probe.get("duration", 0), **spec_base}))
        except Exception:
            continue
    return options


def _diag_txt(diag):
    """Compact, safe diagnostic summary for the bot error message."""
    out = []
    for d in diag or []:
        d = re.sub(r"https?://\S+", "<url>", str(d))[:180]
        if d and d not in out:
            out.append(d)
    return "\n".join(out[-8:])


def run_sprobe(url, cookies_text):
    # Lagor-proven order: yt-dlp probe and hidden-browser sniff run IN
    # PARALLEL, results merged. One attempt each -> bounded time
    # (yt-dlp <=30s, sniff <=~75s, enrich bounded by per-request timeouts).
    import threading
    diag, res = [], {"title": "", "dur": 0, "yt": [], "sn": []}
    t0 = time.time()

    def run_yt():
        try:
            t, d, o = ytdlp_stream_options(url, cookies_text, diag)
            res["title"] = res["title"] or t
            res["dur"] = res["dur"] or d
            res["yt"] = o
            diag.append(f"yt-dlp: options={len(o)}")
        except Exception as e:
            diag.append(f"yt-dlp: {type(e).__name__}: {e}"[:180])

    def run_sniff():
        try:
            cands, page_title, cookie = sniff_stream(url, diag)
            res["title"] = res["title"] or page_title
            diag.append(f"sniff: candidates={len(cands)}")
            res["sn"] = enrich_stream_candidates(cands, cookie)
            diag.append(f"sniff: enriched={len(res['sn'])}")
        except Exception as e:
            diag.append(f"sniff: {type(e).__name__}: {str(e).splitlines()[0] if str(e) else ''}"[:180])

    try:
        ths = [threading.Thread(target=run_yt, daemon=True),
               threading.Thread(target=run_sniff, daemon=True)]
        for t in ths:
            t.start()
        for t in ths:
            t.join(timeout=150)
        options, seen = [], set()
        for o in res["sn"] + res["yt"]:  # browser-captured first (Lagor-proven)
            k = (o["label"], o["size"])
            if k not in seen:
                seen.add(k)
                options.append(o)
        dur = res["dur"] or max((o["spec"].get("duration") or 0 for o in options), default=0)
        options.sort(key=lambda o: -o["size"])
        diag.append(f"total: options={len(options)} "
                    f"unknown_size={sum(1 for o in options if not o['size'])} "
                    f"in {int(time.time() - t0)}s")
        print("[sprobe] " + " | ".join(diag), flush=True)
        if not options:
            hook("/hook/probe_done", {"error": "هیچ استریم ویدیویی در این صفحه پیدا نشد. "
                                      "ممکن است سایت لاگین/DRM داشته باشد یا پخش‌کننده‌اش خاص باشد.\n"
                                      + _diag_txt(diag)})
            return
        hook("/hook/probe_done", {
            "title": (res["title"] or "فیلم استریم")[:150],
            "duration": fmt_time(dur) if dur else "",
            "options": options[:20],
        })
    except Exception as e:
        print(f"[sprobe] fatal: {e}", flush=True)
        hook("/hook/probe_done", {"error": "خطا در بررسی لینک؛ دوباره تلاش کنید.\n"
                                  + _diag_txt(diag + [f"fatal: {type(e).__name__}"])})


def _ffmpeg_stream(job, spec, out_dir):
    """ffmpeg stream-copy of an HLS/DASH/mux spec with captured headers."""
    out = out_dir / "stream.mp4"
    headers = spec.get("headers") or {}
    dur = float(spec.get("duration") or 0)
    # Reconnect + socket timeout: a stalled CDN segment must not hang
    # the job forever (seen live: stuck at 3% for 10+ minutes).
    net = ["-reconnect", "1", "-reconnect_streamed", "1",
           "-reconnect_delay_max", "5", "-rw_timeout", "30000000"]
    cmd = ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-progress", "pipe:1"]
    hdr = "".join(f"{k}: {v}\r\n" for k, v in headers.items())
    cmd += net
    if hdr:
        cmd += ["-headers", hdr]
    cmd += ["-i", spec["url"]]
    if spec.get("audio_url"):
        cmd += net
        if hdr:
            cmd += ["-headers", hdr]
        cmd += ["-i", spec["audio_url"], "-map", "0:v?", "-map", "1:a?"]
    cmd += ["-c", "copy", "-bsf:a", "aac_adtstoasc", str(out)]
    prog_set(job, "video", "active", "📡 در حال دانلود استریم", None, detail="", hb=True)
    p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                         text=True, bufsize=1, errors="replace")
    last_ui, last_hb = 0.0, 0.0
    last_pct, last_advance = -1.0, time.time()
    for raw in p.stdout:
        line = raw.strip()
        if line.startswith("out_time_ms="):
            # Stall watchdog: no media-time advance for 90s -> kill so
            # download_stream re-sniffs and retries instead of hanging.
            pct_now = parse_ffmpeg_progress(line, dur) if dur else None
            if pct_now is not None:
                if pct_now > last_pct:
                    last_pct, last_advance = pct_now, time.time()
                elif time.time() - last_advance > 90:
                    p.kill()
                    raise RuntimeError("دانلود استریم گیر کرد؛ دوباره تلاش می‌شود.")
            now = time.time()
            if now - last_hb >= 15:
                if hook_hb("downloading").get("stop"):
                    p.kill()
                    sys.exit(0)
                last_hb = now
            # Real % only when the stream duration is known.
            pct = parse_ffmpeg_progress(line, dur) if dur else None
            if pct is not None and now - last_ui >= 4:
                prog_set(job, "video", "active", "📡 در حال دانلود استریم",
                         min(99.0, pct), detail="", force=False)
                last_ui = now
    if p.wait() != 0 or not out.exists() or out.stat().st_size == 0:
        raise RuntimeError("دانلود استریم ناموفق بود؛ لینک ممکن است منقضی شده باشد. "
                           "لینک صفحه را دوباره با /stream بفرستید.")
    return [out]


def _direct_stream_download(job, spec):
    """Download a concrete captured stream URL. Never yt-dlp on a page URL."""
    stype = spec.get("type")
    out_dir = WORK / "st_out"
    out_dir.mkdir(parents=True, exist_ok=True)
    if stype == "file":
        out = out_dir / "stream.mp4"
        headers = spec.get("headers") or {}
        cmd = ["aria2c", "-x", "8", "-s", "8", "--summary-interval=5",
               "--console-log-level=warn", "-d", str(out_dir), "-o", "stream.mp4"]
        for k, v in headers.items():
            cmd.append(f"--header={k}: {v}")
        cmd.append(spec["url"])
        total = int(spec.get("size") or 0)
        prog_set(job, "video", "active", "📡 در حال دانلود فایل استریم", None,
                 detail="", hb=True)
        proc = subprocess.Popen(cmd, stdout=subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL)
        t0, last_ui, last_hb = time.time(), 0.0, 0.0
        while proc.poll() is None:
            if time.time() - t0 > 3000:
                proc.kill()
                raise RuntimeError("دانلود فایل استریم ناموفق بود؛ لینک را دوباره با /stream بفرستید.")
            now = time.time()
            if now - last_hb >= 15:
                if hook_hb("downloading").get("stop"):
                    proc.kill()
                    sys.exit(0)
                last_hb = now
            if now - last_ui >= 4:
                done = out.stat().st_size if out.exists() else 0
                speed = done / max(1.0, now - t0)
                # Real % only when the captured size is known.
                edit_progress(job["chat_id"], job["msg_id"], job["title"],
                              "📡 در حال دانلود فایل استریم", done, total, speed)
                last_ui = now
            time.sleep(1)
        if proc.returncode != 0 or not out.exists() or out.stat().st_size == 0:
            raise RuntimeError("دانلود فایل استریم ناموفق بود؛ لینک را دوباره با /stream بفرستید.")
        return [out]
    return _ffmpeg_stream(job, spec, out_dir)  # hls / dash / mux


def download_stream(job, cookies_text):
    spec = (job.get("opts") or {}).get("stream") or {}
    stype = spec.get("type") or "ytdlp"
    # Captured direct stream -> download it directly, no yt-dlp extractor.
    if stype in ("hls", "dash", "file", "mux") and spec.get("url"):
        try:
            return _direct_stream_download(job, spec)
        except RuntimeError:
            # Token may have expired: re-sniff the page once and retry direct.
            try:
                cands, _t, cookie = sniff_stream(job["url"])
                opts = enrich_stream_candidates(cands, cookie)
            except Exception:
                opts = []
            label = spec.get("label")
            match = next((o for o in opts if o["label"] == label), None) or (opts[0] if opts else None)
            if match:
                return _direct_stream_download(job, match["spec"])
            raise
    # Legacy / no direct URL: yt-dlp on the page, but on extractor failure
    # fall back to browser re-sniff + direct download; short Persian error.
    try:
        job2 = dict(job)
        job2["opts"] = {**(job.get("opts") or {}), "format": spec.get("format") or "bv*+ba/b", "mode": "video"}
        return download_with_ytdlp(job2, cookies_text)
    except Exception:
        try:
            cands, _t, cookie = sniff_stream(job["url"])
            opts = enrich_stream_candidates(cands, cookie)
        except Exception:
            opts = []
        label = spec.get("label")
        match = next((o for o in opts if o["label"] == label), None) or (opts[0] if opts else None)
        if match:
            return _direct_stream_download(job, match["spec"])
        raise RuntimeError("دانلود این استریم ناموفق بود. لینک صفحه را دوباره با /stream بفرستید.")


# ---------------- Fast Parallel File -> Direct Link (Telethon) ----------------
def dl_sig(mfid, exp):
    return hashlib.sha256(f"dl:{BOT_TOKEN}:{mfid}:{exp}".encode()).hexdigest()[:20]


def b64url(s):
    return base64.urlsafe_b64encode(s.encode()).decode().rstrip("=")


async def open_senders(client, dc_id, n):
    from telethon.network import MTProtoSender
    from telethon.tl import functions
    from telethon.tl.alltlobjects import LAYER

    dc = await client._get_dc(dc_id)
    same = dc_id == client.session.dc_id
    auth = None if same else await client(functions.auth.ExportAuthorizationRequest(dc_id))

    async def one():
        s = MTProtoSender(client.session.auth_key if same else None, loggers=client._log)
        await s.connect(client._connection(dc.ip_address, dc.port, dc.id, loggers=client._log, proxy=client._proxy))
        init = copy.copy(client._init_request)
        init.query = (functions.help.GetConfigRequest() if same else
                      functions.auth.ImportAuthorizationRequest(id=auth.id, bytes=auth.bytes))
        try:
            await client._call(s, functions.InvokeWithLayerRequest(LAYER, init))
        except Exception:
            if not same:
                raise
        return s

    return list(await asyncio.gather(*(one() for _ in range(n))))


async def fast_download(client, msg, path, on_progress, on_chunk=None, chunk_parts=0):
    from telethon import errors, utils
    from telethon.tl.functions.upload import GetFileRequest

    try:
        dc_id, location = utils.get_input_location(msg.media)
    except Exception:
        info = utils._get_file_info(msg.media)
        dc_id, location = info.dc_id, info.location

    size = msg.file.size
    parts = math.ceil(size / DOWNLOAD_PART)
    queue = asyncio.Queue()
    for i in range(parts):
        queue.put_nowait(i)
    got = {"bytes": 0}
    left = ([min(chunk_parts, parts - k * chunk_parts) for k in range(math.ceil(parts / chunk_parts))]
            if chunk_parts else [])
    with open(path, "wb") as f:
        f.truncate(size)

    async def worker(s):
        with open(path, "r+b") as f:
            while True:
                try:
                    i = queue.get_nowait()
                except asyncio.QueueEmpty:
                    return
                req = GetFileRequest(location, offset=i * DOWNLOAD_PART, limit=DOWNLOAD_PART)
                for attempt in range(6):
                    try:
                        res = await client._call(s, req)
                        break
                    except errors.FloodWaitError as e:
                        await asyncio.sleep(e.seconds + 1)
                    except Exception:
                        if attempt == 5:
                            raise
                        await asyncio.sleep(2)
                f.seek(i * DOWNLOAD_PART)
                f.write(res.bytes)
                f.flush()
                got["bytes"] += len(res.bytes)
                on_progress(got["bytes"], size)
                if left:
                    k = i // chunk_parts
                    left[k] -= 1
                    if left[k] == 0 and on_chunk:
                        on_chunk(k)

    senders = []
    try:
        senders = await open_senders(client, dc_id, min(16 if size > 100 * MiB else 8, parts))
        await asyncio.gather(*(worker(s) for s in senders))
    finally:
        for s in senders:
            try:
                await s.disconnect()
            except Exception:
                pass


async def run_tolink(job, store_chat, link_hours):
    from telethon import TelegramClient

    if not store_chat:
        raise RuntimeError("کانال ذخیره (STORE_CHAT) تنظیم نشده است.")

    client = TelegramClient(str(WORK / "tg_dl"), API_ID, API_HASH)
    await client.start(bot_token=BOT_TOKEN)
    loop = asyncio.get_running_loop()
    pool = ThreadPoolExecutor(4)

    try:
        msg = await client.get_messages(None, ids=int(job["rid"]))
        if not msg or not msg.file:
            raise RuntimeError("فایل پیام پیدا نشد.")

        size = msg.file.size or 0
        kind = "video" if msg.video else "photo" if msg.photo else "audio" if msg.audio else "file"
        raw_name = msg.file.name or f"{kind}_{msg.id}{msg.file.ext or ''}"
        final_name = safe_filename(raw_name, msg.file.mime_type or "", msg.file.ext or "")
        fpath = WORK / final_name

        n = max(1, math.ceil(size / CHUNK))
        out = [None] * n
        futures = {}
        t0 = time.time()
        last_ui = [0.0]

        def send_chunk(i):
            with open(fpath, "rb") as f:
                f.seek(i * CHUNK)
                data = f.read(CHUNK)
            m = bot_call(
                "sendDocument",
                {"chat_id": store_chat, "disable_notification": "true", "disable_content_type_detection": "true"},
                {"document": (f"{i:04d}.bin", data, "application/octet-stream")},
            )
            out[i] = (m["document"]["file_id"], m["message_id"], m["document"].get("file_size") or len(data))

        def ready(i):
            if i not in futures:
                futures[i] = loop.run_in_executor(pool, send_chunk, i)

        def on_progress(done, total):
            now = time.time()
            if now - last_ui[0] >= 4:
                sp = done / max(1.0, now - t0)
                posted = sum(1 for x in out if x)
                edit_progress(job["chat_id"], job["msg_id"], final_name,
                              f"📥 دریافت موازی از تلگرام (تکه‌های آماده: {posted}/{n})...", done, total, sp)
                hook_hb("downloading")
                last_ui[0] = now

        fast_ok = False
        if size > 20 * MiB:
            try:
                await fast_download(client, msg, fpath, on_progress, on_chunk=ready, chunk_parts=CHUNK // DOWNLOAD_PART)
                fast_ok = True
            except Exception:
                if futures:
                    await asyncio.gather(*futures.values())
                futures.clear()
                out = [None] * n

        if not fast_ok:
            await client.download_media(msg, file=str(fpath), progress_callback=on_progress)
            size = fpath.stat().st_size

        for i in range(n):
            ready(i)

        t1 = time.time()
        while not all(f.done() for f in futures.values()):
            posted = sum(1 for x in out if x)
            done_b = min(size, posted * CHUNK)
            sp = done_b / max(1.0, time.time() - t1)
            edit_progress(job["chat_id"], job["msg_id"], final_name,
                          f"🧩 در حال تکمیل ساخت لینک ({posted}/{n} تکه)...", done_b, size, sp)
            hook_hb("uploading")
            await asyncio.sleep(3)

        await asyncio.gather(*futures.values())
    finally:
        pool.shutdown(wait=False, cancel_futures=True)
        await client.disconnect()

    with ThreadPoolExecutor(8) as gpool:
        paths = list(gpool.map(lambda c: bot_call("getFile", {"file_id": c[0]})["file_path"], out))

    hrs = int(link_hours)
    exp = NEVER_SEC if hrs == 0 else int(time.time() + hrs * 3600)
    exp_line = "" if hrs == 0 else f"⏳ اعتبار لینک: <code>{hrs} ساعت (حذف خودکار)</code>\n"

    manifest = {"v": 1, "n": final_name, "s": size, "c": CHUNK, "e": exp,
                "p": [[p, c[0], c[2]] for p, c in zip(paths, out)]}
    mres = bot_call(
        "sendDocument",
        {"chat_id": store_chat, "disable_notification": "true", "disable_content_type_detection": "true"},
        {"document": ("manifest.json", json.dumps(manifest).encode(), "application/json")},
    )
    mfid = mres["document"]["file_id"]
    mpath = bot_call("getFile", {"file_id": mfid})["file_path"]

    link = f"{DL_BASE}/dl/{exp}/{dl_sig(mfid, exp)}/{mfid}/{b64url(mpath)}/{urllib.parse.quote(final_name)}"
    msg_ids = [c[1] for c in out] + [mres["message_id"]]

    requests.post(
        f"https://api.telegram.org/bot{BOT_TOKEN}/sendMessage",
        json={
            "chat_id": job["chat_id"],
            "reply_to_message_id": job["rid"],
            "parse_mode": "HTML",
            "link_preview_options": {"is_disabled": True},
            "text": (
                f"🔗 <b>لینک دانلود مستقیم آماده شد!</b>\n\n"
                f"📄 <code>{final_name}</code>\n"
                f"📦 حجم: <code>{human_size(size)}</code>\n"
                f"{exp_line}\n"
                f"<code>{link}</code>"
            ),
            "reply_markup": {"inline_keyboard": [[{"text": "⬇️ دانلود مستقیم", "url": link}]]},
        },
        timeout=15,
    )
    requests.post(
        f"https://api.telegram.org/bot{BOT_TOKEN}/deleteMessage",
        json={"chat_id": job["chat_id"], "message_id": job["msg_id"]},
        timeout=15,
    )
    hook("/hook/link_done", {"chat": store_chat, "ids": msg_ids, "exp": exp})


# ---------------- Aria2 Downloader ----------------
class Aria2:
    def __init__(self, dl_dir):
        self.secret = secrets.token_hex(8)
        self.port = 6800 + secrets.randbelow(400)
        dl_dir.mkdir(parents=True, exist_ok=True)
        cmd = [
            "aria2c", "--enable-rpc", f"--rpc-listen-port={self.port}",
            f"--rpc-secret={self.secret}", f"--dir={dl_dir}",
            "--quiet=true", "--file-allocation=none", "--check-certificate=false",
            "--seed-time=0", "--enable-dht=true", "--bt-enable-lpd=true",
            "--bt-max-peers=300", "--bt-request-peer-speed-limit=10M",
            "--bt-tracker=udp://tracker.opentrackr.org:1337/announce,udp://open.stealth.si:80/announce,udp://tracker.torrent.eu.org:451/announce,udp://exodus.desync.com:6969/announce,udp://tracker.moeking.me:6969/announce", "--content-disposition-default-utf8=true",
        ]
        self.proc = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        for _ in range(40):
            try:
                self.call("getVersion")
                return
            except Exception:
                time.sleep(0.25)
        raise RuntimeError("aria2c failed to start")

    def call(self, method, *params):
        body = json.dumps({
            "jsonrpc": "2.0", "id": "1", "method": f"aria2.{method}",
            "params": [f"token:{self.secret}", *params],
        }).encode()
        req = urllib.request.Request(
            f"http://127.0.0.1:{self.port}/jsonrpc",
            data=body, headers={"Content-Type": "application/json"},
        )
        with urllib.request.urlopen(req, timeout=20) as r:
            res = json.loads(r.read())
        if "error" in res:
            raise RuntimeError(res["error"]["message"])
        return res["result"]

    def close(self):
        try:
            self.call("forceShutdown")
        except Exception:
            pass
        self.proc.kill()



def download_direct_requests(job, aria_err=""):
    """Fallback direct download with browser-like headers (no HEAD: some
    hosts answer 410 to HEAD/range probes but serve GET fine)."""
    dl_dir = WORK / "dl"
    dl_dir.mkdir(parents=True, exist_ok=True)
    url = job["url"]
    origin = "{0.scheme}://{0.netloc}/".format(urllib.parse.urlparse(url))
    headers = {"User-Agent": STREAM_UA, "Accept": "*/*",
               "Accept-Language": "en-US,en;q=0.9", "Referer": origin}
    last = aria_err
    for attempt in (1, 2):
        try:
            with requests.get(url, headers=headers, stream=True,
                              timeout=(20, 120), allow_redirects=True) as r:
                host = urllib.parse.urlparse(r.url).netloc
                print(f"[dl] requests attempt={attempt} status={r.status_code} host={host}", flush=True)
                if r.status_code != 200:
                    last = f"requests status={r.status_code} host={host}"
                    continue
                name = job.get("custom_name")
                if not name:
                    cd = r.headers.get("content-disposition", "")
                    m = re.search(r'filename\*?=(?:UTF-8\'\')?"?([^";]+)', cd)
                    name = urllib.parse.unquote(m.group(1)) if m else \
                        urllib.parse.unquote(urllib.parse.urlparse(r.url).path.rsplit("/", 1)[-1]) or "file.mp4"
                out = dl_dir / safe_filename(name, fallback_ext=".mp4")
                total = int(r.headers.get("content-length") or 0)
                done, last_ui, last_hb = 0, 0.0, 0.0
                t0 = time.time()
                with open(out, "wb") as f:
                    for chunk in r.iter_content(1024 * 256):
                        if not chunk:
                            continue
                        f.write(chunk)
                        done += len(chunk)
                        now = time.time()
                        if now - last_hb >= 15:
                            if hook_hb("downloading").get("stop"):
                                sys.exit(0)
                            last_hb = now
                        if now - last_ui >= 4:
                            speed = done / max(1.0, now - t0)
                            edit_progress(job["chat_id"], job["msg_id"],
                                          job.get("custom_name") or job["title"],
                                          "⬇️ در حال دانلود لینک مستقیم", done, total, speed, None)
                            last_ui = now
                if done > 0:
                    return [out]
                last = "requests: empty body"
        except SystemExit:
            raise
        except Exception as e:
            last = f"requests {type(e).__name__}: {str(e)[:120]}"
            print(f"[dl] {last}", flush=True)
        time.sleep(2)
    raise RuntimeError(f"دانلود لینک مستقیم ناموفق بود ({last}). "
                       "اگر لینک نیاز به لاگین/کوکی دارد، از مرورگر کوکی بفرستید.")


def download_with_aria2(job, cfg):
    dl_dir = WORK / "dl"
    a = Aria2(dl_dir)
    try:
        if KIND == "dl":
            threads = max(1, min(16, int(cfg.get("threads", 8))))
            origin = "{0.scheme}://{0.netloc}/".format(urllib.parse.urlparse(job["url"]))
            # Many file hosts 403/410 aria2's default UA / missing Referer
            # (hotlink protection) while the same link works in a browser.
            opts = {"split": str(threads), "max-connection-per-server": str(threads), "min-split-size": "1M",
                    "user-agent": STREAM_UA, "referer": origin,
                    "header": ["Accept: */*", "Accept-Language: en-US,en;q=0.9"]}
            if job.get("custom_name"):
                # Safe temp name only; the true filename is set before upload.
                opts["out"] = safe_filename(job["custom_name"], fallback_ext=".mp4")
            gid = a.call("addUri", [job["url"]], opts)
        else:
            if job.get("torrent_file_id"):
                gf = requests.get(f"https://api.telegram.org/bot{BOT_TOKEN}/getFile",
                                  params={"file_id": job["torrent_file_id"]}, timeout=20).json()
                fpath = gf["result"]["file_path"]
                tdata = requests.get(f"https://api.telegram.org/file/bot{BOT_TOKEN}/{fpath}", timeout=30).content
                gid = a.call("addTorrent", base64.b64encode(tdata).decode(), [], {})
            else:
                gid = a.call("addUri", [job["url"]], {})

        last_ui, last_hb = 0.0, 0.0
        keys = ["status", "totalLength", "completedLength", "downloadSpeed",
                "connections", "errorMessage", "followedBy", "files", "bittorrent"]

        while True:
            time.sleep(1.5)
            st = a.call("tellStatus", gid, keys)
            status = st["status"]
            if status == "complete" and st.get("followedBy"):
                gid = st["followedBy"][0]
                continue
            if status == "complete":
                break
            if status == "error":
                err = st.get("errorMessage") or "aria2 download error"
                if KIND == "dl":
                    print(f"[dl] aria2 failed ({err}); falling back to requests", flush=True)
                    a.close()
                    return download_direct_requests(job, err)
                raise RuntimeError(err)

            now = time.time()
            if now - last_hb >= 15:
                r = hook_hb("downloading")
                if r.get("stop"):
                    sys.exit(0)
                last_hb = now

            if now - last_ui >= 4:
                total = int(st.get("totalLength") or 0)
                done = int(st.get("completedLength") or 0)
                speed = float(st.get("downloadSpeed") or 0)
                peers = int(st.get("connections") or 0) if KIND == "tr" else None
                name = job.get("custom_name") or ((st.get("bittorrent") or {}).get("info") or {}).get("name") or job["title"]
                if KIND == "tr" and not total:
                    stage = "🧲 در حال گرفتن اطلاعات تورنت"
                elif KIND == "tr":
                    stage = "🧲 در حال دانلود تورنت"
                else:
                    stage = "⬇️ در حال دانلود لینک مستقیم"
                edit_progress(job["chat_id"], job["msg_id"], name, stage, done, total, speed, peers)
                last_ui = now

        files = []
        for f in st.get("files") or []:
            p = Path(f.get("path", ""))
            if p.exists() and p.is_file() and p.stat().st_size > 0 and not p.name.endswith(".aria2"):
                files.append(p)
        return files
    finally:
        a.close()


# ---------------- Video Info & Vertical 15-Shot Contact Sheet ----------------
def probe_video(path: Path):
    cmd = ["ffprobe", "-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", str(path)]
    out = subprocess.check_output(cmd, text=True)
    data = json.loads(out)
    fmt = data.get("format") or {}
    dur = float(fmt.get("duration") or 0)
    vstream = next((s for s in data.get("streams", []) if s.get("codec_type") == "video"), {})
    astream = next((s for s in data.get("streams", []) if s.get("codec_type") == "audio"), {})
    w = int(vstream.get("width") or 1280)
    h = int(vstream.get("height") or 720)
    vcodec = (vstream.get("codec_name") or "H264").upper()
    acodec = (astream.get("codec_name") or "AAC").upper()
    fps = 30.0
    try:
        num, den = (vstream.get("avg_frame_rate") or "30/1").split("/")
        fps = float(num) / max(1.0, float(den))
    except Exception:
        pass
    return {"duration": dur, "width": w, "height": h, "vcodec": vcodec, "acodec": acodec,
            "size": path.stat().st_size, "has_audio": bool(astream),
            "fps": fps if 1 <= fps <= 120 else 30.0,
            "pix_fmt": vstream.get("pix_fmt") or "yuv420p",
            "sample_rate": int(astream.get("sample_rate") or 48000),
            "channels": int(astream.get("channels") or 2)}


def load_font(size, bold=False, black=False):
    if black:
        names = ["Vazirmatn-Black.ttf", "Vazirmatn-ExtraBold.ttf", "Vazirmatn-Bold.ttf"]
    elif bold:
        names = ["Vazirmatn-Bold.ttf", "Vazirmatn-SemiBold.ttf"]
    else:
        names = ["Vazirmatn-Regular.ttf", "Vazirmatn-Medium.ttf"]
    # The workflow downloads Vazirmatn into ~/.fonts; the apt package
    # would put it under /usr/share. Check both before falling back.
    font_dirs = [
        os.path.expanduser("~/.fonts"),
        os.path.expanduser("~/.local/share/fonts"),
        "/usr/share/fonts/truetype/vazirmatn",
    ]
    candidates = [f"{d}/{n}" for n in names for d in font_dirs] + [
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf" if (bold or black)
        else "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    ]
    for p in candidates:
        if os.path.exists(p):
            return ImageFont.truetype(p, size)
    return ImageFont.load_default()


def shape_text(text):
    """Return text ready for Pillow's draw.text.

    Pillow built with libraqm shapes Arabic script and applies the bidi
    algorithm itself, so it must receive logical-order text. Feeding it
    arabic_reshaper/python-bidi output (already visual order) makes raqm
    reorder it a second time and Persian titles come out reversed.
    Pre-shape only when libraqm is unavailable.
    """
    text = str(text or "")
    if not re.search(r"[\u0600-\u06FF]", text):
        return text
    try:
        if features.check("raqm"):
            return text
    except Exception:
        pass
    return get_display(arabic_reshaper.reshape(text))


def fit_display_title(draw, text, font, max_w):
    """Shape a contact-sheet title, truncating the logical text first.

    Truncation must happen before shaping: cutting visual-order text
    removes the start of a Persian title instead of its end.
    """
    logical = str(text or "").strip() or "فیلم"

    def width(s):
        bbox = draw.textbbox((0, 0), shape_text(s), font=font)
        return bbox[2] - bbox[0]

    if width(logical) <= max_w:
        return shape_text(logical)

    def ellipsis(s):
        # A trailing ellipsis is direction-neutral: after a Persian run
        # inside an LTR title, bidi would park it at the visual start of
        # the Persian text. A right-to-left mark keeps it at the logical
        # end, where the reader actually finishes.
        for ch in reversed(s):
            if "\u0600" <= ch <= "\u06ff":
                return "…\u200f"
            if ch.isalnum():
                return "…"
        return "…"

    while len(logical) > 1:
        logical = logical[:-2].rstrip()
        candidate = logical + ellipsis(logical)
        if width(candidate) <= max_w:
            return shape_text(candidate)
    return shape_text("…")


def fmt_ts(sec):
    sec = max(0, int(sec or 0))
    h, m, s = sec // 3600, (sec % 3600) // 60, sec % 60
    return f"{h}:{m:02d}:{s:02d}" if h else f"{m:02d}:{s:02d}"


def quality_label(h):
    for q in (2160, 1440, 1080, 720, 480, 360, 240):
        if h >= q - 40:
            return f"{q}p"
    return f"{h}p"


def _extract_frame(video_path, t, out_path, w, h):
    subprocess.run(
        ["ffmpeg", "-y", "-ss", f"{t:.2f}", "-i", str(video_path),
         "-frames:v", "1", "-q:v", "2", "-vf",
         f"scale={w}:{h}:force_original_aspect_ratio=increase,crop={w}:{h}",
         str(out_path)],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=120,
    )
    return out_path


def _rounded(img, radius=16):
    mask = Image.new("L", img.size, 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, img.size[0] - 1, img.size[1] - 1], radius, fill=255)
    out = Image.new("RGBA", img.size)
    out.paste(img.convert("RGB"), (0, 0))
    out.putalpha(mask)
    return out


def _lerp(a, b, t):
    return tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(3))


def _header_banner(width):
    """Carter's approved Janfada header banner (assets/header-janfada.b64),
    scaled to the sheet width with high-quality resampling."""
    try:
        asset = Path(__file__).resolve().parent.parent / "assets" / "header-janfada.b64"
        raw = WORK / "header-janfada.png"
        raw.write_bytes(base64.b64decode(asset.read_text().strip()))
        with Image.open(raw) as im:
            banner = im.convert("RGB")
        h = round(banner.height * width / banner.width)
        return banner.resize((width, h), Image.LANCZOS)
    except Exception:
        return Image.new("RGB", (width, round(width * 260 / 1912)), (16, 14, 72))


def _draw_film_info_box(draw, box, info, dur):
    """FILM INFO box in the banner's empty middle (approved preview-13 style)."""
    x0, y0, x1, y1 = box
    gold = (202, 172, 102)
    draw.rounded_rectangle([x0, y0, x1, y1], 18, fill=(13, 12, 56, 255),
                           outline=gold, width=3)
    title_h = 50
    # title band (clipped to the rounded box by overdrawing corners' radius)
    draw.rounded_rectangle([x0 + 2, y0 + 2, x1 - 2, y0 + title_h], 16,
                           fill=(57, 31, 138, 255))
    draw.rectangle([x0 + 2, y0 + title_h - 16, x1 - 2, y0 + title_h],
                   fill=(57, 31, 138, 255))
    draw.line([(x0 + 2, y0 + title_h), (x1 - 2, y0 + title_h)], fill=gold, width=2)
    draw.text(((x0 + x1) / 2, y0 + title_h / 2 + 2), "F I L M   I N F O",
              font=load_font(30, bold=True), fill=(240, 205, 120), anchor="mm")
    rows = [
        ("Duration:", fmt_ts(dur)),
        ("Size:", human_size(info["size"])),
        ("Resolution:", f"{info['width']}x{info['height']} \u2022 {quality_label(info['height'])}"),
        ("Codec:", f"{info['vcodec']} / {info['acodec']}"),
    ]
    label_font = load_font(30)
    value_font = load_font(33, bold=True)
    top = y0 + title_h
    row_h = (y1 - top) / len(rows)
    for i, (label, value) in enumerate(rows):
        cy = top + row_h * (i + 0.5)
        if i:
            draw.line([(x0 + 18, top + row_h * i), (x1 - 18, top + row_h * i)],
                      fill=(255, 255, 255, 30), width=1)
        draw.text((x0 + 26, cy), label, font=label_font,
                  fill=(195, 205, 240), anchor="lm")
        draw.text((x1 - 26, cy), value, font=value_font,
                  fill=(255, 255, 255), anchor="rm")


def make_contact_sheet(video_path: Path, info: dict, display_title: str, on_progress=None):
    """30-frame contact sheet, 5 cols x 6 rows, Full HD 1920 wide.

    Header: Carter's approved Janfada banner (preview-13) with a dynamic
    FILM INFO box; filename strip below it; no footer texts."""
    dur = max(1.0, info["duration"])
    cols, rows = 5, 6
    count = cols * rows
    canvas_w = 1920
    margin, gap = 30, 15
    tw = (canvas_w - margin * 2 - (cols - 1) * gap) // cols   # 360
    th = round(tw * 9 / 16)                                    # 202
    banner = _header_banner(canvas_w)
    banner_h = banner.height
    title_h = 72
    header_h = banner_h + title_h
    footer_h = 30
    canvas_h = header_h + rows * th + (rows - 1) * gap + footer_h

    shots_dir = WORK / "shots"
    shots_dir.mkdir(exist_ok=True)
    times = [(i + 0.5) * dur / count for i in range(count)]
    shot_paths = [shots_dir / f"s_{i:02d}.jpg" for i in range(count)]
    # Real percentage: frames actually extracted / 30.
    from concurrent.futures import as_completed as _as_completed
    with ThreadPoolExecutor(max_workers=6) as pool:
        futures = [pool.submit(_extract_frame, video_path, t, sp, tw, th)
                   for t, sp in zip(times, shot_paths)]
        for done_n, _fut in enumerate(_as_completed(futures), 1):
            if on_progress:
                on_progress(done_n * 100.0 / count)

    img = Image.new("RGB", (canvas_w, canvas_h), (11, 13, 22))
    img.paste(banner, (0, 0))
    draw = ImageDraw.Draw(img, "RGBA")

    # FILM INFO box over the banner's empty middle (preview-13 position,
    # measured on the 1912-wide banner and scaled to this canvas)
    sx = canvas_w / 1912
    sy = banner_h / 260
    _draw_film_info_box(draw, (904 * sx, 19 * sy, 1516 * sx, 241 * sy), info, dur)

    # filename strip under the banner
    draw.rectangle([0, banner_h, canvas_w, header_h], fill=(13, 12, 56, 255))
    title_font = load_font(38, bold=True)
    max_w = canvas_w - margin * 2
    title = fit_display_title(draw, display_title, title_font, max_w)
    draw.text((canvas_w / 2, banner_h + title_h / 2), title, font=title_font,
              fill=(255, 255, 255), anchor="mm")

    ts_font = load_font(21, bold=True)
    num_font = load_font(19, bold=True)
    for i in range(count):
        r, c = divmod(i, cols)
        x = margin + c * (tw + gap)
        y = header_h + r * (th + gap)
        if shot_paths[i].exists() and shot_paths[i].stat().st_size > 0:
            with Image.open(shot_paths[i]) as fr:
                frame = _rounded(fr.convert("RGB").resize((tw, th), Image.LANCZOS), 16)
            img.paste(frame, (x, y), frame)
        else:
            draw.rounded_rectangle([x, y, x + tw, y + th], 16, fill=(30, 34, 48, 255))
        draw.rounded_rectangle([x, y, x + tw - 1, y + th - 1], 16,
                               outline=(255, 255, 255, 52), width=1)
        draw.rounded_rectangle([x + tw - 54, y + 10, x + tw - 10, y + 42], 16, fill=(0, 0, 0, 138))
        draw.text((x + tw - 32, y + 26), f"{i + 1:02d}", font=num_font,
                  fill=(255, 255, 255), anchor="mm")
        draw.rounded_rectangle([x + 10, y + th - 44, x + 100, y + th - 10], 17, fill=(0, 0, 0, 150))
        draw.text((x + 55, y + th - 27), fmt_ts(times[i]), font=ts_font,
                  fill=(255, 255, 255), anchor="mm")

    sheet_path = WORK / f"{video_path.stem}_sheet.jpg"
    img.save(sheet_path, "JPEG", quality=96, subsampling=0, optimize=True)

    # default video thumb: a frame from ~10% into the film, 320x180, <200KB
    thumb_path = None
    for cand in (shot_paths[2], shot_paths[0], shot_paths[count // 2]):
        if cand.exists() and cand.stat().st_size > 0:
            thumb_path = WORK / "default_thumb.jpg"
            with Image.open(cand) as fr:
                fr.convert("RGB").resize((320, 180), Image.LANCZOS).save(
                    thumb_path, "JPEG", quality=88, subsampling=0)
            break
    return sheet_path, thumb_path



# ---------------- Filename, Cover & Teaser ----------------
def sanitize_custom_name(name, ext):
    """True Telegram filename: sanitized stem + the original extension."""
    ext = (ext or ".mp4").lower()
    if not ext.startswith("."):
        ext = "." + ext
    stem = str(name or "").strip()
    known = os.path.splitext(stem)[1].lower()
    if known in KNOWN_EXT:
        stem = stem[: -len(known)]
    stem = re.sub(r'[\\/:*?"<>|\x00-\x1f\r\n]', "_", stem)
    stem = re.sub(r"\s+", " ", stem).strip(" ._") or "video"
    return stem[:200].strip() + ext


def rename_for_upload(fpath: Path, custom_name: str, force_ext: str = ""):
    """True filename before upload. force_ext (Phase 2: always .mp4 when a
    NaughtyBlog link was given) replaces the source suffix by RENAME ONLY;
    the film is never re-encoded to change its extension."""
    force_ext = (force_ext or "").lower()
    if force_ext and not force_ext.startswith("."):
        force_ext = "." + force_ext
    if not custom_name:
        if not force_ext or fpath.suffix.lower() == force_ext:
            return fpath
        target = fpath.with_name(fpath.stem + force_ext)
    else:
        target = fpath.with_name(
            sanitize_custom_name(custom_name, force_ext or fpath.suffix))
    if target == fpath:
        return fpath
    if target.exists():
        target = fpath.with_name(target.stem + "_1" + target.suffix)
    os.replace(fpath, target)
    return target


def make_cover_images(src_path: Path):
    """Center-crop 16:9 -> 1280x720 cover + 320x180 thumb (<200KB)."""
    with Image.open(src_path) as im:
        im = ImageOps.exif_transpose(im).convert("RGB")
        w, h = im.size
        target_ratio = 16 / 9
        if w / h > target_ratio:
            nw = int(h * target_ratio)
            box = ((w - nw) // 2, 0, (w - nw) // 2 + nw, h)
        else:
            nh = int(w / target_ratio)
            box = (0, (h - nh) // 2, w, (h - nh) // 2 + nh)
        cropped = im.crop(box)
    cover = WORK / "custom_cover.jpg"
    thumb = WORK / "custom_thumb.jpg"
    cropped.resize((1280, 720)).save(cover, "JPEG", quality=88)
    quality = 85
    while True:
        cropped.resize((320, 180)).save(thumb, "JPEG", quality=quality)
        if thumb.stat().st_size < 200 * 1024 or quality <= 40:
            break
        quality -= 15
    return cover, thumb


def download_custom_cover(file_id):
    gf = requests.get(f"https://api.telegram.org/bot{BOT_TOKEN}/getFile",
                      params={"file_id": file_id}, timeout=30).json()
    file_path = (gf.get("result") or {}).get("file_path")
    if not gf.get("ok") or not file_path:
        raise RuntimeError("cover getFile failed")
    data = requests.get(f"https://api.telegram.org/file/bot{BOT_TOKEN}/{file_path}", timeout=60).content
    raw = WORK / "cover_raw"
    raw.write_bytes(data)
    return make_cover_images(raw)


def auto_cover_images():
    asset = Path(__file__).resolve().parent.parent / "assets" / "janfada-cover.b64"
    raw = WORK / "cover_raw"
    raw.write_bytes(base64.b64decode(asset.read_text().strip()))
    return make_cover_images(raw)


def make_teaser(video_path: Path, info: dict, on_progress=None):
    """30s video teaser: 5 clips x 6s, hard cuts, original audio, <=854px wide.
    Each clip is a separate fast-seek (-ss before -i) input, so we decode only
    the 30s we need instead of decoding the whole film up to the last clip
    (very slow with AV1 sources)."""
    dur = float(info.get("duration") or 0)
    if dur < 25:
        return None
    clip = min(6.0, max(2.0, dur / 5))
    centers = [0.05, 0.25, 0.45, 0.65, 0.85]
    starts = [min(max(dur * c - clip / 2, 0.0), max(0.0, dur - clip)) for c in centers]
    out = WORK / f"{video_path.stem}_teaser.mp4"
    inputs, vparts, aparts = [], [], []
    for i, st in enumerate(starts):
        inputs += ["-ss", f"{st:.2f}", "-t", f"{clip:.2f}", "-i", str(video_path)]
        vparts.append(
            f"[{i}:v]setpts=PTS-STARTPTS,"
            f"scale='min(854,iw)':-2:flags=lanczos,fps=30,format=yuv420p[v{i}]"
        )
        if info.get("has_audio"):
            aparts.append(f"[{i}:a]asetpts=PTS-STARTPTS,aresample=48000[a{i}]")
    n = len(starts)
    if info.get("has_audio"):
        graph = ";".join(vparts + aparts +
                         ["".join(f"[v{i}][a{i}]" for i in range(n)) + f"concat=n={n}:v=1:a=1[v][a]"])
        cmd = ["ffmpeg", "-y", *inputs, "-filter_complex", graph,
               "-map", "[v]", "-map", "[a]"]
    else:
        graph = ";".join(vparts +
                         ["".join(f"[v{i}]" for i in range(n)) + f"concat=n={n}:v=1:a=0[v]"])
        cmd = ["ffmpeg", "-y", *inputs,
               "-f", "lavfi", "-t", f"{clip * n:.2f}", "-i", "anullsrc=channel_layout=stereo:sample_rate=48000",
               "-filter_complex", graph, "-map", "[v]", "-map", f"{n}:a"]
    cmd += ["-c:v", "libx264", "-preset", "veryfast", "-crf", "24",
            "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", str(out)]
    # Real percentage: ffmpeg out_time / teaser length (clip*n).
    total_sec = clip * n
    proc = subprocess.Popen(["ffmpeg", "-hide_banner", "-loglevel", "error",
                             "-progress", "pipe:1"] + cmd[1:],
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            text=True, bufsize=1, errors="replace")
    try:
        for raw in proc.stdout:
            pct = parse_ffmpeg_progress(raw.strip(), total_sec)
            if pct is not None and on_progress:
                on_progress(pct)
        _out, err = proc.communicate(timeout=900)
    except subprocess.TimeoutExpired:
        proc.kill()
        raise RuntimeError("teaser failed: timeout")
    if proc.returncode != 0 or not out.exists() or out.stat().st_size == 0:
        raise RuntimeError("teaser failed: " + (err or "")[-300:])
    return out


def parse_ffmpeg_progress(line, total_sec):
    """ffmpeg -progress out_time_ms -> real percent, else None."""
    if not line.startswith("out_time_ms=") or not total_sec:
        return None
    try:
        done_sec = int(line.split("=", 1)[1]) / 1e6
    except Exception:
        return None
    return max(0.0, min(100.0, done_sec * 100.0 / total_sec))


def _asset_video(name):
    asset = Path(__file__).resolve().parent.parent / "assets" / name
    out = WORK / name.replace(".b64", ".mp4")
    out.write_bytes(base64.b64decode(asset.read_text().strip()))
    return out



_ENCODERS = None
def _has_encoder(name):
    global _ENCODERS
    if _ENCODERS is None:
        try:
            _ENCODERS = subprocess.check_output(
                ["ffmpeg", "-hide_banner", "-encoders"], text=True, timeout=30)
        except Exception:
            _ENCODERS = ""
    return f" {name} " in _ENCODERS or f" {name}\n" in _ENCODERS


def _segment_encoders(info):
    """Encoder args to make short segments (intro/outro/watermark spots) in the
    SAME codec as the film, so the film itself is stream-copied untouched
    (glued) instead of re-encoded. Returns (video_args, audio_args) or None."""
    vc = (info.get("vcodec") or "").upper()
    if vc == "H264":
        v = ["-c:v", "libx264", "-preset", "veryfast", "-crf", "18"]
    elif vc in ("HEVC", "H265"):
        if not _has_encoder("libx265"):
            return None
        v = ["-c:v", "libx265", "-preset", "veryfast", "-crf", "20",
             "-tag:v", "hvc1"]
    elif vc == "AV1":
        if _has_encoder("libsvtav1"):
            v = ["-c:v", "libsvtav1", "-preset", "12", "-crf", "32"]
        elif _has_encoder("libaom-av1"):
            v = ["-c:v", "libaom-av1", "-cpu-used", "8", "-crf", "32", "-b:v", "0"]
        else:
            return None
    elif vc == "VP9":
        if not _has_encoder("libvpx-vp9"):
            return None
        v = ["-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "8",
             "-crf", "32", "-b:v", "0"]
    else:
        return None
    # Cap segment bitrate near source bitrate so short segments cannot
    # balloon the file (CRF-only AV1 spots tripled a test file's size).
    dur = float(info.get("duration") or 0)
    size = float(info.get("size") or 0)
    if dur > 0 and size > 0:
        cap = int(max(300_000, size * 8 / dur * 1.2))
        v = v + ["-b:v", str(cap), "-maxrate", str(int(cap * 1.25)),
                 "-bufsize", str(cap * 2)]
    if not info.get("has_audio"):
        return v, ["-c:a", "aac"]
    ac = (info.get("acodec") or "").upper()
    sr = str(info.get("sample_rate") or 48000)
    ch = str(info.get("channels") or 2)
    if ac == "AAC":
        a = ["-c:a", "aac", "-ar", sr, "-ac", ch, "-b:a", "160k"]
    elif ac == "OPUS":
        a = ["-c:a", "libopus", "-ar", sr, "-ac", ch, "-b:a", "128k"]
    elif ac == "MP3":
        a = ["-c:a", "libmp3lame", "-ar", sr, "-ac", ch, "-b:a", "160k"]
    else:
        return None
    return v, a


def process_branding_fast(video_path: Path, info: dict, opts: dict):
    """Intro/outro only: encode just the short segments to match the film,
    then stream-copy concat. Film quality/size untouched, very fast."""
    enc = _segment_encoders(info)
    if not enc:
        return None
    venc, aenc = enc
    w = int(info.get("width") or 854); h = int(info.get("height") or 480)
    w -= w % 2; h -= h % 2
    fps = info.get("fps") or 30.0
    pix = info.get("pix_fmt") or "yuv420p"
    def segment(asset_name, out_name):
        src = _asset_video(asset_name)
        out = WORK / out_name
        vf = (f"scale={w}:{h}:force_original_aspect_ratio=decrease,"
              f"pad={w}:{h}:(ow-iw)/2:(oh-ih)/2,fps={fps},format={pix},setsar=1")
        cmd = ["ffmpeg", "-y", "-v", "error", "-i", str(src), "-vf", vf,
               *venc, "-video_track_timescale", "30000", *aenc,
               "-movflags", "+faststart", str(out)]
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=600, errors="replace")
        if r.returncode != 0 or not out.exists():
            raise RuntimeError("segment failed: " + (r.stderr or "")[-200:])
        return out
    parts = []
    if opts.get("intro", True):
        parts.append(segment("intro-janfada.b64", "seg_intro.mp4"))
    # film remuxed (copy) to mp4 if needed
    film_mp4 = WORK / "film_copy.mp4"
    r = subprocess.run(["ffmpeg", "-y", "-v", "error", "-i", str(video_path),
                        "-map", "0:v:0", "-map", "0:a:0?", "-c", "copy",
                        "-video_track_timescale", "30000",
                        "-movflags", "+faststart", str(film_mp4)],
                       capture_output=True, text=True, timeout=900, errors="replace")
    if r.returncode != 0 or not film_mp4.exists() or film_mp4.stat().st_size == 0:
        return None
    parts.append(film_mp4)
    if opts.get("outro", True):
        parts.append(segment("outro-janfada.b64", "seg_outro.mp4"))
    list_file = WORK / "concat.txt"
    list_file.write_text("".join(f"file '{p}'\n" for p in parts))
    out = WORK / f"{video_path.stem}_branded.mp4"
    r = subprocess.run(["ffmpeg", "-y", "-v", "error", "-f", "concat", "-safe", "0",
                        "-i", str(list_file), "-c", "copy",
                        "-movflags", "+faststart", str(out)],
                       capture_output=True, text=True, timeout=900, errors="replace")
    if r.returncode != 0 or not out.exists() or out.stat().st_size == 0:
        return None
    # sanity: duration must cover film + segments
    try:
        got = probe_video(out)["duration"]
        want = float(info.get("duration") or 0)
        if want and got < want:
            return None
    except Exception:
        return None
    return out


def watermark_spots(video_path: Path, info: dict, opts: dict):
    """Watermark only at start / middle / end (8s each, fade in/out).
    Only those short segments are re-encoded; the rest is stream-copied,
    so it finishes in seconds and film quality/size stay untouched."""
    enc = _segment_encoders(info)
    if not enc:
        return None
    venc, aenc = enc
    dur = float(info.get("duration") or 0)
    if dur < 40:
        return None
    w = int(info.get("width") or 854); h = int(info.get("height") or 480)
    w -= w % 2; h -= h % 2
    fps = info.get("fps") or 30.0
    sr = info.get("sample_rate") or 48000
    ch = info.get("channels") or 2
    # keyframe times for clean copy boundaries
    try:
        out = subprocess.check_output(
            ["ffprobe", "-v", "quiet", "-select_streams", "v:0",
             "-show_entries", "packet=pts_time,flags", "-of", "csv=p=0", str(video_path)],
            text=True, timeout=300)
        keys = sorted(float(l.split(",")[0]) for l in out.splitlines()
                      if l.strip().endswith("K_") or ",K" in l)
    except Exception:
        keys = []
    def snap(t):
        if not keys:
            return t
        return min(keys, key=lambda k: abs(k - t))
    seg = 8.0
    spots = [(0.0, snap(seg)), (snap(dur / 2 - seg / 2), snap(dur / 2 + seg / 2)),
             (snap(dur - seg), dur)]
    # build alternating parts: (start, end, watermark?)
    parts = []
    cur = 0.0
    for a, b in spots:
        if a > cur + 0.5:
            parts.append((cur, a, False))
        parts.append((max(a, cur), b, True))
        cur = b
    if cur < dur - 0.5:
        parts.append((cur, dur, False))
    wm_asset = Path(__file__).resolve().parent.parent / "assets" / "watermark-janfada.b64"
    wm_img = WORK / "watermark.png"
    wm_img.write_bytes(base64.b64decode(wm_asset.read_text().strip()))
    wm_w = max(90, int(w * 0.15))
    pos = {"tl": "12:12", "tr": "W-w-12:12", "bl": "12:H-h-12", "br": "W-w-12:H-h-12"}.get(
        opts.get("wm_pos") or "tl", "12:12")
    files = []
    for i, (a, b, is_wm) in enumerate(parts):
        out_f = WORK / f"wm_part_{i}.mp4"
        length = b - a
        if length <= 0.2:
            continue
        if is_wm:
            fade_out = max(0.0, length - 1.0)
            graph = (f"[1:v]scale={wm_w}:-2,format=rgba,colorchannelmixer=aa=0.92,"
                     f"fade=t=in:st=0:d=1:alpha=1,fade=t=out:st={fade_out:.2f}:d=1:alpha=1[wm];"
                     f"[0:v]scale={w}:{h},format={info.get('pix_fmt') or 'yuv420p'},setsar=1[base];[base][wm]overlay={pos}:shortest=1[v]")
            cmd = ["ffmpeg", "-y", "-v", "error", "-ss", f"{a:.3f}", "-i", str(video_path),
                   "-loop", "1", "-i", str(wm_img), "-t", f"{length:.3f}",
                   "-filter_complex", graph, "-map", "[v]", "-map", "0:a:0?",
                   *venc, "-r", str(fps), "-video_track_timescale", "30000",
                   *aenc, "-movflags", "+faststart", str(out_f)]
        else:
            cmd = ["ffmpeg", "-y", "-v", "error", "-ss", f"{a:.3f}", "-i", str(video_path),
                   "-t", f"{length:.3f}", "-map", "0:v:0", "-map", "0:a:0?", "-c", "copy",
                   "-video_track_timescale", "30000",
                   "-movflags", "+faststart", str(out_f)]
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=900, errors="replace")
        if r.returncode != 0 or not out_f.exists() or out_f.stat().st_size == 0:
            return None
        files.append(out_f)
    list_file = WORK / "wm_concat.txt"
    list_file.write_text("".join(f"file '{f}'\n" for f in files))
    out = WORK / f"{video_path.stem}_wm.mp4"
    r = subprocess.run(["ffmpeg", "-y", "-v", "error", "-f", "concat", "-safe", "0",
                        "-i", str(list_file), "-c", "copy",
                        "-movflags", "+faststart", str(out)],
                       capture_output=True, text=True, timeout=900, errors="replace")
    if r.returncode != 0 or not out.exists() or out.stat().st_size == 0:
        return None
    try:
        if abs(probe_video(out)["duration"] - dur) > 3:
            return None
    except Exception:
        return None
    return out


def send_direct_link_message(chat_id, text, link, post=None, sleep=None, token=None):
    """Send the direct-link message; return (message_id, error).

    Checks Telegram's ok flag (an HTTP 200 with ok=false used to be
    swallowed silently, leaving direct_msg_id=None and automation
    stuck at its gate). Retries up to 3 attempts with a short pause,
    honoring retry_after when Telegram sends one. On final failure
    returns (None, error) so the caller can record the diagnostic;
    direct_url still goes back and the worker self-heals the message.
    """
    post = post or requests.post
    sleep = sleep or time.sleep
    token = BOT_TOKEN if token is None else token
    payload = {"chat_id": chat_id, "parse_mode": "HTML",
               "link_preview_options": {"is_disabled": True},
               "text": text,
               "reply_markup": {"inline_keyboard": [[{"text": "⬇️ دانلود مستقیم", "url": link}]]}}
    last_err = "unknown"
    for attempt in range(3):
        if attempt:
            sleep(min(2 ** (attempt - 1), 5))
        try:
            resp = post(f"https://api.telegram.org/bot{token}/sendMessage",
                        json=payload, timeout=15)
            data = resp.json()
        except Exception as e:
            last_err = f"{type(e).__name__}: {e}"[:300]
            continue
        if data.get("ok") and (data.get("result") or {}).get("message_id"):
            return data["result"]["message_id"], None
        last_err = str(data.get("description") or f"HTTP {resp.status_code}")[:300]
        retry_after = (data.get("parameters") or {}).get("retry_after")
        if retry_after and attempt < 2:
            sleep(min(int(retry_after), 30))
    return None, last_err


async def direct_via_client(app, job, fpath, store_chat, link_hours, **kwargs):
    import asyncio, io
    loop = asyncio.get_running_loop()
    target = int(store_chat) if str(store_chat).lstrip('-').isdigit() else store_chat
    async def upload(name, data):
        buf = io.BytesIO(data)
        buf.name = name
        m = await app.send_document(chat_id=target, document=buf, file_name=name,
                                    force_document=True, disable_notification=True)
        if not m or not m.document or m.document.file_size != len(data):
            raise RuntimeError('Archive size mismatch')
        return {'message_id': m.id, 'document': {'file_id': m.document.file_id, 'file_size': len(data)}}
    def send(method, fields, files):
        name, data, _ = files['document']
        for attempt in range(3):
            future = asyncio.run_coroutine_threadsafe(upload(name, data), loop)
            try:
                return future.result(timeout=150)
            except Exception as exc:
                future.cancel()
                if type(exc).__name__ in ('PeerIdInvalid', 'ChannelInvalid', 'ChatIdInvalid'):
                    return bot_call(method, fields, files, tries=1)
                delay = int(getattr(exc, 'value', 0) or 0) if type(exc).__name__ == 'FloodWait' else 3
                if attempt == 2 or delay > 120:
                    raise RuntimeError('Telegram archive upload: ' + type(exc).__name__) from None
                time.sleep(delay + 1)
    return await asyncio.to_thread(make_download_link, job, fpath, store_chat, link_hours, sender=send, **kwargs)


def make_download_link(job, fpath: Path, store_chat, link_hours, diagnostics=None, on_progress=None, sender=None):
    """Keep the worker lease alive even when Telegram is slow to accept a part."""
    import threading
    if not store_chat:
        return None
    finished, cancelled = threading.Event(), threading.Event()
    def pulse():
        while not finished.wait(35):
            if hook('/hook/hb', {'status': 'uploading'}).get('stop'):
                cancelled.set()
                return
    thread = threading.Thread(target=pulse, daemon=True)
    thread.start()
    try:
        return _build_direct(job, fpath, store_chat, link_hours, diagnostics, on_progress, cancelled, sender)
    finally:
        finished.set()
        thread.join(timeout=27)


def _build_direct(job, fpath, store_chat, link_hours, diagnostics, on_progress, cancelled, sender=None):
    def ensure_active():
        if cancelled.is_set():
            raise RuntimeError('ساخت لینک متوقف شده است.')
    size = fpath.stat().st_size
    # Keep manifest reads within the existing Worker range budget where possible.
    part_size = min(CHUNK, max(8, math.ceil(size / (36 * MiB))) * MiB)
    n = max(1, math.ceil(size / part_size))
    out = [None] * n
    def send_chunk(i):
        ensure_active()
        with open(fpath, "rb") as fh:
            fh.seek(i * part_size)
            data = fh.read(part_size)
        if len(data) != min(part_size, size - i * part_size):
            raise RuntimeError("Incomplete chunk read")
        m = (sender or bot_call)("sendDocument",
                     {"chat_id": store_chat, "disable_notification": "true",
                      "disable_content_type_detection": "true"},
                     {"document": (f"{i:04d}.bin", data, "application/octet-stream")})
        out[i] = (m["document"]["file_id"], m["message_id"], m["document"].get("file_size") or len(data))
    # Real percentage: chunks actually uploaded / total chunks.
    from concurrent.futures import as_completed as _as_completed
    with ThreadPoolExecutor(2) as pool:
        futures = [pool.submit(send_chunk, i) for i in range(n)]
        for done_n, fut in enumerate(_as_completed(futures), 1):
            try:
                fut.result()
            except Exception:
                cancelled.set()
                for pending in futures:
                    pending.cancel()
                raise
            if on_progress:
                on_progress(done_n * 100.0 / n)
    with ThreadPoolExecutor(3) as gpool:
        paths = list(gpool.map(lambda c: bot_call("getFile", {"file_id": c[0]})["file_path"], out))
    hrs = int(link_hours)
    exp = NEVER_SEC if hrs == 0 else int(time.time() + hrs * 3600)
    exp_line = "" if hrs == 0 else f"⏳ اعتبار لینک: <code>{hrs} ساعت (حذف خودکار)</code>\n"
    manifest = {"v": 1, "n": fpath.name, "s": size, "c": part_size, "e": exp,
                "p": [[p, c[0], c[2]] for p, c in zip(paths, out)]}
    ensure_active()
    mres = bot_call("sendDocument",
                    {"chat_id": store_chat, "disable_notification": "true",
                     "disable_content_type_detection": "true"},
                    {"document": ("manifest.json", json.dumps(manifest).encode(), "application/json")})
    mfid = mres["document"]["file_id"]
    mpath = bot_call("getFile", {"file_id": mfid})["file_path"]
    link = f"{DL_BASE}/dl/{exp}/{dl_sig(mfid, exp)}/{mfid}/{b64url(mpath)}/{urllib.parse.quote(fpath.name)}"
    ensure_active()
    direct_msg_id, direct_msg_error = send_direct_link_message(
        job["chat_id"],
        (f"🔗 <b>لینک دانلود مستقیم فیلم آماده شد!</b>\n\n"
         f"📄 <code>{html.escape(fpath.name)}</code>\n"
         f"📦 حجم: <code>{human_size(size)}</code>\n"
         f"{exp_line}\n"
         f"<code>{link}</code>"),
        link)
    if direct_msg_error:
        # Never swallow: record it so the failure is diagnosable, but
        # still return direct_url -- the worker rebuilds the message.
        msg = (f"⚠️ ارسال پیام لینک مستقیم ناموفق بود ({direct_msg_error})؛ "
               "لینک مستقیم ساخته شده و ورکر پیامش را خودش می‌سازد.")
        print(f"[direct-link] sendMessage failed: {direct_msg_error}", flush=True)
        if diagnostics is not None:
            diagnostics.append(msg)
    hook("/hook/link_done", {"chat": store_chat,
                             "ids": [c[1] for c in out] + [mres["message_id"]], "exp": exp})
    return {"direct_url": link, "direct_msg_id": direct_msg_id,
            "direct_msg_error": direct_msg_error}


# ---------------- Auto Persian Hardsub (free Workers AI only) ----------------
class SubtitleError(RuntimeError):
    pass


def _ai_post(path, **kw):
    headers = {"X-Runner-Key": RUNNER_KEY, **kw.pop("headers", {})}
    r = requests.post(BASE + path, headers=headers, timeout=kw.pop("timeout", 180), **kw)
    try:
        data = r.json()
    except Exception:
        data = {}
    if r.status_code == 429 or data.get("error") == "ai_quota":
        raise SubtitleError("quota")
    if r.status_code == 503 or data.get("error") == "ai_binding_missing":
        raise SubtitleError("ai_binding_missing")
    if not r.ok or data.get("error"):
        raise SubtitleError(str(data.get("message") or data.get("error") or f"HTTP {r.status_code}")[:200])
    return data


def clean_segments(segments):
    out = []
    for sg in sorted(segments, key=lambda x: x["start"]):
        text = re.sub(r"\s+", " ", str(sg.get("text") or "")).strip()
        start, end = float(sg["start"]), float(sg["end"])
        if not text or end <= start:
            continue
        # split very long lines, time proportional to length
        chunks = [text]
        while any(len(c) > 84 for c in chunks):
            nxt = []
            for c in chunks:
                if len(c) <= 84:
                    nxt.append(c)
                    continue
                cut = c.rfind(" ", 0, 84)
                cut = cut if cut > 30 else 84
                nxt += [c[:cut].strip(), c[cut:].strip()]
            chunks = [c for c in nxt if c]
        total_chars = sum(len(c) for c in chunks) or 1
        t = start
        for c in chunks:
            span = (end - start) * len(c) / total_chars
            out.append({"start": t, "end": max(t + 0.8, t + span), "text": c})
            t += span
    # merge tiny neighbours
    merged = []
    for sg in out:
        if (merged and sg["start"] - merged[-1]["end"] < 0.3
                and len(merged[-1]["text"]) + len(sg["text"]) < 70
                and sg["end"] - merged[-1]["start"] < 7):
            merged[-1]["text"] += " " + sg["text"]
            merged[-1]["end"] = sg["end"]
        else:
            merged.append(dict(sg))
    return merged


def _ass_time(sec):
    sec = max(0.0, float(sec))
    h, m = int(sec // 3600), int(sec % 3600 // 60)
    return f"{h}:{m:02d}:{sec % 60:05.2f}"


def _srt_time(sec):
    sec = max(0.0, float(sec))
    h, m = int(sec // 3600), int(sec % 3600 // 60)
    return f"{h:02d}:{m:02d}:{int(sec % 60):02d},{int(round((sec % 1) * 1000)):03d}"


def _wrap_fa(text, width=42):
    words, lines, cur = str(text).split(), [], ""
    for w in words:
        if cur and len(cur) + 1 + len(w) > width:
            lines.append(cur)
            cur = w
        else:
            cur = f"{cur} {w}".strip()
    if cur:
        lines.append(cur)
    return lines[:2] if len(lines) <= 2 else [lines[0], " ".join(lines[1:])]


def build_ass(segments_fa):
    header = (
        "[Script Info]\nScriptType: v4.00+\nPlayResX: 1280\nPlayResY: 720\nWrapStyle: 0\n\n"
        "[V4+ Styles]\n"
        "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, "
        "Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, "
        "Alignment, MarginL, MarginR, MarginV, Encoding\n"
        # yellow text, thin black outline, BorderStyle 1 = NO background/box, no blur
        "Style: Default,Vazirmatn,42,&H0000D6FF,&H0000D6FF,&H00000000,&H00000000,"
        "-1,0,0,0,100,100,0,0,1,2.5,1,2,40,40,36,1\n\n"
        "[Events]\n"
        "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n"
    )
    lines = []
    for sg in segments_fa:
        text = "\\N".join(_wrap_fa(sg["text"]))
        text = text.replace("{", "(").replace("}", ")")
        lines.append(f"Dialogue: 0,{_ass_time(sg['start'])},{_ass_time(sg['end'])},Default,,0,0,0,,{text}")
    return header + "\n".join(lines) + "\n"


def build_srt(segments_fa):
    return "\n\n".join(
        f"{i + 1}\n{_srt_time(sg['start'])} --> {_srt_time(sg['end'])}\n{sg['text']}"
        for i, sg in enumerate(segments_fa)
    ) + "\n"


def transcribe_and_translate(job, video_path: Path, info: dict):
    send_stage(job, "", key="video", stage="🎙️ زیرنویس فارسی: استخراج صدای فیلم")
    audio = WORK / "sub_audio.mp3"
    r = subprocess.run(
        ["ffmpeg", "-y", "-i", str(video_path), "-vn", "-ac", "1", "-ar", "16000",
         "-b:a", "32k", str(audio)],
        capture_output=True, text=True, timeout=600, errors="replace")
    if r.returncode != 0 or not audio.exists():
        raise SubtitleError("audio_extract_failed")

    chunk_dir = WORK / "sub_chunks"
    chunk_dir.mkdir(exist_ok=True)
    subprocess.run(
        ["ffmpeg", "-y", "-i", str(audio), "-f", "segment", "-segment_time", "600",
         "-c", "copy", str(chunk_dir / "chunk_%03d.mp3")],
        capture_output=True, timeout=300)
    chunks = sorted(chunk_dir.glob("chunk_*.mp3")) or [audio]
    dur = float(info.get("duration") or 0)

    def one_chunk(idx_path):
        idx, path = idx_path
        offset = idx * 600.0
        chunk_dur = min(600.0, max(1.0, dur - offset)) if dur else 600.0
        data = _ai_post("/ai/transcribe?language=en",
                        data=path.read_bytes(),
                        headers={"Content-Type": "audio/mpeg",
                                 "X-Audio-Duration": str(chunk_dur),
                                 "X-Audio-Language": "en"},
                        timeout=300)
        return [{"start": float(sg["start"]) + offset, "end": float(sg["end"]) + offset,
                 "text": sg["text"]} for sg in data.get("segments") or []]

    send_stage(job, "", key="video", stage="🎙️ زیرنویس فارسی: تشخیص گفتار")
    segments = []
    with ThreadPoolExecutor(max_workers=3) as pool:
        for part in pool.map(one_chunk, list(enumerate(chunks))):
            segments += part
    segments = clean_segments(segments)
    if not segments:
        raise SubtitleError("no_speech")

    send_stage(job, "", key="video", stage="🎙️ زیرنویس فارسی: ترجمه")
    fa_texts = []
    for i in range(0, len(segments), 40):
        batch = [sg["text"] for sg in segments[i:i + 40]]
        data = _ai_post("/ai/translate", json={"texts": batch}, timeout=300)
        got = data.get("texts") or []
        if len(got) != len(batch):
            raise SubtitleError("translate_count_mismatch")
        fa_texts += [str(t).strip() or batch[k] for k, t in enumerate(got)]
    return [{**sg, "text": fa} for sg, fa in zip(segments, fa_texts)]


def burn_hardsub(job, video_path: Path, info: dict):
    """Returns (hardsubbed_path, srt_path). Raises SubtitleError on failure."""
    segments_fa = transcribe_and_translate(job, video_path, info)
    ass_path = WORK / "subs_fa.ass"
    ass_path.write_text(build_ass(segments_fa), encoding="utf-8")
    srt_path = WORK / f"{video_path.stem}_fa.srt"
    srt_path.write_text(build_srt(segments_fa), encoding="utf-8")

    send_stage(job, "", key="video", stage="🎙️ چسباندن زیرنویس فارسی روی فیلم")
    out = WORK / f"{video_path.stem}_hardsub.mp4"
    fonts_dir = "/usr/share/fonts/truetype/vazirmatn"
    vf = f"subtitles={ass_path.name}"
    if os.path.isdir(fonts_dir):
        vf += f":fontsdir={fonts_dir}"
    for audio_args in (["-c:a", "copy"], ["-c:a", "aac", "-b:a", "160k"]):
        r = subprocess.run(
            ["ffmpeg", "-y", "-i", str(video_path), "-vf", vf,
             "-c:v", "libx264", "-preset", "veryfast", "-crf", "21",
             *audio_args, "-movflags", "+faststart", str(out)],
            capture_output=True, text=True, timeout=3600, errors="replace", cwd=str(WORK))
        if r.returncode == 0 and out.exists() and out.stat().st_size > 0:
            return out, srt_path
    raise SubtitleError("burn_failed")

# ---------------- Upload to Telegram ----------------
async def wait_for_auto_name(job, timeout=240):
    """Bounded wait at the processing gate for late NB metadata.

    Start may be tapped while extraction is still running (~1-2
    min). The download itself is never delayed; only final
    processing/upload waits, up to `timeout` seconds, polling the
    worker heartbeat for the auto name / final failure. On timeout
    the default name proceeds and the worker corrects captions /
    direct link / record when metadata eventually lands. A manual
    name never waits. Returns True when the auto name is present.
    """
    if (not job.get("nb_url") or job.get("name_source") == "manual"
            or job.get("custom_name")):
        return bool(job.get("custom_name"))
    if (job.get("meta_status") or "") != "extracting":
        return False
    deadline = time.time() + timeout
    while True:
        hook_hb("uploading")
        if job.get("custom_name"):
            prog_edit(job, force=True)
            return True
        if (job.get("meta_status") or "") != "extracting":
            prog_edit(job, force=True)
            return False
        if time.time() >= deadline:
            return False
        prog_set(job, "video", "active",
                 "منتظر رسیدن اسم خودکار NaughtyBlog…", None, detail="")
        await asyncio.sleep(15)


async def upload_media(job, files, store_chat="", link_hours=24):
    global PROG_TITLE, JOB_PHASE
    JOB_PHASE = "processing"
    app = Client("bot_session", api_id=API_ID, api_hash=API_HASH, bot_token=BOT_TOKEN, in_memory=True)
    await app.start()
    rename_kb = InlineKeyboardMarkup(
        [[InlineKeyboardButton("✏️ تغییر کپشن", callback_data="rename_post")]])
    opts = job.get("opts") or {}
    videos = [f for f in files if f.suffix.lower() in VIDEO_EXT]
    main_file = max(videos, key=lambda f: f.stat().st_size) if videos else (files[0] if files else None)
    outputs = None  # Janfada automation: message ids of the 4 outputs
    diagnostics = []
    # Retry of incomplete stages only: ready outputs are carried
    # over (prev_outputs) and skipped, never rebuilt/resent.
    prev_outputs = job.get("prev_outputs") or {}
    only_outputs = (set(job["only_outputs"])
                    if isinstance(job.get("only_outputs"), list) else None)
    def want(key):
        return only_outputs is None or key in only_outputs
    force_ext = (opts.get("force_ext") or "").lower()
    # Phase 2 auto-name is single-file only: a multi-file torrent keeps its
    # own filenames (manual name override still applies to the main file).
    multi_auto_block = bool(job.get("nb_url")) and job.get("name_source") != "manual" \
        and len(videos) > 1
    if multi_auto_block:
        msg = ("⚠️ تورنت چندفایلی است؛ اسم خودکار NaughtyBlog فقط برای "
               "تورنت تک‌فایل اعمال می‌شود و روی این دانلود اعمال نشد.")
        diagnostics.append(msg)
        notify(job, msg)
    if videos and not multi_auto_block:
        await wait_for_auto_name(job)
    try:
        for fpath in files:
            single = fpath == main_file
            custom_name = job.get("custom_name") if single and not multi_auto_block else ""
            eff_force_ext = force_ext if single and not multi_auto_block else ""
            src_ext = fpath.suffix.lower()
            display_name = custom_name or fpath.stem
            # display stem without a known extension
            if os.path.splitext(display_name)[1].lower() in KNOWN_EXT:
                display_name = os.path.splitext(display_name)[0]
            ext = fpath.suffix.lower()

            if ext in VIDEO_EXT:
                info = probe_video(fpath)
                srt_path = None

                # 🎙️ optional auto Persian hardsub (free only; failure keeps original)
                if single and opts.get("subtitle"):
                    try:
                        fpath, srt_path = burn_hardsub(job, fpath, info)
                        info = probe_video(fpath)
                    except Exception as e:
                        reason = str(e)
                        if reason == "quota":
                            notify(job, "⚠️ <b>سقف رایگان روزانه زیرنویس خودکار تمام شده است.</b>\n"
                                        "🎬 فیلم اصلی بدون زیرنویس ارسال می‌شود؛ فردا دوباره امتحان کنید.")
                        elif reason == "ai_binding_missing":
                            notify(job, "⚠️ <b>زیرنویس خودکار فعال نیست</b> (بایندینگ AI کلودفلر تنظیم نشده).\n"
                                        "🎬 فیلم اصلی بدون زیرنویس ارسال می‌شود.")
                        else:
                            notify(job, "⚠️ <b>ساخت زیرنویس فارسی ناموفق بود.</b>\n"
                                        "🎬 فیلم اصلی بدون زیرنویس ارسال می‌شود.")
                        srt_path = None

                # 🖼️ 30-frame contact sheet + default thumb
                sheet_path, thumb_path = None, None
                if single and want("screenshot"):
                    try:
                        prog_set(job, "screenshot", "active",
                                 "در حال ساخت فریم‌های تامبنیل ۳۰تایی", 0, detail="", hb=True)
                        info["size"] = fpath.stat().st_size
                        sheet_path, thumb_path = make_contact_sheet(
                            fpath, info, display_name,
                            on_progress=lambda pct: prog_set(
                                job, "screenshot", "active",
                                "در حال ساخت فریم‌های تامبنیل ۳۰تایی", pct,
                                detail="", force=False))
                        prog_set(job, "screenshot", "active",
                                 "در حال چیدن شیت اسکرین‌شات", None, detail="")
                    except Exception as e:
                        sheet_path, thumb_path = None, None
                        prog_error(job, "screenshot", "ساخت تامبنیل ناموفق بود")
                        diagnostics.append(f"⚠️ ساخت اسکرین‌شات ناموفق بود: {str(e)[:150]}")
                elif not single:
                    # secondary file in a multi-file torrent: sheet as before
                    try:
                        info["size"] = fpath.stat().st_size
                        sheet_path, thumb_path = make_contact_sheet(fpath, info, display_name)
                    except Exception:
                        sheet_path, thumb_path = None, None

                # 🖼️ custom cover (pre-upload)
                cover_path = None
                if single and (job.get("cover_file_id") or opts.get("cover_mode") == "auto"):
                    try:
                        send_stage(job, "", key="video", stage="🖼️ در حال آماده‌سازی کاور فیلم")
                        if job.get("cover_file_id"):
                            cover_path, thumb_path = download_custom_cover(job["cover_file_id"])
                        else:
                            cover_path, thumb_path = auto_cover_images()
                    except Exception:
                        cover_path = None
                        notify(job, "⚠️ آماده‌سازی کاور ناموفق بود؛ از کاور خودکار فیلم استفاده می‌شود.")

                # 🎞️ 15s teaser (failure must not lose the main film)
                teaser_path = None
                if single and want("teaser"):
                    try:
                        prog_set(job, "teaser", "active",
                                 "در حال ساخت تیزر ۳۰ ثانیه‌ای", 0, detail="", hb=True)
                        teaser_path = make_teaser(
                            fpath, info,
                            on_progress=lambda pct: prog_set(
                                job, "teaser", "active",
                                "در حال ساخت تیزر ۳۰ ثانیه‌ای", pct,
                                detail="", force=False))
                        if not teaser_path:
                            prog_error(job, "teaser", "فیلم برای تیزر خیلی کوتاه است")
                            diagnostics.append("⚠️ تیزر ساخته نشد (فیلم خیلی کوتاه است).")
                    except Exception as e:
                        teaser_path = None
                        prog_error(job, "teaser", "ساخت تیزر ناموفق بود")
                        diagnostics.append(f"⚠️ ساخت تیزر ناموفق بود: {str(e)[:150]}")

                # 🎬 janfada intro + watermark + outro (default on)
                if single and (opts.get("intro", True) or opts.get("outro", True)
                               or opts.get("watermark", True)):
                    try:
                        send_stage(job, "", key="video", stage="🎬 در حال افزودن اینترو، واترمارک و اوترو")
                        branded = None
                        if opts.get("watermark", True):
                            wm_film = watermark_spots(fpath, info, opts)
                            if wm_film:
                                branded = process_branding_fast(wm_film, probe_video(wm_film), opts)
                            if not branded:
                                # watermark failed: still glue intro/outro
                                # (film untouched) before any re-encode
                                branded = process_branding_fast(fpath, info, opts)
                        else:
                            branded = process_branding_fast(fpath, info, opts)
                        print(f"[branding] src={info.get('vcodec')}/{info.get('acodec')} "
                              f"size={fpath.stat().st_size} fast={'yes' if branded else 'no'}", flush=True)
                        if branded:
                            fpath = branded
                        else:
                            # NEVER re-encode the film (Carter's rule, all
                            # paths): skip branding, send film untouched.
                            notify(job, "⚠️ اینترو/اوترو/واترمارک روی این کدک قابل چسباندن نبود؛ "
                                        "فیلم بدون تغییر کیفیت و بدون آن‌ها ارسال می‌شود.")
                        print(f"[branding] output size={fpath.stat().st_size}", flush=True)
                        info = probe_video(fpath)
                    except Exception:
                        notify(job, "⚠️ افزودن اینترو/اوترو ناموفق بود؛ فیلم بدون آن‌ها ارسال می‌شود.")

                # ✏️ true filename before upload (rename only, never re-encode)
                if single and not multi_auto_block and job.get("nb_url") \
                        and not custom_name and job.get("name_source") != "manual":
                    hook_hb("uploading")
                    if job.get("custom_name"):
                        custom_name = job["custom_name"]
                if eff_force_ext and src_ext != eff_force_ext:
                    msg = (f"ℹ️ پسوند فایل منبع {src_ext or 'نامشخص'} بود؛ بدون انکد مجدد "
                           f"خروجی با پسوند {eff_force_ext} ارسال می‌شود (فقط تغییر نام).")
                    diagnostics.append(msg)
                    notify(job, msg)
                fpath = rename_for_upload(fpath, custom_name, eff_force_ext)
                display_name = fpath.stem
                if single:
                    PROG_TITLE = display_name
                info["size"] = fpath.stat().st_size
                cap_name = html.escape(display_name)
                sent_title = display_name
                screenshot_caption = (f"🖼️ <b>{cap_name}</b>\n"
                                      f"⏱ {fmt_ts(info['duration'])} | 📐 {info['width']}x{info['height']} | "
                                      f"📦 {human_size(info['size'])}")

                sheet_msg = None
                if sheet_path and sheet_path.exists():
                    if single:
                        prog_set(job, "screenshot", "active",
                                 "در حال ارسال اسکرین‌شات", None, detail="", hb=True)
                    try:
                        sheet_msg = await app.send_photo(
                            chat_id=job["chat_id"],
                            photo=str(sheet_path),
                            caption=screenshot_caption,
                        )
                    except Exception as e:
                        sheet_msg = None
                        if single:
                            prog_error(job, "screenshot", "ارسال اسکرین‌شات ناموفق بود")
                            diagnostics.append(f"⚠️ ارسال اسکرین‌شات ناموفق بود: {str(e)[:150]}")
                    if single and sheet_msg:
                        OUTPUTS_CURRENT.update({
                            "screenshot_msg_id": getattr(sheet_msg, "id", None),
                            "screenshot_file_id": getattr(getattr(sheet_msg, "photo", None), "file_id", None),
                            "title": display_name,
                            "sent_title": sent_title,
                            "screenshot_caption": screenshot_caption,
                        })
                        prog_done(job, "screenshot")

                teaser_msg = None
                if teaser_path and teaser_path.exists():
                    prog_set(job, "teaser", "active", "در حال ارسال تیزر", None,
                             detail="", hb=True)
                    try:
                        tinfo = probe_video(teaser_path)
                        teaser_msg = await app.send_video(
                            chat_id=job["chat_id"],
                            video=str(teaser_path),
                            caption=f"🎞️ <b>تیزر {cap_name}</b>",
                            duration=int(tinfo["duration"]),
                            width=tinfo["width"],
                            height=tinfo["height"],
                            thumb=str(thumb_path) if thumb_path and Path(thumb_path).exists() else None,
                            supports_streaming=True,
                        )
                    except Exception as e:
                        teaser_msg = None
                        prog_error(job, "teaser", "ارسال تیزر ناموفق بود")
                        diagnostics.append(f"⚠️ ارسال تیزر ناموفق بود: {str(e)[:150]}")
                    if teaser_msg:
                        OUTPUTS_CURRENT.update({
                            "teaser_msg_id": getattr(teaser_msg, "id", None),
                            "teaser_file_id": getattr(getattr(teaser_msg, "video", None), "file_id", None),
                            "title": display_name,
                            "sent_title": sent_title,
                        })
                        prog_done(job, "teaser")

                t0 = time.time()
                last_ui = [0.0]

                async def prog(current, total):
                    now = time.time()
                    if now - last_ui[0] >= 4:
                        sp = current / max(1.0, now - t0)
                        edit_progress(job["chat_id"], job["msg_id"], display_name,
                                      "⬆️ در حال آپلود فیلم در تلگرام", current, total, sp)
                        hook_hb("uploading")
                        last_ui[0] = now

                send_kwargs = dict(
                    chat_id=job["chat_id"],
                    video=str(fpath),
                    caption=f"🎬 <b>{cap_name}</b>",
                    duration=int(info["duration"]),
                    width=info["width"],
                    height=info["height"],
                    thumb=str(thumb_path) if thumb_path and Path(thumb_path).exists() else None,
                    supports_streaming=True,
                    reply_markup=rename_kb,
                    progress=prog,
                )
                # video_cover only when the installed pyrofork supports it
                if cover_path and Path(cover_path).exists():
                    try:
                        if "video_cover" in inspect.signature(app.send_video).parameters:
                            send_kwargs["video_cover"] = str(cover_path)
                    except (TypeError, ValueError):
                        pass
                prog_set(job, "video", "active", "⬆️ در حال آپلود فیلم در تلگرام",
                         0, detail="", hb=True)
                video_msg = await app.send_video(**send_kwargs)
                if single:
                    OUTPUTS_CURRENT.update({
                        "video_msg_id": getattr(video_msg, "id", None),
                        "video_file_id": getattr(getattr(video_msg, "video", None), "file_id", None),
                        "video_size": video_file_size(video_msg, fpath),
                        "video_duration": int(info["duration"] or 0),
                        "title": display_name,
                        "sent_title": sent_title,
                        "screenshot_caption": screenshot_caption,
                    })
                prog_done(job, "video")

                if single:
                    # Name may have landed during the video upload:
                    # at least the direct-link manifest/message and
                    # the record title get the auto name (captions
                    # are corrected by the worker; sent_title keeps
                    # the name the captions actually carry).
                    if job.get("nb_url") and job.get("name_source") != "manual":
                        hook_hb("uploading")
                        late_name = job.get("custom_name") or ""
                        if late_name and fpath.name != late_name:
                            fpath = rename_for_upload(fpath, late_name, eff_force_ext)
                            display_name = fpath.stem
                            PROG_TITLE = display_name
                    direct_info = None
                    if want("direct"):
                        try:
                            prog_set(job, "direct", "active",
                                     "در حال آپلود تکه‌های لینک مستقیم", 0,
                                     detail="", hb=True)
                            direct_info = await direct_via_client(app,
                                job, fpath, store_chat, link_hours,
                                diagnostics=diagnostics,
                                on_progress=lambda pct: prog_set(
                                    job, "direct", "active",
                                    "در حال آپلود تکه‌های لینک مستقیم", pct,
                                    detail="", force=False))
                            if direct_info and direct_info.get("direct_url"):
                                if direct_info.get("direct_msg_id"):
                                    prog_done(job, "direct")
                                else:
                                    prog_set(job, "direct", "warn",
                                             "لینک آماده‌ست؛ پیامش را ورکر می‌سازد",
                                             None, detail="")
                            else:
                                prog_error(job, "direct", "ساخت لینک مستقیم ناموفق بود")
                                diagnostics.append("⚠️ ساخت لینک دانلود مستقیم ناموفق بود.")
                        except Exception as e:
                            prog_error(job, "direct", "ساخت لینک مستقیم ناموفق بود")
                            diagnostics.append(f"⚠️ ساخت لینک دانلود مستقیم ناموفق بود: {str(e)[:150]}")
                            notify(job, "⚠️ ساخت لینک دانلود مستقیم ناموفق بود.")
                    else:
                        direct_info = {
                            "direct_url": prev_outputs.get("direct_url"),
                            "direct_msg_id": prev_outputs.get("direct_msg_id"),
                            "direct_msg_error": prev_outputs.get("direct_msg_error"),
                        }
                    outputs = {
                        "screenshot_msg_id": getattr(sheet_msg, "id", None) or prev_outputs.get("screenshot_msg_id"),
                        "screenshot_file_id": getattr(getattr(sheet_msg, "photo", None), "file_id", None) or prev_outputs.get("screenshot_file_id"),
                        "teaser_msg_id": getattr(teaser_msg, "id", None) or prev_outputs.get("teaser_msg_id"),
                        "teaser_file_id": getattr(getattr(teaser_msg, "video", None), "file_id", None) or prev_outputs.get("teaser_file_id"),
                        "video_msg_id": getattr(video_msg, "id", None),
                        "video_file_id": getattr(getattr(video_msg, "video", None), "file_id", None),
                        "video_size": video_file_size(video_msg, fpath),
                        "video_duration": int(info["duration"] or 0),
                        "direct_url": (direct_info or {}).get("direct_url"),
                        "direct_msg_id": (direct_info or {}).get("direct_msg_id"),
                        "direct_msg_error": (direct_info or {}).get("direct_msg_error"),
                        "title": display_name,
                        "sent_title": sent_title,
                        "screenshot_caption": screenshot_caption,
                        "diagnostics": diagnostics,
                    }
                    OUTPUTS_CURRENT.update(
                        {k: v for k, v in outputs.items() if v not in (None, "")})

                if srt_path and Path(srt_path).exists():
                    try:
                        await app.send_document(
                            chat_id=job["chat_id"], document=str(srt_path),
                            caption="🎙️ زیرنویس فارسی (فایل SRT)")
                    except Exception:
                        pass
            elif ext in AUDIO_EXT:
                for k in ("screenshot", "teaser", "direct"):
                    PROG[k] = {"state": "na", "pct": None, "stage": ""}
                prog_set(job, "video", "active", "⬆️ در حال ارسال صدا", None,
                         detail="", hb=True)
                fpath = rename_for_upload(fpath, custom_name, eff_force_ext)
                await app.send_audio(chat_id=job["chat_id"], audio=str(fpath),
                                     caption=f"🎵 <b>{html.escape(fpath.stem)}</b>",
                                     reply_markup=rename_kb)
                prog_done(job, "video")
            else:
                for k in ("screenshot", "teaser", "direct"):
                    PROG[k] = {"state": "na", "pct": None, "stage": ""}
                prog_set(job, "video", "active", "⬆️ در حال ارسال فایل", None,
                         detail="", hb=True)
                fpath = rename_for_upload(fpath, custom_name, eff_force_ext)
                await app.send_document(chat_id=job["chat_id"], document=str(fpath),
                                        caption=html.escape(fpath.name), reply_markup=rename_kb)
                prog_done(job, "video")
    finally:
        await app.stop()
    return outputs

async def run_fixout(job, store_chat="", link_hours=24):
    """Rebuild ONE missing output from the stored film file_id.

    No torrent/source download: the film is fetched back from
    Telegram by file_id, only the requested output is produced
    (screenshot sheet / teaser / direct link), the film itself is
    never re-encoded. Returns a partial outputs dict to merge.
    """
    key = job.get("fix_key")
    fid = job.get("video_file_id")
    if key not in ("screenshot", "teaser", "direct") or not fid:
        raise RuntimeError("جاب ساخت خروجی ناقص است (fix_key یا file_id فیلم نیست).")
    app = Client("bot_session", api_id=API_ID, api_hash=API_HASH, bot_token=BOT_TOKEN, in_memory=True)
    await app.start()
    try:
        prog_set(job, key, "active", "🔧 در حال گرفتن فیلم ذخیره‌شده از تلگرام",
                 None, detail="تورنت دوباره دانلود نمی‌شود؛ فقط همین خروجی ساخته می‌شود.",
                 hb=True)
        title = (job.get("title") or "film").replace("/", "_").replace("\\", "_")
        fname = title if title.lower().endswith(tuple(VIDEO_EXT)) else title + ".mp4"
        last_hb = [0.0]

        last_ui = [0.0]

        async def prog(current, total):
            now = time.time()
            if now - last_ui[0] >= 4:
                last_ui[0] = now
                pct = current * 100.0 / total if total else None
                prog_set(job, key, "active",
                         "🔧 در حال گرفتن فیلم ذخیره‌شده از تلگرام", pct,
                         detail=f"📦 <code>{human_size(current)} / {human_size(total) if total else 'نامشخص'}</code>",
                         force=False)
            if now - last_hb[0] >= 20:
                last_hb[0] = now
                hook_hb("downloading")

        got = await app.download_media(fid, file_name=str(WORK / fname), progress=prog)
        if not got or not Path(got).exists() or Path(got).stat().st_size == 0:
            raise RuntimeError("گرفتن فیلم ذخیره‌شده از تلگرام ناموفق بود (file_id شاید منقضی شده باشد).")
        fpath = Path(got)
        info = probe_video(fpath)
        info["size"] = fpath.stat().st_size
        display_name = fpath.stem
        outputs = {"fix_key": key, "video_size": int(info["size"]),
                   "video_duration": int(info["duration"] or 0)}
        if key == "screenshot":
            prog_set(job, key, "active", "در حال ساخت فریم‌های تامبنیل ۳۰تایی",
                     0, detail="", hb=True)
            sheet_path, _thumb = make_contact_sheet(
                fpath, info, display_name,
                on_progress=lambda pct: prog_set(
                    job, key, "active", "در حال ساخت فریم‌های تامبنیل ۳۰تایی",
                    pct, detail="", force=False))
            if not sheet_path or not Path(sheet_path).exists():
                raise RuntimeError("ساخت اسکرین‌شات از فیلم ذخیره‌شده ناموفق بود.")
            prog_set(job, key, "active", "در حال ارسال اسکرین‌شات", None,
                     detail="", hb=True)
            msg = await app.send_photo(
                chat_id=job["chat_id"], photo=str(sheet_path),
                caption=(f"🖼️ <b>{html.escape(display_name)}</b>\n"
                         f"⏱ {fmt_ts(info['duration'])} | 📐 {info['width']}x{info['height']} | "
                         f"📦 {human_size(info['size'])}"))
            outputs["screenshot_msg_id"] = msg.id
            outputs["screenshot_file_id"] = getattr(getattr(msg, "photo", None), "file_id", None)
        elif key == "teaser":
            prog_set(job, key, "active", "در حال ساخت تیزر ۳۰ ثانیه‌ای",
                     0, detail="", hb=True)
            teaser_path = make_teaser(
                fpath, info,
                on_progress=lambda pct: prog_set(
                    job, key, "active", "در حال ساخت تیزر ۳۰ ثانیه‌ای",
                    pct, detail="", force=False))
            if not teaser_path or not Path(teaser_path).exists():
                raise RuntimeError("ساخت تیزر از فیلم ذخیره‌شده ناموفق بود (فیلم شاید خیلی کوتاه است).")
            tinfo = probe_video(teaser_path)
            prog_set(job, key, "active", "در حال ارسال تیزر", None,
                     detail="", hb=True)
            msg = await app.send_video(
                chat_id=job["chat_id"], video=str(teaser_path),
                caption=f"🎞️ <b>تیزر {html.escape(display_name)}</b>",
                duration=int(tinfo["duration"]), width=tinfo["width"],
                height=tinfo["height"], supports_streaming=True)
            outputs["teaser_msg_id"] = msg.id
            outputs["teaser_file_id"] = getattr(getattr(msg, "video", None), "file_id", None)
        else:  # direct
            prog_set(job, key, "active", "در حال آپلود تکه‌های لینک مستقیم",
                     0, detail="", hb=True)
            diagnostics = []
            direct_info = await direct_via_client(app,
                job, fpath, store_chat, link_hours, diagnostics=diagnostics,
                on_progress=lambda pct: prog_set(
                    job, key, "active", "در حال آپلود تکه‌های لینک مستقیم",
                    pct, detail="", force=False))
            if not direct_info or not direct_info.get("direct_url"):
                raise RuntimeError("ساخت لینک مستقیم ناموفق بود (کانال ذخیره‌سازی تنظیم نیست؟).")
            outputs["direct_url"] = direct_info.get("direct_url")
            outputs["direct_msg_id"] = direct_info.get("direct_msg_id")
            outputs["direct_msg_error"] = direct_info.get("direct_msg_error")
            outputs["diagnostics"] = diagnostics
        OUTPUTS_CURRENT.update({k: v for k, v in outputs.items()
                                if v not in (None, "") and k != "fix_key"})
        if key == "direct" and outputs.get("direct_url") and not outputs.get("direct_msg_id"):
            prog_set(job, key, "warn", "لینک آماده‌ست؛ پیامش را ورکر می‌سازد",
                     None, detail="")
        else:
            prog_done(job, key)
        return outputs
    finally:
        await app.stop()


def main():
    global JOB_PHASE
    res = hook("/hook/start", {"run_id": RUN_ID})
    if not res or res.get("stop") or not res.get("job"):
        return
    job, cfg = res["job"], res.get("cfg") or {}
    cookies = res.get("cookies") or ""
    prog_reset(job)

    try:
        if KIND == "mprobe":
            run_mprobe(job["url"], cookies)
            return

        if KIND == "sprobe":
            run_sprobe(job["url"], cookies)
            return

        if KIND == "tolink":
            asyncio.run(run_tolink(job, res.get("store", ""), res.get("link_hours", 24)))
            return

        if KIND == "fixout":
            # Rebuild one missing output from the stored film; no
            # torrent/source download ever happens on this path.
            outputs = asyncio.run(run_fixout(job, res.get("store", ""), res.get("link_hours", 24)))
        else:
            prog_set(job, "video", "active",
                     {"tr": "🧲 در حال گرفتن اطلاعات تورنت",
                      "st": "📡 در حال دانلود استریم",
                      "dl": "⬇️ در حال دانلود لینک مستقیم"}.get(KIND, "در حال دانلود ویدیو"),
                     None, detail="", hb=True)
            if KIND in ("yt", "tw"):
                files = download_with_ytdlp(job, cookies)
            elif KIND == "st":
                files = download_stream(job, cookies)
            else:
                files = download_with_aria2(job, cfg)

            if not files:
                raise RuntimeError("هیچ فایلی دانلود نشد.")
            JOB_PHASE = "processing"
            prog_set(job, "video", "active",
                     "دانلود تمام شد؛ در حال آماده‌سازی خروجی‌ها", None,
                     detail="", hb=True)
            outputs = asyncio.run(upload_media(job, files, res.get("store", ""), res.get("link_hours", 24)))
        if PROG_ENABLED:
            # Final 4 lines stay on the same message; the worker
            # then edits in the ready/retry buttons.
            missing = [label for k, _e, label in PROG_DEFS
                       if (PROG.get(k) or {}).get("state") in ("error", "waiting", "warn")]
            header = ("✅🎉 <b>دانلود و آپلود با موفقیت انجام شد</b>" if not missing
                      else "⚠️ <b>دانلود تمام شد، ولی یک خروجی ناقصه</b>")
            footer = ("🔁 با دکمه‌های زیر فقط خروجی ناقص دوباره ساخته می‌شه."
                      if missing else "")
            prog_edit(job, header, footer, buttons=False, force=True)
        else:
            requests.post(
                f"https://api.telegram.org/bot{BOT_TOKEN}/editMessageText",
                json={"chat_id": job["chat_id"], "message_id": job["msg_id"], "text": "✅🎉 دانلود و آپلود با موفقیت انجام شد!"},
                timeout=15,
            )
        done_body = ({"outputs": outputs, "chat_id": job["chat_id"], "kind": KIND,
                      "msg_id": job.get("msg_id") or 0,
                      "retry_for": job.get("retry_for") or "",
                      "prog": {k: dict(v) for k, v in PROG.items()} if PROG_ENABLED else None,
                      "nb_url": job.get("nb_url") or "",
                      "film_key": job.get("film_key"),
                      "meta": job.get("meta")} if outputs else
                     {"prog": {k: dict(v) for k, v in PROG.items()} if PROG_ENABLED else None,
                      "retry_for": job.get("retry_for") or ""})
        if not hook("/hook/done", done_body):
            hook("/hook/done", done_body)  # one retry; worker dedupes by job id
    except Exception as e:
        msg = str(e)
        if msg.startswith("ERROR:") or "extractor" in msg.lower() or "yt-dlp" in msg.lower():
            msg = "دانلود ناموفق بود؛ سایت یا لینک پاسخ نداد. دوباره تلاش کنید."
        if PROG_ENABLED:
            prog_mark_active_error()
            prog_edit(job, "❌ <b>کار کامل نشد</b>",
                      f"🔍 خطا: <code>{html.escape(msg[:300])}</code>\n"
                      "🔁 دکمه‌های تلاش مجدد زیر همین پیام میان؛ فقط مرحله‌های ناقص دوباره انجام می‌شن.",
                      buttons=False, force=True)
        else:
            requests.post(
                f"https://api.telegram.org/bot{BOT_TOKEN}/editMessageText",
                json={"chat_id": job["chat_id"], "message_id": job["msg_id"], "text": f"❌ خطا:\n{msg[:300]}"},
                timeout=15,
            )
        hook("/hook/fail", {
            "error": msg[:300],
            "retry_for": job.get("retry_for") or "",
            "prog": {k: dict(v) for k, v in PROG.items()} if PROG_ENABLED else None,
            "outputs": dict(OUTPUTS_CURRENT) if OUTPUTS_CURRENT else None,
        })
    finally:
        shutil.rmtree(WORK, ignore_errors=True)


if __name__ == "__main__":
    main()
