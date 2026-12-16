# tg-dl-bot

Telegram all-in-one downloader & file-to-link bot
(Cloudflare Worker + Durable Object + GitHub Actions runner).

Send a direct link, magnet/torrent, or YouTube/X link and a pretty emoji
options panel appears before the download starts:

- 🚀 شروع دانلود
- ✏️ نام فیلم — true Telegram filename, set before upload
- 🖼️ کاور فیلم — custom cover image, set before upload
- 🎙️ زیرنویس فارسی خودکار — optional, default off; free Workers AI only
  (Whisper transcription + EN→FA translation, yellow hardsub, no box/blur)
- ❌ لغو

Output per film: 🖼️ 30-frame contact sheet (5×6) + 🎞️ 15-second teaser
(5 clips from across the film) + 🎬 the film itself (+ Persian `.srt`
when auto-subtitles are on).

Sending any other file converts it to a direct download link.

Worker secrets/vars: `BOT_TOKEN`, `ADMIN_ID`, `GH_TOKEN`, `GH_REPO`,
`RUNNER_KEY`, `STORE_CHAT`. The `[ai]` binding in `wrangler.toml` enables
Workers AI; the bot caps its own estimated usage below the free daily
allocation and never falls back to a paid path.
