#!/usr/bin/env python3
import asyncio
import json
import math
import os
import secrets
import shutil
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

import arabic_reshaper
import requests
from bidi.algorithm import get_display
from PIL import Image, ImageDraw, ImageFont
from pyrogram import Client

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

VIDEO_EXT = {".mp4", ".mkv", ".mov", ".webm", ".avi", ".m4v", ".flv", ".ts", ".mpeg", ".mpg"}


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
            gid = a.call("addUri", [job["url"]], {
                "split": str(threads),
                "max-connection-per-server": str(threads),
                "min-split-size": "1M",
            })
        else:
            if job.get("torrent_file_id"):
                gf = requests.get(f"https://api.telegram.org/bot{BOT_TOKEN}/getFile",
                                  params={"file_id": job["torrent_file_id"]}, timeout=20).json()
                fpath = gf["result"]["file_path"]
                tdata = requests.get(f"https://api.telegram.org/file/bot{BOT_TOKEN}/{fpath}", timeout=30).content
                import base64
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
                name = ((st.get("bittorrent") or {}).get("info") or {}).get("name") or job["title"]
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


def make_contact_sheet(video_path: Path, info: dict):
    """Builds a vertical 3x5 (15 screenshots) dark contact sheet matching the user's sample."""
    dur = max(1.0, info["duration"])
    cols, rows = 3, 5
    count = cols * rows  # 15 screenshots
    thumb_w, thumb_h = 380, 214
    pad = 12
    ts_h = 34
    header_h = 100

    canvas_w = pad + cols * (thumb_w + pad)
    canvas_h = header_h + rows * (thumb_h + ts_h + pad) + pad

    img = Image.new("RGB", (canvas_w, canvas_h), (20, 20, 22))
    draw = ImageDraw.Draw(img)

    title_font = load_font(26, bold=True)
    meta_font = load_font(18, bold=False)
    ts_font = load_font(18, bold=True)

    # Line 1: Movie Name (RTL supported)
    title_str = shape_text(video_path.stem[:75])
    draw.text((pad, 16), title_str, fill=(255, 255, 255), font=title_font)

    # Line 2: Metadata (Duration | Resolution | Size | Codecs)
    meta_str = (
        f"Duration {fmt_time(dur)}  |  {info['width']}x{info['height']} "
        f"({quality_label(info['height'])})  |  {human_size(info['size'])}  |  "
        f"{info['vcodec']} / {info['acodec']}"
    )
    draw.text((pad, 58), meta_str, fill=(185, 185, 190), font=meta_font)

    # Extract 15 evenly spaced frames at (i + 0.5) * (dur / 15)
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
                cover_thumb = shot_path  # Use 2nd frame as video cover thumbnail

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
    try:
        for fpath in files:
            is_video = fpath.suffix.lower() in VIDEO_EXT
            if is_video:
                edit_progress(job["chat_id"], job["msg_id"], fpath.name,
                              "🖼 در حال ساخت تامبنیل ۱۵تایی...", 0, fpath.stat().st_size, 0)
                info = probe_video(fpath)
                sheet_path, cover_thumb = make_contact_sheet(fpath, info)

                # Send contact sheet photo first
                await app.send_photo(
                    chat_id=job["chat_id"],
                    photo=str(sheet_path),
                    caption=f"🎬 <b>{fpath.stem}</b>\n⏱ {fmt_time(info['duration'])} | 📐 {info['width']}x{info['height']} | 📦 {human_size(info['size'])}",
                )

                # Upload as playable Telegram Video (up to 2 GB)
                t0 = time.time()
                last_ui = [0.0]

                async def prog(current, total):
                    now = time.time()
                    if now - last_ui[0] >= 4:
                        sp = current / max(1.0, now - t0)
                        edit_progress(job["chat_id"], job["msg_id"], fpath.name,
                                      "⬆️ در حال آپلود ویدیو در تلگرام...", current, total, sp)
                        hook("/hook/hb", {"status": "uploading"})
                        last_ui[0] = now

                await app.send_video(
                    chat_id=job["chat_id"],
                    video=str(fpath),
                    caption=f"🎬 <b>{fpath.stem}</b>",
                    duration=int(info["duration"]),
                    width=info["width"],
                    height=info["height"],
                    thumb=str(cover_thumb) if cover_thumb and cover_thumb.exists() else None,
                    supports_streaming=True,
                    progress=prog,
                )
            else:
                await app.send_document(chat_id=job["chat_id"], document=str(fpath), caption=fpath.name)
    finally:
        await app.stop()


def main():
    res = hook("/hook/start", {"run_id": RUN_ID})
    if not res or res.get("stop") or not res.get("job"):
        return
    job, cfg = res["job"], res.get("cfg") or {}
    try:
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
