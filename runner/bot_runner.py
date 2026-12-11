#!/usr/bin/env python3
import asyncio
import base64
import copy
import hashlib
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
from PIL import Image, ImageDraw, ImageFont
from pyrogram import Client
from pyrogram.types import InlineKeyboardButton, InlineKeyboardMarkup

# ---------------- Config from GitHub Actions ----------------
with open(os.environ["GITHUB_EVENT_PATH"], encoding="utf-8") as f:
    PAYLOAD = json.load(f).get("client_payload") or {}

JOB_ID = str(PAYLOAD["id"])
KIND = str(PAYLOAD["kind"])
BASE = str(PAYLOAD["base"]).rstrip("/")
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
VIDEO_EXT = {".mp4", ".mkv", ".mov", ".webm", ".avi", ".m4v", ".flv", ".ts", ".mpeg", ".mpg"}
KNOWN_EXT = VIDEO_EXT | {
    ".mp3", ".m4a", ".flac", ".ogg", ".wav", ".aac", ".jpg", ".jpeg", ".png", ".webp", ".gif",
    ".zip", ".rar", ".7z", ".tar", ".gz", ".apk", ".exe", ".pdf", ".epub", ".txt", ".srt", ".iso",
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
            json={"id": JOB_ID, **body},
            headers={"X-Runner-Key": RUNNER_KEY},
            timeout=20,
        )
        return r.json() if r.ok else {}
    except Exception:
        return {}


def bot_call(method, data=None, files=None, tries=5):
    last = ""
    for _ in range(tries):
        try:
            r = requests.post(f"https://api.telegram.org/bot{BOT_TOKEN}/{method}", data=data, files=files, timeout=(30, 600))
            j = r.json()
            if j.get("ok"):
                return j["result"]
            retry = (j.get("parameters") or {}).get("retry_after")
            last = j.get("description", str(j))[:200]
            if retry:
                time.sleep(retry + 1)
                continue
        except Exception as e:
            last = str(e)[:200]
        time.sleep(3)
    raise RuntimeError(f"Telegram {method} failed: {last}")


def human_size(n):
    n = float(n or 0)
    for u in ("B", "KB", "MB", "GB", "TB"):
        if n < 1024 or u == "TB":
            return f"{n:.0f} {u}" if u == "B" else f"{n:.2f} {u}"
        n /= 1024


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


def edit_progress(chat_id, msg_id, title, stage, done, total, speed, peers=None):
    pct = (done * 100 / total) if total > 0 else 0.0
    rem = max(0, total - done) if total > 0 else 0
    eta_sec = (rem / speed) if (speed > 0 and rem > 0) else 0
    bar = progress_bar(pct)

    lines = [
        f"<b>{stage}</b>",
        f"📄 <code>{title[:80]}</code>",
        f"<code>[{bar}] {pct:.1f}%</code>",
        f"📦 حجم کل: <code>{human_size(total) if total else 'نامشخص'}</code>",
        f"⬇️ انجام‌شده: <code>{human_size(done)}</code>",
        f"⏳ باقی‌مانده: <code>{human_size(rem) if total else 'نامشخص'}</code>",
        f"⚡ سرعت: <code>{human_size(speed)}/s</code>",
        f"⏱ زمان تخمینی: <code>{fmt_time(eta_sec) if speed > 0 and total else '--:--:--'}</code>",
    ]
    if peers is not None:
        lines.append(f"👥 همتاها (Peers): <code>{peers}</code>")

    requests.post(
        f"https://api.telegram.org/bot{BOT_TOKEN}/editMessageText",
        json={
            "chat_id": chat_id,
            "message_id": msg_id,
            "parse_mode": "HTML",
            "text": "\n".join(lines),
            "reply_markup": {"inline_keyboard": [[{"text": "❌ لغو", "callback_data": f"cancel:{JOB_ID}"}]]},
        },
        timeout=15,
    )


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
                hook("/hook/hb", {"status": "downloading"})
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
            hook("/hook/hb", {"status": "uploading"})
            await asyncio.sleep(3)

        await asyncio.gather(*futures.values())
    finally:
        pool.shutdown(wait=False, cancel_futures=True)
        await client.disconnect()

    with ThreadPoolExecutor(8) as gpool:
        paths = list(gpool.map(lambda c: bot_call("getFile", {"file_id": c[0]})["file_path"], out))

    exp = int(time.time() + int(link_hours) * 3600)
    manifest = {"v": 1, "n": final_name, "s": size, "c": CHUNK, "e": exp,
                "p": [[p, c[0], c[2]] for p, c in zip(paths, out)]}
    mres = bot_call(
        "sendDocument",
        {"chat_id": store_chat, "disable_notification": "true", "disable_content_type_detection": "true"},
        {"document": ("manifest.json", json.dumps(manifest).encode(), "application/json")},
    )
    mfid = mres["document"]["file_id"]
    mpath = bot_call("getFile", {"file_id": mfid})["file_path"]

    link = f"{BASE}/dl/{exp}/{dl_sig(mfid, exp)}/{mfid}/{b64url(mpath)}/{urllib.parse.quote(final_name)}"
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
                f"⏳ اعتبار لینک: <code>{link_hours} ساعت</code> (حذف خودکار)\n\n"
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
            "--bt-max-peers=120", "--content-disposition-default-utf8=true",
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


def download_with_aria2(job, cfg):
    dl_dir = WORK / "dl"
    a = Aria2(dl_dir)
    try:
        if KIND == "dl":
            threads = max(1, min(16, int(cfg.get("threads", 8))))
            opts = {"split": str(threads), "max-connection-per-server": str(threads), "min-split-size": "1M"}
            if job.get("custom_name"):
                opts["out"] = job["custom_name"]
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

        last_ui = 0
        last_hb = 0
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
                raise RuntimeError(st.get("errorMessage") or "aria2 download error")

            now = time.time()
            if now - last_hb >= 15:
                r = hook("/hook/hb", {"status": "downloading"})
                if r.get("stop"):
                    sys.exit(0)
                last_hb = now

            if now - last_ui >= 4:
                total = int(st.get("totalLength") or 0)
                done = int(st.get("completedLength") or 0)
                speed = float(st.get("downloadSpeed") or 0)
                peers = int(st.get("connections") or 0) if KIND == "tr" else None
                name = job.get("custom_name") or ((st.get("bittorrent") or {}).get("info") or {}).get("name") or job["title"]
                stage = "🧲 در حال دانلود تورنت..." if KIND == "tr" else "⬇️ در حال دانلود لینک مستقیم..."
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
    return {"duration": dur, "width": w, "height": h, "vcodec": vcodec, "acodec": acodec, "size": path.stat().st_size}


def load_font(size, bold=False):
    candidates = [
        "/usr/share/fonts/truetype/vazirmatn/Vazirmatn-Bold.ttf" if bold else "/usr/share/fonts/truetype/vazirmatn/Vazirmatn-Regular.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf" if bold else "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    ]
    for p in candidates:
        if os.path.exists(p):
            return ImageFont.truetype(p, size)
    return ImageFont.load_default()


def shape_text(text):
    return get_display(arabic_reshaper.reshape(text))


def quality_label(h):
    for q in (2160, 1440, 1080, 720, 480, 360, 240):
        if h >= q - 40:
            return f"{q}p"
    return f"{h}p"


def make_contact_sheet(video_path: Path, info: dict, display_title: str):
    dur = max(1.0, info["duration"])
    cols, rows = 3, 5
    count = cols * rows
    thumb_w, thumb_h = 380, 214
    pad, ts_h, header_h = 12, 34, 100

    canvas_w = pad + cols * (thumb_w + pad)
    canvas_h = header_h + rows * (thumb_h + ts_h + pad) + pad

    img = Image.new("RGB", (canvas_w, canvas_h), (20, 20, 22))
    draw = ImageDraw.Draw(img)

    title_font = load_font(26, bold=True)
    meta_font = load_font(18, bold=False)
    ts_font = load_font(18, bold=True)

    draw.text((pad, 16), shape_text(display_title[:75]), fill=(255, 255, 255), font=title_font)

    meta_str = (
        f"Duration {fmt_time(dur)}  |  {info['width']}x{info['height']} "
        f"({quality_label(info['height'])})  |  {human_size(info['size'])}  |  "
        f"{info['vcodec']} / {info['acodec']}"
    )
    draw.text((pad, 58), meta_str, fill=(185, 185, 190), font=meta_font)

    shots_dir = WORK / "shots"
    shots_dir.mkdir(exist_ok=True)
    step = dur / count
    cover_thumb = None

    for i in range(count):
        t = (i + 0.5) * step
        shot_path = shots_dir / f"s_{i:02d}.jpg"
        subprocess.run(
            ["ffmpeg", "-y", "-ss", f"{t:.2f}", "-i", str(video_path),
             "-frames:v", "1", "-q:v", "3", "-vf",
             f"scale={thumb_w}:{thumb_h}:force_original_aspect_ratio=decrease,"
             f"pad={thumb_w}:{thumb_h}:(ow-iw)/2:(oh-ih)/2:color=black",
             str(shot_path)],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        r, c = divmod(i, cols)
        x = pad + c * (thumb_w + pad)
        y = header_h + r * (thumb_h + ts_h + pad)

        if shot_path.exists():
            with Image.open(shot_path) as fr:
                img.paste(fr.convert("RGB"), (x, y))
            if i == 1:
                cover_thumb = shot_path

        ts_label = fmt_time(t)
        bbox = draw.textbbox((0, 0), ts_label, font=ts_font)
        tw = bbox[2] - bbox[0]
        draw.text((x + (thumb_w - tw) // 2, y + thumb_h + 6), ts_label, fill=(235, 235, 240), font=ts_font)

    sheet_path = WORK / f"{video_path.stem}_sheet.jpg"
    img.save(sheet_path, "JPEG", quality=90)
    return sheet_path, cover_thumb


# ---------------- Upload to Telegram as Playable Video ----------------
async def upload_videos(job, files):
    app = Client("bot_session", api_id=API_ID, api_hash=API_HASH, bot_token=BOT_TOKEN, in_memory=True)
    await app.start()
    rename_kb = InlineKeyboardMarkup([[InlineKeyboardButton("✏️ تغییر نام", callback_data="rename_post")]])
    try:
        for fpath in files:
            display_name = (job.get("custom_name") if len(files) == 1 and job.get("custom_name") else fpath.stem)
            if fpath.suffix.lower() in VIDEO_EXT:
                edit_progress(job["chat_id"], job["msg_id"], display_name,
                              "🖼 در حال ساخت تامبنیل ۱۵تایی...", 0, fpath.stat().st_size, 0)
                info = probe_video(fpath)
                sheet_path, cover_thumb = make_contact_sheet(fpath, info, display_name)

                await app.send_photo(
                    chat_id=job["chat_id"],
                    photo=str(sheet_path),
                    caption=f"🎬 <b>{display_name}</b>\n⏱ {fmt_time(info['duration'])} | 📐 {info['width']}x{info['height']} | 📦 {human_size(info['size'])}",
                )

                t0 = time.time()
                last_ui = [0.0]

                async def prog(current, total):
                    now = time.time()
                    if now - last_ui[0] >= 4:
                        sp = current / max(1.0, now - t0)
                        edit_progress(job["chat_id"], job["msg_id"], display_name,
                                      "⬆️ در حال آپلود ویدیو در تلگرام...", current, total, sp)
                        hook("/hook/hb", {"status": "uploading"})
                        last_ui[0] = now

                await app.send_video(
                    chat_id=job["chat_id"],
                    video=str(fpath),
                    caption=f"🎬 <b>{display_name}</b>",
                    duration=int(info["duration"]),
                    width=info["width"],
                    height=info["height"],
                    thumb=str(cover_thumb) if cover_thumb and cover_thumb.exists() else None,
                    supports_streaming=True,
                    reply_markup=rename_kb,
                    progress=prog,
                )
            else:
                await app.send_document(chat_id=job["chat_id"], document=str(fpath), caption=display_name, reply_markup=rename_kb)
    finally:
        await app.stop()


def main():
    res = hook("/hook/start", {"run_id": RUN_ID})
    if not res or res.get("stop") or not res.get("job"):
        return
    job, cfg = res["job"], res.get("cfg") or {}
    try:
        if KIND == "tolink":
            asyncio.run(run_tolink(job, res.get("store", ""), res.get("link_hours", 24)))
            return

        files = download_with_aria2(job, cfg)
        if not files:
            raise RuntimeError("هیچ فایلی دانلود نشد.")
        asyncio.run(upload_videos(job, files))
        requests.post(
            f"https://api.telegram.org/bot{BOT_TOKEN}/editMessageText",
            json={"chat_id": job["chat_id"], "message_id": job["msg_id"], "text": "✅ دانلود و آپلود با موفقیت انجام شد!"},
            timeout=15,
        )
        hook("/hook/done", {})
    except Exception as e:
        requests.post(
            f"https://api.telegram.org/bot{BOT_TOKEN}/editMessageText",
            json={"chat_id": job["chat_id"], "message_id": job["msg_id"], "text": f"❌ خطا:\n{str(e)[:300]}"},
            timeout=15,
        )
        hook("/hook/fail", {"error": str(e)[:300]})
    finally:
        shutil.rmtree(WORK, ignore_errors=True)


if __name__ == "__main__":
    main()

        if "error" in res:
            raise RuntimeError(res["error"]["message"])
        return res["result"]

    def close(self):
        try:
            self.call("forceShutdown")
        except Exception:
            pass
        self.proc.kill()


def download_with_aria2(job, cfg):
    dl_dir = WORK / "dl"
    a = Aria2(dl_dir)
    try:
        if KIND == "dl":
            threads = max(1, min(16, int(cfg.get("threads", 8))))
            opts = {"split": str(threads), "max-connection-per-server": str(threads), "min-split-size": "1M"}
            if job.get("custom_name"):
                opts["out"] = job["custom_name"]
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

        last_ui = 0
        last_hb = 0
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
                raise RuntimeError(st.get("errorMessage") or "aria2 download error")

            now = time.time()
            if now - last_hb >= 15:
                r = hook("/hook/hb", {"status": "downloading"})
                if r.get("stop"):
                    sys.exit(0)
                last_hb = now

            if now - last_ui >= 4:
                total = int(st.get("totalLength") or 0)
                done = int(st.get("completedLength") or 0)
                speed = float(st.get("downloadSpeed") or 0)
                peers = int(st.get("connections") or 0) if KIND == "tr" else None
                name = job.get("custom_name") or ((st.get("bittorrent") or {}).get("info") or {}).get("name") or job["title"]
                stage = "🧲 در حال دانلود تورنت..." if KIND == "tr" else "⬇️ در حال دانلود لینک مستقیم..."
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
    return {"duration": dur, "width": w, "height": h, "vcodec": vcodec, "acodec": acodec, "size": path.stat().st_size}


def load_font(size, bold=False):
    candidates = [
        "/usr/share/fonts/truetype/vazirmatn/Vazirmatn-Bold.ttf" if bold else "/usr/share/fonts/truetype/vazirmatn/Vazirmatn-Regular.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf" if bold else "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    ]
    for p in candidates:
        if os.path.exists(p):
            return ImageFont.truetype(p, size)
    return ImageFont.load_default()


def shape_text(text):
    return get_display(arabic_reshaper.reshape(text))


def quality_label(h):
    for q in (2160, 1440, 1080, 720, 480, 360, 240):
        if h >= q - 40:
            return f"{q}p"
    return f"{h}p"


def make_contact_sheet(video_path: Path, info: dict, display_title: str):
    dur = max(1.0, info["duration"])
    cols, rows = 3, 5
    count = cols * rows
    thumb_w, thumb_h = 380, 214
    pad, ts_h, header_h = 12, 34, 100

    canvas_w = pad + cols * (thumb_w + pad)
    canvas_h = header_h + rows * (thumb_h + ts_h + pad) + pad

    img = Image.new("RGB", (canvas_w, canvas_h), (20, 20, 22))
    draw = ImageDraw.Draw(img)

    title_font = load_font(26, bold=True)
    meta_font = load_font(18, bold=False)
    ts_font = load_font(18, bold=True)

    draw.text((pad, 16), shape_text(display_title[:75]), fill=(255, 255, 255), font=title_font)

    meta_str = (
        f"Duration {fmt_time(dur)}  |  {info['width']}x{info['height']} "
        f"({quality_label(info['height'])})  |  {human_size(info['size'])}  |  "
        f"{info['vcodec']} / {info['acodec']}"
    )
    draw.text((pad, 58), meta_str, fill=(185, 185, 190), font=meta_font)

    shots_dir = WORK / "shots"
    shots_dir.mkdir(exist_ok=True)
    step = dur / count
    cover_thumb = None

    for i in range(count):
        t = (i + 0.5) * step
        shot_path = shots_dir / f"s_{i:02d}.jpg"
        subprocess.run(
            ["ffmpeg", "-y", "-ss", f"{t:.2f}", "-i", str(video_path),
             "-frames:v", "1", "-q:v", "3", "-vf",
             f"scale={thumb_w}:{thumb_h}:force_original_aspect_ratio=decrease,"
             f"pad={thumb_w}:{thumb_h}:(ow-iw)/2:(oh-ih)/2:color=black",
             str(shot_path)],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        r, c = divmod(i, cols)
        x = pad + c * (thumb_w + pad)
        y = header_h + r * (thumb_h + ts_h + pad)

        if shot_path.exists():
            with Image.open(shot_path) as fr:
                img.paste(fr.convert("RGB"), (x, y))
            if i == 1:
                cover_thumb = shot_path

        ts_label = fmt_time(t)
        bbox = draw.textbbox((0, 0), ts_label, font=ts_font)
        tw = bbox[2] - bbox[0]
        draw.text((x + (thumb_w - tw) // 2, y + thumb_h + 6), ts_label, fill=(235, 235, 240), font=ts_font)

    sheet_path = WORK / f"{video_path.stem}_sheet.jpg"
    img.save(sheet_path, "JPEG", quality=90)
    return sheet_path, cover_thumb


# ---------------- Upload to Telegram as Playable Video ----------------
async def upload_videos(job, files):
    app = Client("bot_session", api_id=API_ID, api_hash=API_HASH, bot_token=BOT_TOKEN, in_memory=True)
    await app.start()
    rename_kb = InlineKeyboardMarkup([[InlineKeyboardButton("✏️ تغییر نام", callback_data="rename_post")]])
    try:
        for idx, fpath in enumerate(files):
            display_name = (job.get("custom_name") if len(files) == 1 and job.get("custom_name") else fpath.stem)
            if fpath.suffix.lower() in VIDEO_EXT:
                edit_progress(job["chat_id"], job["msg_id"], display_name,
                              "🖼 در حال ساخت تامبنیل ۱۵تایی...", 0, fpath.stat().st_size, 0)
                info = probe_video(fpath)
                sheet_path, cover_thumb = make_contact_sheet(fpath, info, display_name)

                await app.send_photo(
                    chat_id=job["chat_id"],
                    photo=str(sheet_path),
                    caption=f"🎬 <b>{display_name}</b>\n⏱ {fmt_time(info['duration'])} | 📐 {info['width']}x{info['height']} | 📦 {human_size(info['size'])}",
                )

                t0 = time.time()
                last_ui = [0.0]

                async def prog(current, total):
                    now = time.time()
                    if now - last_ui[0] >= 4:
                        sp = current / max(1.0, now - t0)
                        edit_progress(job["chat_id"], job["msg_id"], display_name,
                                      "⬆️ در حال آپلود ویدیو در تلگرام...", current, total, sp)
                        hook("/hook/hb", {"status": "uploading"})
                        last_ui[0] = now

                await app.send_video(
                    chat_id=job["chat_id"],
                    video=str(fpath),
                    caption=f"🎬 <b>{display_name}</b>",
                    duration=int(info["duration"]),
                    width=info["width"],
                    height=info["height"],
                    thumb=str(cover_thumb) if cover_thumb and cover_thumb.exists() else None,
                    supports_streaming=True,
                    reply_markup=rename_kb,
                    progress=prog,
                )
            else:
                await app.send_document(chat_id=job["chat_id"], document=str(fpath), caption=display_name, reply_markup=rename_kb)
    finally:
        await app.stop()


def main():
    res = hook("/hook/start", {"run_id": RUN_ID})
    if not res or res.get("stop") or not res.get("job"):
        return
    job, cfg = res["job"], res.get("cfg") or {}
    try:
        if KIND == "tolink":
            asyncio.run(run_tolink(job, res.get("store", ""), res.get("link_hours", 24)))
            return

        files = download_with_aria2(job, cfg)
        if not files:
            raise RuntimeError("هیچ فایلی دانلود نشد.")
        asyncio.run(upload_videos(job, files))
        requests.post(
            f"https://api.telegram.org/bot{BOT_TOKEN}/editMessageText",
            json={"chat_id": job["chat_id"], "message_id": job["msg_id"], "text": "✅ دانلود و آپلود با موفقیت انجام شد!"},
            timeout=15,
        )
        hook("/hook/done", {})
    except Exception as e:
        requests.post(
            f"https://api.telegram.org/bot{BOT_TOKEN}/editMessageText",
            json={"chat_id": job["chat_id"], "message_id": job["msg_id"], "text": f"❌ خطا:\n{str(e)[:300]}"},
            timeout=15,
        )
        hook("/hook/fail", {"error": str(e)[:300]})
    finally:
        shutil.rmtree(WORK, ignore_errors=True)


if __name__ == "__main__":
    main()
